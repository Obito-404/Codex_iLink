import type { DatabaseSync } from "node:sqlite";
import type { ILinkErrorKind, ILinkSession } from "../ilink/protocol.ts";
import type { InboundIntent } from "./commands.ts";
import type { OutboxItem, PendingOutboxInput, TerminalNotificationJob } from "./sqlite-state.ts";

type Session = Pick<ILinkSession, "botId" | "controllerUserId">;
type ControlRecovery = "status" | "stats" | "help" | "permissions" | "projects" | "models" |
  "efforts" | "first" | "archived" | "unknownCommand" | "check";

// Paging forward, sequences, approvals and mutations must never run twice.
export function recoveryFor(intent: InboundIntent): ControlRecovery {
  switch (intent.kind) {
    case "help": case "status": case "stats": case "permissions": case "projects":
    case "models": case "efforts": case "unknownCommand":
      return intent.kind;
    case "sessions":
      return intent.page === "next" ? "check" : intent.page;
    default:
      return "check";
  }
}

export type DeliveryFailure = {
  kind: ILinkErrorKind | "other";
  ret?: number;
  errcode?: number;
  httpStatus?: number;
  atMs: number;
  retryAtMs: number;
};

type TerminalFailure = "unavailable" | "unconfirmed" | "handoff";
type Stage = { count: number; oldestAtMs: number | null };
type WorkStage = "queued" | "submitting" | "awaitingDesktop" | "desktopStarted" | "accepted" | "unknown";
export type WorkStats = Record<WorkStage, Stage>;

const DAY = 86_400_000;
const HISTORICAL_RETRY_MS = 6 * 60 * 60_000;
// Only orphaned, unreadable Stop events may move to the slow retry schedule.
// Neither a long-running turn nor a confirmed result awaiting delivery qualifies.
const HISTORY_CANDIDATE = `
  j.evidence = 'unmatched' AND r.kind = 'unavailable' AND r.attempts >= 8
  AND j.captured_at_ms <= ?
  AND NOT EXISTS (SELECT 1 FROM dispatch_intents d
    WHERE d.thread_id = j.thread_id AND d.completed_at_ms IS NULL)
  AND NOT EXISTS (SELECT 1 FROM queued_turns q WHERE q.thread_id = j.thread_id)
  AND NOT EXISTS (SELECT 1 FROM desktop_turn_observations o WHERE o.thread_id = j.thread_id)
  AND NOT EXISTS (SELECT 1 FROM pending_desktop_notifications p
    WHERE p.thread_id = j.thread_id AND p.turn_id = j.turn_id)`;

export type PipelineStats = {
  intake: Stage;
  execution: Stage;
  work: WorkStats;
  verification: Stage;
  historical: Stage;
  blockedThreads: number;
  terminalFailure?: { kind: TerminalFailure; capturedAtMs: number; retryAtMs: number; attempts: number };
};

/** Uses the owning SqliteState connection and transaction boundary. */
export class RecoveryStore {
  readonly #db: DatabaseSync;
  readonly #transaction: <T>(operation: () => T) => T;
  readonly #enqueue: (input: PendingOutboxInput) => OutboxItem;
  // Diagnostic only. Never use this cache to cancel, retry or release a turn.
  // On restart the first exact history read restores this observation.
  readonly #seenOnDesktop = new Set<string>();

  constructor(
    db: DatabaseSync,
    transaction: <T>(operation: () => T) => T,
    enqueue: (input: PendingOutboxInput) => OutboxItem,
  ) {
    this.#db = db;
    this.#transaction = transaction;
    this.#enqueue = enqueue;
  }

