import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { BridgeEngine } from "../src/bridge/bridge.ts";
import { OutboxWorker } from "../src/bridge/outbox-worker.ts";
import { formatDailyStats } from "../src/bridge/runtime-metrics.ts";
import { SqliteState } from "../src/bridge/sqlite-state.ts";

const session = { botId: "bot", controllerUserId: "owner", botToken: "private", baseUrl: "https://example.invalid" };
const day = 86_400_000;
function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "ilink-stats-"));
  const path = join(dir, "state.sqlite");
  let state = new SqliteState(path);
  state.bindController({ accountId: "bot", userId: "owner", boundAtMs: 1 });
  t.after(() => {
    state.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    get state() { return state; },
    restart() { state.close(); state = new SqliteState(path); },
    add(clientId: string, createdAtMs = 10) {
      state.enqueueOutbox({ clientId, createdAtMs, targetUserId: "owner", body: "private payload", contextToken: "private-ctx" });
    },
  };
}

test("daily delay uses nearest-rank P95 and an exact time window without inventing zeroes", t => {
  const f = setup(t);
  assert.match(formatDailyStats(f.state.metrics.daily(day)), /暂无样本/u);
  for (let i = 1; i <= 20; i++) {
    f.add(String(i), day - i * 10);
    f.state.confirmOutbox(String(i), day);
    f.state.confirmOutbox(String(i), day);
  }
  f.restart();
  const stats = f.state.metrics.daily(2 * day);
  assert.deepEqual([stats.sent, stats.averageMs, stats.p95Ms], [20, 105, 190]);
  assert.equal(f.state.metrics.daily(2 * day + 1).sent, 0);
  f.state.pruneExpiredTransportState(2 * day + 1);
  assert.equal(f.state.metrics.daily(day).sent, 0);
});

test("fast retries and deferred retries count once per attempt across restarts", async t => {
  const f = setup(t);
  let now = 100;
  f.add("retry");
  let count = 0;
  const build = () => new OutboxWorker({
    state: f.state, session, now: () => now, sleep: async () => {},
    ilink: { async sendText({ clientId }) {
      if (++count <= 3) throw new Error("network");
      return { clientId, accepted: true };
    } },
  });
  await build().drain();
  f.restart();
  await build().drain();
  assert.equal(f.state.metrics.daily(now).failed, 3);
  now += 30_000;
  await build().drain();
  const stats = f.state.metrics.daily(now);
  assert.deepEqual([stats.sent, stats.failed, stats.retries, stats.recovered], [1, 3, 3, 1]);
  assert.match(formatDailyStats(stats), /25\.0%（1\/4）/u);
});

test("queue waits include pending items, and a removed head is counted only on committed removal", t => {
  const { state } = setup(t);
  const queued = state.enqueueQueuedTurn({ threadId: "thread", body: "private", createdAtMs: 10, dedupeKey: "key" });
  assert.equal(state.metrics.daily(70).longestQueueMs, 60);
  const reject = { dedupeKey: "key", queuedTurnId: queued.id, threadId: "thread",
    outbox: { body: "reply", clientId: "rejected", createdAtMs: 110, contextToken: "ctx", targetUserId: "owner" } };
  assert.equal(state.rejectQueuedTurnWithOutbox({ ...reject, dedupeKey: "wrong" }), null);
  state.rejectQueuedTurnWithOutbox(reject);
  assert.equal(state.metrics.daily(5000).longestQueueMs, 100);
  assert.equal(state.metrics.daily(day + 111).longestQueueMs, null);
});

test("quoted status counts exact matches once, stats needs no Codex call and returns no identifiers", async t => {
  const f = setup(t);
  const id = "codex-ilink:desktop:private-thread:private-turn:final";
  f.add(id);
  f.state.confirmOutbox(id, 20, undefined, "900");
  const sent: string[] = [];
  const bridge = new BridgeEngine({
    state: f.state, session, now: () => 100, newId: () => "x",
    ilink: { async sendText({ text, clientId }) { sent.push(text); return { clientId, accepted: true }; } },
  });
  t.after(() => bridge.close());
  const batch = { cursor: "a", messages: ["900", "901", ""].map((ref, i) => ({
    message_id: i + 1, context_token: "private-ctx", from_user_id: "owner",
    item_list: [{ type: 1 as const, text_item: { text: ref ? "st" : "stats" },
      ...(ref ? { ref_msg: { svr_id: ref } } : {}) }],
  })) };
  await bridge.ingestBatch(batch);
  await bridge.ingestBatch(batch);
  f.state.metrics.quote(session, "1", true, 100);
  const stats = f.state.metrics.daily(100);
  assert.deepEqual([stats.matched, stats.missed], [1, 1]);
  assert.equal(sent.length, 3);
  assert.match(sent[2]!, /引用匹配率.*50\.0%/u);
  assert.doesNotMatch(sent[2]!, /private|owner|900|901/u);
});
