import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { isDesktopQueueDispatch, SqliteState } from "../src/bridge/sqlite-state.ts";
import { healthIssue } from "../src/bridge/health.ts";
import { formatDeliveryStatus } from "../src/cli/ilink.ts";
import type { TurnSubmission } from "../src/codex/codex-runtime.ts";
import { AppServerRpcError, CodexOutcomeUnknownError } from "../src/codex/protocol.ts";
import { SqliteTurnLeaseStore } from "../src/coordination/turn-lease.ts";
import { BridgeDaemon } from "../src/daemon/bridge-daemon.ts";

const threadId = "thread-desktop";
const session = {
  botId: "bot", controllerUserId: "controller", botToken: "mock", baseUrl: "https://test.invalid",
};

async function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "ilink-desktop-queue-"));
  const path = join(directory, "state.sqlite");
  const state = new SqliteState(path);
  const leases = new SqliteTurnLeaseStore(path);
  state.bindController({ accountId: "bot", boundAtMs: 1, userId: "controller" });
  state.setMainThreadId("unrelated-main");
  state.putNotificationRoute({
    threadId, eventId: "notification", deliveredAtMs: 10, expiresAtMs: 10_000,
  });
  const sent: { text: string; contextToken: string }[] = [];
  const queued: TurnSubmission[] = [];
  const turns: Record<string, unknown>[] = [];
  const deleted: string[] = [];
  const settings = {
    now: 1_000, loseAck: false, present: true, conflictThread: threadId,
    readThreadId: threadId, available: true, deleteWins: true, pending: false,
  };
  let inbound: { id: number; text: string } | undefined;
  const create = () => new BridgeDaemon({
    bridgeInstanceId: randomUUID(),
    codex: {
      close() {}, onEvent() { return () => {}; },
      async readThread(input) {
        assert.equal(input.threadId, threadId);
        return { thread: { id: settings.readThreadId, source: "vscode", threadSource: "user",
          status: { type: "notLoaded" }, turns } };
      },
      async resumeThread(id) {
        assert.equal(id, threadId);
        throw new AppServerRpcError(-32600, "thread " + settings.conflictThread + " already has an active writer");
      },
      async setThreadName() { return {}; },
      async startThread() { assert.fail("must never fork or start another thread"); },
      async startTurn() { assert.fail("must never submit a second copy"); },
      async queueTurn(input) {
        assert.equal(input.threadId, threadId);
        assert.equal(leases.getLease(threadId), null, "the desktop hook must be free to acquire its lease");
        const dispatch = state.listUnresolvedDispatchIntents()[0];
        assert.ok(dispatch && isDesktopQueueDispatch(dispatch));
        assert.equal(dispatch.body, null);
        queued.push(input);
        settings.pending = true;
        if (settings.loseAck) throw new CodexOutcomeUnknownError("thread/queue/add", "timeout");
      },
      async findQueuedTurn(id, clientId) {
        if (!settings.available) throw new AppServerRpcError(-32601, "unknown method");
        assert.equal(id, threadId);
        return settings.pending && queued.at(-1)?.clientUserMessageId === clientId ? "our-queue-item" : null;
      },
      async deleteQueuedTurn(id, queuedId) {
        assert.equal(id, threadId);
        deleted.push(queuedId);
        settings.pending = false;
        return settings.deleteWins;
      },
    },
    hookReceiver: { async close() {}, async start() {}, async drainSpool() { return 0; } },
    ilink: {
      async getUpdates({ cursor }) {
        if (!inbound) return { cursor, kind: "timeout" as const };
        const { id, text } = inbound;
        inbound = undefined;
        return { cursor: randomUUID(), kind: "updates" as const, messages: [{
          context_token: "ctx-" + id, from_user_id: "controller", message_id: id,
          item_list: [{ type: 1, text_item: { text } }],
        }] };
      },
      async sendText({ clientId, text, contextToken }) {
        sent.push({ text, contextToken });
        return { accepted: true as const, clientId };
      },
    },
    inboxDirectory: join(directory, "Inbox"), leases, state, session,
    newId: randomUUID, now: () => settings.now,
    presence: async () => settings.present ? "present" : "away",
  });
  let daemon = create();
  t.after(async () => {
    await daemon.stop();
    leases.close();
    state.close();
    rmSync(directory, { recursive: true, force: true });
  });
  await daemon.start();
  return {
    settings, sent, queued, turns, deleted, state, leases,
    async poll(id?: number, text = "continue this conversation") {
      if (id) inbound = { id, text };
      return daemon.pollOnce();
    },
    async restart() {
      await daemon.stop();
      daemon = create();
      await daemon.start();
    },
    begin(turnId: string, clientId = queued.at(-1)?.clientUserMessageId) {
      assert.ok(clientId);
      const turn = {
        id: turnId, status: "interrupted", completedAt: null as number | null, startedAt: 1,
        items: [{ type: "userMessage", clientId }, {
          type: "agentMessage", phase: "final_answer", text: "answer to " + turnId,
        }],
      };
      turns.push(turn);
      settings.pending = false;
      return turn;
    },
    async stop(turnId: string) {
      await daemon.ingestHookEvent({
        eventName: "Stop", sessionId: threadId, turnId, capturedAtMs: settings.now,
        source: "codex-ilink-guard", schemaVersion: 1, model: null, permissionMode: null,
        toolName: null, cwd: null,
      });
    },
  };
}