  claimControl(session: Session, messageId: string, recovery: ControlRecovery): boolean {
    return this.#transaction(() => {
      const row = this.#db.prepare(`
        UPDATE inbound_messages SET body = NULL
        WHERE account_id = ? AND controller_user_id = ? AND message_id = ?
          AND body IS NOT NULL RETURNING id
      `).get(session.botId, session.controllerUserId, messageId);
      if (!row) return false;
      this.#db.prepare("INSERT INTO control_intents(inbound_id, recovery) VALUES (?, ?)")
        .run(row.id!, recovery);
      return true;
    });
  }

  pendingControls(session: Session) {
    return this.#db.prepare(`
      SELECT message_id AS messageId, context_token AS contextToken, recovery
      FROM control_intents JOIN inbound_messages ON id = inbound_id
      WHERE account_id = ? AND controller_user_id = ? ORDER BY inbound_id
    `).all(session.botId, session.controllerUserId) as {
      messageId: string; contextToken: string; recovery: ControlRecovery;
    }[];
  }

  finishControl(session: Session, messageId: string, reply?: PendingOutboxInput, independent = false): boolean {
    return this.#transaction(() => {
      const removed = this.#db.prepare(`
        DELETE FROM control_intents WHERE inbound_id = (
          SELECT id FROM inbound_messages
          WHERE account_id = ? AND controller_user_id = ? AND message_id = ?
        ) RETURNING recovery, inbound_id
      `).get(session.botId, session.controllerUserId, messageId);
      if (!removed || !reply || this.#enqueue(reply).status !== "pending") return false;
      if (independent || removed.recovery === "status" || removed.recovery === "help" || removed.recovery === "stats") {
        this.#db.prepare(`
          INSERT INTO reply_delivery(client_id, query_group)
          SELECT ?, ? || ':' || accepted_at_ms FROM inbound_messages WHERE id = ?
          ON CONFLICT(client_id) DO UPDATE SET query_group = excluded.query_group
        `).run(reply.clientId, removed.recovery!, removed.inbound_id!);
      }
      return true;
    });
  }

  deliveryFailures() {
    const rows = this.#db.prepare(`
      SELECT client_id AS clientId, channel, kind, ret, errcode,
             http_status AS httpStatus, at_ms AS atMs, retry_at_ms AS retryAtMs
      FROM delivery_failures
    `).all() as {
      clientId: string; channel: number; kind: DeliveryFailure["kind"];
      ret: number | null; errcode: number | null; httpStatus: number | null;
      atMs: number; retryAtMs: number;
    }[];
    const deferred = new Map<string, DeliveryFailure>();
    let channelBackoff: DeliveryFailure | undefined;
    for (const row of rows) {
      const failure: DeliveryFailure = {
        kind: row.kind, atMs: row.atMs, retryAtMs: row.retryAtMs,
        ...(row.ret !== null ? { ret: row.ret } : {}),
        ...(row.errcode !== null ? { errcode: row.errcode } : {}),
        ...(row.httpStatus !== null ? { httpStatus: row.httpStatus } : {}),
      };
      if (row.channel) channelBackoff = failure;
      else deferred.set(row.clientId, failure);
    }
    return { deferred, channelBackoff };
  }

  recordFailure(clientId: string, failure: DeliveryFailure, channel?: DeliveryFailure) {
    return this.#transaction(() => {
      const write = this.#db.prepare(`
        INSERT OR REPLACE INTO delivery_failures
          (client_id, channel, kind, ret, errcode, http_status, at_ms, retry_at_ms)
        SELECT client_id, ?, ?, ?, ?, ?, ?, ? FROM outbox
        WHERE client_id = ? AND status = 'pending'
      `);
      const save = (value: DeliveryFailure, shared: number) => write.run(
        shared, value.kind, value.ret ?? null, value.errcode ?? null,
        value.httpStatus ?? null, value.atMs, value.retryAtMs, clientId,
      ).changes;
      if (!save(failure, 0)) return "gone" as const;
      if (clientId.startsWith("codex-ilink:inbound:") && clientId.endsWith(":reply")) {
        if (failure.kind === "send-refused") {
          this.#db.prepare(`
            INSERT INTO reply_delivery(client_id, refusals, first_refusal_ms) VALUES (?, 1, ?)
            ON CONFLICT(client_id) DO UPDATE SET refusals = refusals + 1,
              first_refusal_ms = coalesce(first_refusal_ms, excluded.first_refusal_ms)
          `).run(clientId, failure.atMs);
          // A shared outage or an ambiguous response is never evidence that
          // this payload alone should be taken out of the active FIFO.
          const parked = this.#db.prepare(`
            UPDATE reply_delivery SET isolated_at_ms = ?
            WHERE client_id = ? AND refusals >= 3 AND first_refusal_ms <= ?
              AND EXISTS (SELECT 1 FROM outbox WHERE status = 'confirmed'
                AND confirmed_at_ms > first_refusal_ms AND confirmed_at_ms <= ?)
          `).run(failure.atMs, clientId, failure.atMs - 120_000, failure.atMs);
          if (parked.changes) {
            this.#db.prepare("DELETE FROM delivery_failures WHERE client_id = ?").run(clientId);
            return "isolated" as const;
          }
        } else {
          this.#db.prepare(`
            UPDATE reply_delivery SET refusals = 0, first_refusal_ms = NULL WHERE client_id = ?
          `).run(clientId);
        }
      }
      if (channel) save(channel, 1);
      return "deferred" as const;
    });
  }

  releaseIsolatedReplies(): number {
    return this.#transaction(() => {
      this.#db.exec(`UPDATE delivery_attempts SET manual = 1 WHERE client_id IN
        (SELECT client_id FROM reply_delivery WHERE isolated_at_ms IS NOT NULL)`);
      return Number(this.#db.prepare(`
        UPDATE reply_delivery SET isolated_at_ms = NULL, refusals = 0, first_refusal_ms = NULL
        WHERE isolated_at_ms IS NOT NULL
      `).run().changes);
    });
  }

  resetDelivery(): void {
    this.#db.exec("DELETE FROM delivery_failures");
  }

  deferTerminal(
    job: Pick<TerminalNotificationJob, "threadId" | "turnId">,
    kind: TerminalFailure,
    nowMs: number,
  ): void {
    // Allow one immediate maintenance pass after a live Stop. Subsequent
    // failures back off for 30s, 60s, ... up to 15min per exact turn.
    this.#transaction(() => {
      this.#db.prepare(`
      INSERT INTO terminal_retries(thread_id, turn_id, kind, attempts, retry_at_ms)
      SELECT thread_id, turn_id, ?, 1, ? FROM terminal_notification_jobs
      WHERE thread_id = ? AND turn_id = ?
      ON CONFLICT(thread_id, turn_id) DO UPDATE SET
        kind = excluded.kind,
        attempts = CASE WHEN kind = excluded.kind THEN attempts + 1 ELSE 1 END,
        retry_at_ms = excluded.retry_at_ms +
          CASE WHEN kind = excluded.kind THEN MIN(900000, 30000 << MIN(5, attempts - 1)) ELSE 30000 END
      `).run(kind, nowMs, job.threadId, job.turnId);
      if (kind === "unavailable") {
        this.#db.prepare(`
          UPDATE terminal_retries AS r SET retry_at_ms = ?
          WHERE r.thread_id = ? AND r.turn_id = ? AND EXISTS (
            SELECT 1 FROM terminal_notification_jobs j
            WHERE j.thread_id = r.thread_id AND j.turn_id = r.turn_id AND ${HISTORY_CANDIDATE}
          )
        `).run(nowMs + HISTORICAL_RETRY_MS, job.threadId, job.turnId, nowMs - DAY);
      }
    });
  }

  observeDesktopTurn(operationId: string, seen: boolean): void {
    if (seen) this.#seenOnDesktop.add(operationId);
    else this.#seenOnDesktop.delete(operationId);
  }

  hasDesktopTurn(operationId: string): boolean {
    return this.#seenOnDesktop.has(operationId);
  }

  workStats(): WorkStats {
    const empty = (): Stage => ({ count: 0, oldestAtMs: null });
    const work: WorkStats = {
      queued: { ...this.#db.prepare(
        "SELECT count(*) AS count, min(created_at_ms) AS oldestAtMs FROM queued_turns",
      ).get() as Stage },
      awaitingDesktop: empty(), desktopStarted: empty(), submitting: empty(),
      accepted: empty(), unknown: empty(),
    };
    const active = this.#db.prepare(`
      SELECT operation_id, created_at_ms, status, body IS NULL AS cleared
      FROM dispatch_intents WHERE completed_at_ms IS NULL
    `).all() as { operation_id: string; created_at_ms: number; status: "pending" | "accepted" | "unknown"; cleared: number }[];
    for (const row of active) {
      const key = row.status !== "pending" ? row.status
        : !row.cleared ? "submitting"
        : this.#seenOnDesktop.has(row.operation_id) ? "desktopStarted" : "awaitingDesktop";
      const stage = work[key];
      stage.count++;
      stage.oldestAtMs = Math.min(stage.oldestAtMs ?? Infinity, row.created_at_ms);
    }
    return work;
  }

  pipelineStats(nowMs = Date.now()): PipelineStats {
    const stage = (query: string) => ({ ...this.#db.prepare(
      "SELECT count(*) AS count, min(at_ms) AS oldestAtMs FROM (" + query + ")",
    ).get() as Stage });
    const historical = this.#db.prepare(`
      SELECT count(*) AS count, min(j.captured_at_ms) AS oldestAtMs
      FROM terminal_notification_jobs j JOIN terminal_retries r USING(thread_id, turn_id)
      WHERE ${HISTORY_CANDIDATE}
    `).get(nowMs - DAY) as Stage;
    const terminalFailure = this.#db.prepare(`
      SELECT kind, attempts, retry_at_ms AS retryAtMs, captured_at_ms AS capturedAtMs
      FROM terminal_notification_jobs j JOIN terminal_retries r USING(thread_id, turn_id)
      WHERE NOT (${HISTORY_CANDIDATE})
      ORDER BY captured_at_ms, thread_id, turn_id LIMIT 1
    `).get(nowMs - DAY) as PipelineStats["terminalFailure"];
    const work = this.workStats();
    const execution: Stage = { count: 0, oldestAtMs: null };
    for (const stage of Object.values(work)) {
      execution.count += stage.count;
      if (stage.oldestAtMs !== null) execution.oldestAtMs = Math.min(execution.oldestAtMs ?? Infinity, stage.oldestAtMs);
    }
    return {
      intake: stage(`
        SELECT accepted_at_ms AS at_ms FROM inbound_messages WHERE body IS NOT NULL
        UNION ALL SELECT accepted_at_ms FROM inbound_messages
          JOIN control_intents ON inbound_id = id
      `),
      execution, work, historical: { ...historical },
      verification: { ...this.#db.prepare(`
        SELECT count(*) AS count, min(at_ms) AS oldestAtMs FROM (
        SELECT captured_at_ms AS at_ms FROM terminal_notification_jobs j
        LEFT JOIN terminal_retries r USING(thread_id, turn_id)
        WHERE r.kind IS NULL OR NOT (${HISTORY_CANDIDATE})
        UNION ALL SELECT completed_at_ms FROM pending_desktop_notifications AS p
        WHERE NOT EXISTS (SELECT 1 FROM terminal_notification_jobs AS j
          WHERE j.thread_id = p.thread_id AND j.turn_id = p.turn_id)
        )
      `).get(nowMs - DAY) as Stage },
      blockedThreads: Number(this.#db.prepare(`
        SELECT count(*) AS n FROM desktop_turn_observations AS o
        WHERE EXISTS (SELECT 1 FROM queued_turns AS q WHERE q.thread_id = o.thread_id)
      `).get()?.n),
      ...(terminalFailure ? { terminalFailure } : {}),
    };
  }
}
