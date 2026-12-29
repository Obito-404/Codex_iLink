import { createHash } from "node:crypto";
import type { OutboxItem, PendingOutboxInput } from "./sqlite-state.ts";
import { parseDesktopNotificationClientId } from "./desktop-notification-identity.ts";

const SUMMARY_PREFIX = "codex-ilink:desktop-summary:";
const MISSED_AFTER_MS = 30 * 60_000;

export function deliveryPriority(clientId: string): number {
  if (clientId.startsWith(SUMMARY_PREFIX)) return 2;
  const source = parseDesktopNotificationClientId(clientId);
  if (!source) return 0;
  return source.origin === "automation" ? 1 : 2;
}

/** Compact only whole ordinary Desktop notifications that were already
 * stale when the controller returned. Time or a restart alone cannot age
 * live notifications into a summary. The original answers live in Codex. */
export function planDesktopSummary(
  pending: readonly Pick<OutboxItem, "clientId" | "targetUserId" | "createdAtMs">[],
  lastInboundAtMs: number,
  targetUserId: string,
  contextToken: string,
  nowMs: number,
): { clientIds: string[]; summary: PendingOutboxInput } | null {
  const groups = new Map<string, string[]>();
  const clientIds: string[] = [];
  let count = 0;
  for (const item of pending) {
    if (item.targetUserId !== targetUserId) continue;
    const summary = /^codex-ilink:desktop-summary:([1-9]\d*):[a-f0-9]{32}$/u.exec(item.clientId);
    if (summary) {
      count += Number(summary[1]);
      clientIds.push(item.clientId);
      continue;
    }
    if (item.createdAtMs > lastInboundAtMs - MISSED_AFTER_MS) continue;
    const id = parseDesktopNotificationClientId(item.clientId);
    if (id?.origin !== "desktop") continue;
    // Parts are committed together and sent in order. No first part means
    // a prefix has already been accepted and the remainder must be delivered.
    if (id.part === null || id.part === 1) {
      groups.set(id.baseClientId, [item.clientId]);
    } else {
      groups.get(id.baseClientId)?.push(item.clientId);
    }
  }
  if (groups.size + clientIds.length < 2) return null;
  count += groups.size;
  if (!Number.isSafeInteger(count)) return null;
  for (const parts of groups.values()) clientIds.push(...parts);
  const digest = createHash("sha256").update(JSON.stringify(clientIds)).digest("hex").slice(0, 32);
  return {
    clientIds,
    summary: {
      body: `有 ${count} 条较早的桌面任务通知未能及时送达。完整结果保留在 Codex Desktop，请打开原会话查看。`,
      clientId: `${SUMMARY_PREFIX}${count}:${digest}`,
      contextToken,
      createdAtMs: nowMs,
      targetUserId,
    },
  };
}