for (const pollFirst of [true, false]) {
  test("a desktop-owned reply completes once with " + (pollFirst ? "poll before Stop" : "Stop before poll"), async (t) => {
    const f = await fixture(t);
    f.settings.present = !pollFirst;
    assert.deepEqual(await f.poll(1), { accepted: 1, sent: 0 });
    assert.equal(f.state.getBinding(1_000)?.threadId, threadId);
    assert.equal(f.sent.length, 0);
    assert.deepEqual(f.state.listPendingOutbox(), []);
    assert.equal(f.queued[0]?.text, "continue this conversation");
    assert.equal(f.queued[0]?.clientUserMessageId.includes("controller"), false);
    await f.restart();
    await f.poll(1);
    assert.equal(f.queued.length, 1);
    assert.equal(f.leases.tryAcquire({
      owner: "desktop", instanceId: "desktop", operationId: "turn-1", turnId: "turn-1",
      createdAtMs: 1_000, threadId,
    }).acquired, true);
    const other = f.begin("someone-else", "another-client");
    other.status = "completed";
    const turn = f.begin("turn-1");
    f.settings.now += 200_000;
    await f.poll();
    assert.equal(f.sent.length, 0, "an external interrupted/null snapshot is still running");
    assert.equal(f.state.countActiveDispatches(), 1);
    assert.deepEqual(f.deleted, []);
    turn.status = "completed";
    turn.completedAt = 201;
    if (pollFirst) await f.poll();
    await f.stop(turn.id);
    await f.poll();
    await f.stop(turn.id);
    await f.restart();
    await f.poll();
    assert.equal(f.leases.getLease(threadId), null);
    assert.equal(f.state.countActiveDispatches(), 0);
    assert.deepEqual(f.sent, [{ contextToken: "ctx-1", text: "answer to turn-1" }]);
    assert.equal(f.state.listLiveNotificationRoutes(f.settings.now).length, 0);
    assert.equal(f.state.listPendingDesktopNotifications().length, 0);
  });
}

test("only a matching Desktop turn clears a long handoff warning, without replaying the submission", async (t) => {
  const f = await fixture(t);
  const report = () => ({ delivery: {
    ...f.state.outboxStats(), stages: f.state.recovery.pipelineStats(f.settings.now),
  } });
  await f.poll(1);
  assert.equal(report().delivery.stages.work.awaitingDesktop.count, 1);
  assert.equal(report().delivery.stages.work.queued.count, 0);
  f.settings.readThreadId = "other-thread";
  const turn = f.begin("our-turn");
  f.settings.now += 300_000;
  await f.poll();
  assert.equal(healthIssue(report(), f.settings.now), "queue");
  assert.match(formatDeliveryStatus(report().delivery), /待电脑确认 1/u);
  f.settings.readThreadId = threadId;
  await f.poll();
  assert.equal(healthIssue(report(), f.settings.now), undefined);
  assert.equal(report().delivery.stages.work.desktopStarted.count, 1);
  assert.match(formatDeliveryStatus(report().delivery), /电脑已开始，等待结果 1/u);
  assert.doesNotMatch(JSON.stringify(report()), /ctx-1|thread-desktop|our-turn|continue this conversation/u);
  await f.restart();
  assert.equal(report().delivery.stages.work.desktopStarted.count, 1);
  assert.equal(f.sent.length, 0);
  turn.status = "completed";
  await f.poll();
  assert.equal(report().delivery.stages.execution.count, 0);
  assert.equal(f.queued.length, 1);
  assert.equal(f.sent.length, 1);
  assert.deepEqual(f.deleted, []);
});

test("st identifies a Desktop handoff and a started task, even for an externally interrupted/null snapshot", async t => {
  const f = await fixture(t);
  await f.poll(1);
  await f.poll(2, "st");
  assert.match(f.sent.at(-1)?.text ?? "", /待电脑确认/u);
  f.begin("running");
  f.settings.now += 6 * 60_000;
  await f.poll(3, "st");
  assert.match(f.sent.at(-1)?.text ?? "", /电脑已开始，等待结果/u);
  assert.doesNotMatch(f.sent.at(-1)?.text ?? "", /待电脑确认|状态：空闲/u);
  assert.equal(f.queued.length, 1);
  assert.equal(f.state.countQueuedTurns(), 0);
  assert.equal(f.deleted.length, 0);
});

