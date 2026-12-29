import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { parseDesktopNotificationClientId } from "./desktop-notification-identity.ts";
import { exactServerMessageId } from "../ilink/message-id.ts";
import type { NotificationRoute, OutboxItem, OutboxStats, PendingOutboxInput, SqliteState } from "./sqlite-state.ts";

export const TRANSPORT_METADATA_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;

type ConfirmationContext = Pick<SqliteState, "getController" | "getDispatchIntentByTurnId" |
  "putNotificationRoute" | "getBridgeSettings" | "metrics">;

/** Uses the owner's transaction boundary, including for receipt routing.
 * Enqueue can join an admission, completion or command transaction. */
export class OutboxStore {
  readonly #database: DatabaseSync;
  readonly #transaction: <T>(operation: () => T) => T;
  readonly #context: ConfirmationContext;

  constructor(db: DatabaseSync, transaction: <T>(operation: () => T) => T, context: ConfirmationContext) {
    this.#database = db;
    this.#transaction = transaction;
    this.#context = context;
  }

  enqueueOutbox(
    input: PendingOutboxInput,
  ): OutboxItem {
    if (input.body === null) throw new Error("pending outbox item requires a body");
    const bodyHash = sha256(input.body);
    const current = this.#getOutboxRow(input.clientId);
    if (current) {
      if (
        current.body_sha256 !== bodyHash ||
        current.target_user_id !== input.targetUserId ||
        current.context_token !== input.contextToken
      ) {
        throw new Error("client id collision");
      }
      return outboxItemFromRow(current);
    }

    this.#database
      .prepare(
        `INSERT INTO outbox
          (client_id, target_user_id, context_token, body, body_sha256,
           status, created_at_ms, confirmed_at_ms)
         VALUES (?, ?, ?, ?, ?, 'pending', ?, NULL)`,
      )
      .run(
        input.clientId,
        input.targetUserId,
        input.contextToken,
        input.body,
        bodyHash,
        input.createdAtMs,
      );
    return this.#requireOutbox(input.clientId);
  }

