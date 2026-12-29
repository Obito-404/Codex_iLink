import type { DatabaseSync } from "node:sqlite";
import type { ILinkSession } from "../ilink/protocol.ts";

const DAY_MS = 24 * 60 * 60_000;

export type DailyStats = {
  sent: number;
  failed: number;
  retries: number;
  recovered: number;
  averageMs: number | null;
  p95Ms: number | null;
  longestQueueMs: number | null;
  matched: number;
  missed: number;
};

/** Shares the state connection so that a confirmation and its sample commit
 * together. No message bodies, context tokens or remote IDs enter samples. */
export class RuntimeMetrics {
  readonly #db: DatabaseSync;
  readonly #transaction: <T>(fn: () => T) => T;

  constructor(db: DatabaseSync, transaction: <T>(fn: () => T) => T) {
    this.#db = db;
    this.#transaction = transaction;
  }

  #sampleDelivery(clientId: string, now: number, kind: "sent" | "failed"): void {
    this.#db.prepare(`
      INSERT INTO runtime_samples(at_ms, kind, duration_ms, retried, recovered)
      SELECT ?, ?, CASE WHEN ? = 'sent' THEN max(0, ? - o.created_at_ms) END,
             coalesce(a.manual = 0, 0), ? = 'sent' AND a.client_id IS NOT NULL
      FROM outbox o LEFT JOIN delivery_attempts a USING(client_id)
      WHERE o.client_id = ? AND o.status = 'pending'
    `).run(now, kind, kind, now, kind, clientId);
  }

  failed(clientId: string, now: number): void {
    this.#transaction(() => {
      this.#sampleDelivery(clientId, now, "failed");
      this.#db.prepare(`
        INSERT INTO delivery_attempts(client_id)
        SELECT client_id FROM outbox WHERE client_id = ? AND status = 'pending'
        ON CONFLICT(client_id) DO UPDATE SET manual = 0
      `).run(clientId);
    });
  }

  /** Called before the outbox changes from pending to confirmed. */
  confirmed(clientId: string, now: number): void {
    this.#sampleDelivery(clientId, now, "sent");
    this.#db.prepare("DELETE FROM delivery_attempts WHERE client_id = ?").run(clientId);
  }

  quote(session: Pick<ILinkSession, "botId" | "controllerUserId">,
    messageId: string, matched: boolean, now: number): void {
    this.#db.prepare(`
      INSERT INTO runtime_samples(at_ms, kind, inbound_row)
      SELECT ?, ?, id FROM inbound_messages
      WHERE account_id = ? AND controller_user_id = ? AND message_id = ?
      ON CONFLICT(inbound_row) DO NOTHING
    `).run(now, matched ? "matched" : "missed", session.botId, session.controllerUserId, messageId);
  }

  leftQueue(createdAtMs: number, now: number): void {
    this.#db.prepare(`
      INSERT INTO runtime_samples(at_ms, kind, duration_ms) VALUES (?, 'queue', ?)
    `).run(now, Math.max(0, now - createdAtMs));
  }

  prune(now: number): void {
    this.#db.prepare("DELETE FROM runtime_samples WHERE at_ms < ?").run(now - DAY_MS);
  }

  daily(now: number): DailyStats {
    // Nearest-rank P95. An in-flight queue wait is also visible, even if
    // the item joined before the window and has not yet been promoted.
    return { ...this.#db.prepare(`
      WITH samples AS (
        SELECT kind, duration_ms, retried, recovered FROM runtime_samples
        WHERE at_ms >= ? AND at_ms <= ?
      ), delivered AS (
        SELECT duration_ms, row_number() OVER (ORDER BY duration_ms) AS n,
               count(*) OVER () AS total FROM samples WHERE kind = 'sent'
      ), waits AS (
        SELECT duration_ms AS ms FROM samples WHERE kind = 'queue'
        UNION ALL SELECT max(0, ? - created_at_ms) FROM queued_turns WHERE created_at_ms <= ?
      )
      SELECT count(*) FILTER (WHERE kind = 'sent') AS sent,
             count(*) FILTER (WHERE kind = 'failed') AS failed,
             count(*) FILTER (WHERE kind = 'matched') AS matched,
             count(*) FILTER (WHERE kind = 'missed') AS missed,
             coalesce(sum(retried), 0) AS retries, coalesce(sum(recovered), 0) AS recovered,
             avg(duration_ms) FILTER (WHERE kind = 'sent') AS averageMs,
             (SELECT duration_ms FROM delivered WHERE n = (95 * total + 99) / 100) AS p95Ms,
             (SELECT max(ms) FROM waits) AS longestQueueMs
      FROM samples
    `).get(now - DAY_MS, now, now, now) as DailyStats };
  }
}

function ratio(ok: number, failed: number): string {
  const total = ok + failed;
  return total ? `${(100 * ok / total).toFixed(1)}%（${ok}/${total}）` : "暂无样本";
}

function duration(ms: number | null): string {
  if (ms === null) return "暂无样本";
  if (ms < 1000) return `${Math.round(ms)} 毫秒`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} 秒`;
  return `${(ms / 60_000).toFixed(1)} 分钟`;
}

export function formatDailyStats(stats: DailyStats): string {
  return [
    "iLink 最近 24 小时（从启用统计起）",
    `微信接口确认率　${ratio(stats.sent, stats.failed)}`,
    `投递延迟　平均 ${duration(stats.averageMs)}　P95 ${duration(stats.p95Ms)}`,
    `自动重试　${stats.retries} 次　失败后恢复　${stats.recovered} 条`,
    `本机最长排队　${duration(stats.longestQueueMs)}`,
    `引用匹配率　${ratio(stats.matched, stats.missed)}`,
    "按发件箱投递尝试统计，接口确认不代表手机已收到。",
  ].join("\n");
}