test("lost queue ACK and a restart never replay or reroute consecutive messages", async (t) => {
  const f = await fixture(t);
  f.settings.loseAck = true;
  await f.poll(1);
  await f.poll(2, "second question");
  assert.match(f.sent[0]?.text ?? "", /先别重发/u);
  assert.equal(f.queued.length, 1);
  await f.restart();
  f.settings.loseAck = false;
  f.begin("first").status = "completed";
  await f.poll();
  assert.deepEqual(f.queued.map(({ text }) => text), ["continue this conversation", "second question"]);
  f.begin("second").status = "completed";
  await f.poll();
  assert.deepEqual(f.sent.filter(({ text }) => text.startsWith("answer")), [
    { contextToken: "ctx-1", text: "answer to first" },
    { contextToken: "ctx-2", text: "answer to second" },
  ]);
  assert.equal(f.state.countActiveDispatches(), 0);
  assert.equal(f.state.countQueuedTurns(), 0);
});

test("only a confirmed deletion can report a native queue timeout as not executed", async (t) => {
  const f = await fixture(t);
  await f.poll(1);
  f.settings.now += 90_000;
  await f.poll();
  await f.poll(1);
  assert.deepEqual(f.deleted, ["our-queue-item"]);
  assert.equal(f.queued.length, 1);
  assert.equal(f.state.countActiveDispatches(), 0);
  assert.match(f.sent.at(-1)?.text ?? "", /撤回，未执行/u);
});

test("desktop winning the dequeue race still delivers the answer without a false timeout", async (t) => {
  const f = await fixture(t);
  f.settings.deleteWins = false;
  await f.poll(1);
  f.settings.now += 90_000;
  await f.poll();
  assert.equal(f.sent.length, 0);
  f.begin("won-race").status = "completed";
  await f.poll();
  assert.equal(f.sent.at(-1)?.text, "answer to won-race");
  assert.equal(f.queued.length, 1);
});

test("a real interruption is distinguished from a running turn by persisted completion time", async (t) => {
  const f = await fixture(t);
  await f.poll(1);
  const turn = f.begin("stopped");
  await f.poll();
  assert.equal(f.sent.length, 0);
  turn.completedAt = 2;
  await f.poll();
  assert.equal(f.state.countActiveDispatches(), 0);
  assert.match(f.sent.at(-1)?.text ?? "", /任务已中断/u);
});

test("missing queue and history after timeout give an uncertain result without a second write", async (t) => {
  const f = await fixture(t);
  f.settings.loseAck = true;
  await f.poll(1);
  f.settings.pending = false;
  f.settings.now += 180_000;
  await f.poll(1);
  assert.equal(f.queued.length, 1);
  assert.equal(f.state.countActiveDispatches(), 0);
  assert.deepEqual(f.deleted, []);
  assert.match(f.sent.at(-1)?.text ?? "", /未能在原聊天里确认/u);
});

test("a reply waits behind the desktop lease and is passed to the original writer after Stop", async (t) => {
  const f = await fixture(t);
  const turnId = "working";
  f.leases.tryAcquire({
    threadId, turnId, operationId: turnId, createdAtMs: 1, owner: "desktop", instanceId: "desktop",
  });
  await f.poll(1);
  assert.equal(f.queued.length, 0);
  f.settings.now += 200_000;
  f.turns.push({ id: turnId, status: "completed", items: [] });
  await f.poll();
  assert.equal(f.queued.length, 0, "do not assume ownership before an exact Stop");
  await f.stop(turnId);
  assert.equal(f.queued.length, 1);
  assert.equal(f.queued[0]?.threadId, threadId);
  assert.equal(f.leases.getLease(threadId), null);
});

test("unavailable native queue keeps the bounded writer wait", async (t) => {
  const f = await fixture(t);
  f.settings.available = false;
  await f.poll(1);
  assert.equal(f.state.countQueuedTurns(), 1);
  assert.equal(f.queued.length, 0);
  f.settings.available = true;
  await f.restart();
  assert.equal(f.queued.length, 1);
});

test("a mismatched writer error cannot submit to a native queue", async (t) => {
  const f = await fixture(t);
  f.settings.conflictThread = "other-thread";
  await f.poll(1);
  assert.equal(f.queued.length, 0);
  assert.equal(f.state.countActiveDispatches(), 0);
  assert.match(f.sent.at(-1)?.text ?? "", /未执行/u);
});

test("s1 verifies the original thread read before binding to a desktop-owned conversation", async (t) => {
  const f = await fixture(t);
  f.state.replaceSessionSnapshot({
    archived: false, createdAtMs: 10, expiresAtMs: 2_000, hasNext: false,
    page: 1, projectPath: null, threads: [{ archived: false, projectPath: null, threadId }],
  });
  f.settings.readThreadId = "wrong-thread";
  await f.poll(1, "s1");
  assert.equal(f.state.getBinding(1_000), null);
  f.settings.readThreadId = threadId;
  await f.poll(2, "s1");
  assert.equal(f.state.getBinding(1_000)?.threadId, threadId);
  assert.match(f.sent.at(-1)?.text ?? "", /接着聊/u);
  await f.poll(3, "keep going");
  assert.equal(f.queued[0]?.threadId, threadId);
});