  enqueueOutboxBatch(inputs: readonly PendingOutboxInput[]): OutboxItem[] {
    return this.#transaction(() =>
      inputs.map((input) => this.enqueueOutbox(input)),
    );
  }

  replacePendingWithSummary(clientIds: readonly string[], summary: PendingOutboxInput): void {
    this.#transaction(() => {
      const remove = this.#database.prepare(
        "DELETE FROM outbox WHERE client_id = ? AND target_user_id = ? AND status = 'pending'",
      );
      for (const id of clientIds) {
        if (remove.run(id, summary.targetUserId).changes !== 1) {
          throw new Error("E_OUTBOX_SUMMARY_STALE");
        }
      }
      this.enqueueOutbox(summary);
    });
  }

  replacePendingOutboxBody(clientId: string, body: string): OutboxItem {
    if (body.length === 0) throw new Error("pending outbox item requires a body");
    const current = this.#requireOutbox(clientId);
    if (current.status !== "pending") {
      throw new Error("only pending outbox body can be replaced");
    }
    this.#database
      .prepare(
        `UPDATE outbox SET body = ?, body_sha256 = ?
         WHERE client_id = ? AND status = 'pending'`,
      )
      .run(body, sha256(body), clientId);
    return this.#requireOutbox(clientId);
  }

  getOutbox(clientId: string): OutboxItem | null {
    const row = this.#getOutboxRow(clientId);
    return row ? outboxItemFromRow(row) : null;
  }

  // Only newly admitted controller messages count. Polls and replayed cursor
  // pages also update ilink_state.updated_at_ms, even when nobody wrote to us.
  outboxStats(): OutboxStats {
    return this.#database.prepare(`
      WITH active AS (
        SELECT o.created_at_ms FROM outbox o LEFT JOIN reply_delivery r USING(client_id)
        WHERE o.status = 'pending' AND r.isolated_at_ms IS NULL
      ), latest AS (
        SELECT (SELECT accepted_at_ms FROM inbound_messages ORDER BY id DESC LIMIT 1) AS at_ms
      )
      SELECT (SELECT count(*) FROM active) AS pending,
             (SELECT min(created_at_ms) FROM active) AS oldestPendingAtMs,
             (SELECT count(*) FROM reply_delivery WHERE isolated_at_ms IS NOT NULL) AS isolated,
             at_ms AS lastInboundAtMs,
             (SELECT count(*) FROM outbox WHERE status = 'confirmed'
                AND confirmed_at_ms >= latest.at_ms) AS confirmedSinceInbound
      FROM latest
    `).get() as OutboxStats;
  }

  listPendingOutboxHeaders() {
    return this.#database.prepare(`
      SELECT o.client_id AS clientId, created_at_ms AS createdAtMs, target_user_id AS targetUserId,
             r.query_group AS queryGroup, coalesce(r.refusals, 0) AS refusals
      FROM outbox o LEFT JOIN reply_delivery r USING(client_id)
      WHERE o.status = 'pending' AND r.isolated_at_ms IS NULL
      ORDER BY o.created_at_ms, o.rowid
    `).all() as (Pick<OutboxItem, "clientId" | "createdAtMs" | "targetUserId"> &
      { queryGroup: string | null; refusals: number })[];
  }

  *pendingPayloads(prefix: string): Iterable<string> {
    for (const row of this.#database.prepare(
      "SELECT body FROM outbox WHERE status = 'pending' AND substr(body, 1, length(?)) = ?",
    ).iterate(prefix, prefix)) {
      yield String(row.body);
    }
  }

  listPendingOutbox(): OutboxItem[] {
    const rows = this.#database
      .prepare(
        `SELECT client_id, target_user_id, context_token, body, body_sha256,
                status, created_at_ms, confirmed_at_ms
         FROM outbox WHERE status = 'pending'
           ORDER BY created_at_ms, rowid`,
      )
      .all() as OutboxRow[];
    return rows.map(outboxItemFromRow);
  }

  resolveQuotedThread(
    session: { botId: string; controllerUserId: string },
    serverMessageId: string,
    nowMs: number,
  ): string | null {
    if (!exactServerMessageId(serverMessageId)) return null;
    const matches = this.#database.prepare(`
      SELECT DISTINCT thread_id FROM quote_routes
      WHERE account_id = ? AND controller_user_id = ? AND server_message_id = ?
        AND expires_at_ms > ? LIMIT 2
    `).all(session.botId, session.controllerUserId, serverMessageId, nowMs);
    return matches.length === 1 ? String(matches[0]!.thread_id) : null;
  }

  #recordQuoteRoute(item: OutboxItem, serverMessageId: string, confirmedAtMs: number): void {
    const controller = this.#context.getController();
    if (!controller || controller.userId !== item.targetUserId) return;
    const notice = parseDesktopNotificationClientId(item.clientId);
    const turnId = bridgeFinalTurnId(item.clientId);
    const dispatch = turnId ? this.#context.getDispatchIntentByTurnId(turnId) : null;
    const threadId = notice?.replyable ? notice.threadId
      : dispatch?.status === "accepted" && dispatch.completedAtMs !== null ? dispatch.threadId : undefined;
    if (!threadId) return;
    this.#database.prepare(`
      INSERT INTO quote_routes
        (client_id, account_id, controller_user_id, server_message_id, thread_id, expires_at_ms)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(item.clientId, controller.accountId, controller.userId, serverMessageId,
      threadId, confirmedAtMs + TRANSPORT_METADATA_RETENTION_MS);
  }

  confirmOutbox(
    clientId: string,
    confirmedAtMs: number,
    notificationRoute?: NotificationRoute,
    serverMessageId?: string,
  ): OutboxItem {
    return this.#transaction(() => {
      const current = this.#requireOutbox(clientId);
      if (current.status === "confirmed") return current;
      this.#context.metrics.confirmed(clientId, confirmedAtMs);
      this.#database
        .prepare(
          `UPDATE outbox
           SET status = 'confirmed', body = NULL, confirmed_at_ms = ?
           WHERE client_id = ? AND status = 'pending'`,
        )
        .run(confirmedAtMs, clientId);
      this.#database.prepare(
        "DELETE FROM delivery_failures WHERE client_id = ? OR channel = 1",
      ).run(clientId);
      this.#database.prepare("DELETE FROM reply_delivery WHERE client_id = ?").run(clientId);
      if (notificationRoute) this.#context.putNotificationRoute(notificationRoute);
      const receiptId = exactServerMessageId(serverMessageId);
      if (receiptId) this.#recordQuoteRoute(current, receiptId, confirmedAtMs);
      const bridgeTurnId = bridgeFinalTurnId(clientId);
      if (bridgeTurnId) {
        this.#database
          .prepare(
            `UPDATE bindings
             SET expires_at_ms = ?, updated_at_ms = ?, expiry_notified_at_ms = NULL
             WHERE singleton = 1
               AND bindings.expires_at_ms > ?
               AND EXISTS (
                 SELECT 1
                 FROM dispatch_intents
                 WHERE turn_id = ?
                   AND thread_id = bindings.thread_id
                   AND status = 'accepted'
                   AND completed_at_ms IS NOT NULL
               )`,
          )
          .run(
            confirmedAtMs +
              this.#context.getBridgeSettings().sessionTimeoutMinutes * 60 * 1_000,
            confirmedAtMs,
            confirmedAtMs,
            bridgeTurnId,
          );
      }
      return this.#requireOutbox(clientId);
    });
  }

  deletePendingOutbox(clientId: string): boolean {
    const result = this.#database
      .prepare("DELETE FROM outbox WHERE client_id = ? AND status = 'pending'")
      .run(clientId);
    return Number(result.changes) === 1;
  }

  #getOutboxRow(clientId: string): OutboxRow | undefined {
    return this.#database
      .prepare(
        `SELECT client_id, target_user_id, context_token, body, body_sha256,
                status, created_at_ms, confirmed_at_ms
         FROM outbox WHERE client_id = ?`,
      )
      .get(clientId) as OutboxRow | undefined;
  }

  #requireOutbox(clientId: string): OutboxItem {
    const item = this.getOutbox(clientId);
    if (!item) throw new Error("outbox item not found");
    return item;
  }
}

type OutboxRow = {
  body: string | null;
  body_sha256: string;
  client_id: string;
  confirmed_at_ms: number | null;
  context_token: string;
  created_at_ms: number;
  status: "confirmed" | "pending";
  target_user_id: string;
};

function outboxItemFromRow(row: OutboxRow): OutboxItem {
  return {
    body: row.body,
    clientId: row.client_id,
    confirmedAtMs: row.confirmed_at_ms,
    contextToken: row.context_token,
    createdAtMs: row.created_at_ms,
    status: row.status,
    targetUserId: row.target_user_id,
  };
}

function bridgeFinalTurnId(clientId: string): string | null {
  const match = /^codex-ilink:([^:]+):final(?:$|:part:[1-3]$)/u.exec(clientId);
  return match?.[1] ?? null;
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}
