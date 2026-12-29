import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { BridgeEngine } from "../src/bridge/bridge.ts";
import { DesktopRecovery } from "../src/bridge/desktop-recovery.ts";
import { inboundReplyClientId } from "../src/bridge/inbox.ts";
import { OutboxWorker } from "../src/bridge/outbox-worker.ts";
import { recoveryFor } from "../src/bridge/recovery-store.ts";
import { SqliteState } from "../src/bridge/sqlite-state.ts";
import { formatDeliveryStatus } from "../src/cli/ilink.ts";
import { SqliteTurnLeaseStore } from "../src/coordination/turn-lease.ts";
import { ILinkError } from "../src/ilink/protocol.ts";
import { supportsConcurrentWal } from "../src/runtime/sqlite-runtime.ts";

const session = {
  botId: "bot", controllerUserId: "owner", botToken: "private", baseUrl: "https://example.invalid",
};

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "ilink-recovery-"));
  const file = join(root, "state.sqlite");
  let state = new SqliteState(file);
  state.bindController({ accountId: session.botId, userId: session.controllerUserId, boundAtMs: 1 });
  const cleanup: (() => void)[] = [];
  t.after(() => {
    for (const close of cleanup) close();
    state.close();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    root, file, state, cleanup,
    reopen() {
      state.close();
      state = new SqliteState(file);
      return state;
    },
    receive(...ids: string[]) {
      return state.acceptInboundBatch({
        accountId: session.botId, controllerUserId: session.controllerUserId,
        nextCursor: "next", updatedAtMs: 20,
        messages: ids.map((id) => ({
          body: "sensitive control", contextToken: "private " + id, messageId: id, receivedAtMs: 10,
        })),
      });
    },
  };
}

test("a restart regenerates queries, reports uncertain effects once and cannot replay approval codes", async (t) => {
  const f = fixture(t);
  f.receive("a", "b", "c");
  const { recovery } = f.state;
  assert.equal(recovery.claimControl(session, "a", recoveryFor({ kind: "status" })), true);
  assert.equal(recovery.claimControl(session, "a", "check"), false);
  assert.equal(recovery.claimControl(session, "b", recoveryFor({ kind: "clearSession" })), true);
  assert.equal(recovery.claimControl(session, "c", recoveryFor({ kind: "approve", code: "SECRET" })), true);
  assert.equal(recoveryFor({ kind: "sessions", page: "next" }), "check");
  assert.equal(recoveryFor({ kind: "controlSequence", intents: [{ kind: "newSession" }] }), "check");
  assert.doesNotMatch(JSON.stringify(recovery.pendingControls(session)), /SECRET|sensitive/u);
  assert.equal(f.state.listInboundMessages().every((m) => m.body === null), true);
  assert.equal(f.state.pruneExpiredTransportState(40 * 86_400_000).terminalInboundMessages, 0);
  const state = f.reopen();
  const bridge = new BridgeEngine({
    state, session, now: () => 99, newId: () => "unused",
    ilink: { async sendText() { assert.fail("use the durable outbox"); } },
    codex: {
      async startTurn() { assert.fail("no repeated submissions"); },
      async startThread() { assert.fail("no repeated effects"); },
    },
    wakeOutbox() {},
  });
  f.cleanup.push(() => bridge.close());
  assert.deepEqual(state.recovery.pendingControls({ ...session, botId: "other" }), []);
  assert.equal(state.recovery.pipelineStats().intake.count, 3);
  await bridge.restorePendingWork();
  assert.equal(state.recovery.pipelineStats().intake.count, 0);
  await bridge.restorePendingWork();
  const items = state.listPendingOutbox();
  assert.equal(items.length, 3);
  assert.match(items[0]!.body!, /会话/u);
  assert.equal(items[0]!.clientId, inboundReplyClientId(session.botId, "a"));
  for (const item of items.slice(1)) assert.match(item.body!, /未自动重试/u);
  assert.equal(f.receive("a", "b", "c").duplicateCount, 3);
});

test("abrupt exit after claim, during a mutation and after outbox commit leaves one response per command", async (t) => {
  const f = fixture(t);
  const run = (point: string, text: string) => {
    const child = spawnSync(process.execPath, [
      "--experimental-strip-types", "--input-type=module", "--eval",
      `import { BridgeEngine } from ${JSON.stringify(new URL("../src/bridge/bridge.ts", import.meta.url))};
       import { SqliteState } from ${JSON.stringify(new URL("../src/bridge/sqlite-state.ts", import.meta.url))};
       const state = new SqliteState(${JSON.stringify(f.file)});
       const bridge = new BridgeEngine({
         state, session: ${JSON.stringify(session)}, inboxDirectory: ${JSON.stringify(f.root)},
         now: () => 40, newId: () => "unused", newThreadPermissions: () => ({}),
         ilink: {}, wakeOutbox() { process.exit(73); },
         codex: {
           async listThreads() { process.exit(71); },
           async startThread() { process.exit(72); },
         },
       });
       await bridge.ingestBatch({ cursor: "next", messages: [{
         context_token: "ctx", message_id: ${JSON.stringify(point)}, from_user_id: "owner",
         item_list: [{ type: 1, text_item: { text: ${JSON.stringify(text)} } }],
       }] });`,
    ], { encoding: "utf8", timeout: 10_000 });
    assert.equal(child.status, Number(point), child.stderr);
  };
  run("71", "st");
  run("72", "new");
  run("73", "help");
  const state = f.reopen();
  assert.equal(state.recovery.pendingControls(session).length, 2);
  assert.equal(state.outboxStats().pending, 1);
  const bridge = new BridgeEngine({
    state, session, now: () => 99, newId: () => "unused",
    ilink: { async sendText() { assert.fail("unexpected send"); } }, wakeOutbox() {},
  });
  f.cleanup.push(() => bridge.close());
  await bridge.restorePendingWork();
  const reply = (id: string) => state.getOutbox(inboundReplyClientId(session.botId, id))?.body ?? "";
  assert.match(reply("71"), /会话/u);
  assert.match(reply("72"), /未自动重试/u);
  assert.match(reply("73"), /微信命令/u);
  assert.equal(state.outboxStats().pending, 3);
  assert.equal(state.recovery.pendingControls(session).length, 0);
});

test("outbox failure rolls back control completion, while a no-text decision retires its marker", (t) => {
  const f = fixture(t);
  f.receive("x", "y");
  const { recovery } = f.state;
  const reply = { clientId: "collision", contextToken: "ctx", body: "first", targetUserId: "owner", createdAtMs: 99 };
  f.state.enqueueOutbox(reply);
  recovery.claimControl(session, "x", "check");
  recovery.claimControl(session, "y", "check");
  assert.throws(() => recovery.finishControl(session, "x", { ...reply, body: "different" }), /collision/u);
  recovery.finishControl(session, "y");
  assert.deepEqual(f.reopen().recovery.pendingControls(session).map((m) => m.messageId), ["x"]);
});

test("the SQLite runtime gate recognizes both upstream WAL fixes and backports", () => {
  for (const version of ["3.50.4", "3.50.6", "3.51.2", "3.44.5", "3.49.9", undefined, "3.51"]) {
    assert.equal(supportsConcurrentWal(version), false);
  }
  for (const version of ["3.51.3", "3.50.7", "3.44.6", "3.52.0", "4.0.0"]) {
    assert.equal(supportsConcurrentWal(version), true);
  }
});

test("real st, help and quoted st bypass a refused command after restart, dependent replies retain FIFO", async t => {
  const f = fixture(t);
  let now = 100;
  const id = (key: string) => inboundReplyClientId(session.botId, key);
  for (const key of ["old", "next"]) {
    f.state.enqueueOutbox({ clientId: id(key), body: key, contextToken: "old-ctx", targetUserId: "owner", createdAtMs: now++ });
  }
  const sent: string[] = [];
  let reject = true;
  const ilink = { async sendText({ clientId }: { clientId: string }) {
    sent.push(clientId);
    if (reject && clientId === id("old")) throw new ILinkError({ kind: "send-refused", message: "refused", ret: -2 });
    return { accepted: true as const, clientId };
  } };
  const worker = (state: SqliteState) => new OutboxWorker({ state, session, ilink, now: () => now });
  await worker(f.state).drain();
  assert.deepEqual(sent.splice(0), [id("old")]);
  const bridge = new BridgeEngine({
    state: f.state, session, ilink, wakeOutbox() {}, now: () => now++, newId: () => "unique",
  });
  await bridge.ingestBatch({ cursor: "new", messages: ["st", "help", "st"].map((text, index) => ({
    from_user_id: "owner", message_id: 10 + index, context_token: "new-" + index,
    item_list: [{ type: 1, text_item: { text },
      ...(index === 2 ? { ref_msg: { svr_id: "999" } } : {}) }],
  })) });
  bridge.close();
  const state = f.reopen();
  const w = worker(state);
  await w.drain();
  assert.deepEqual(sent.splice(0), [id("10"), id("11"), id("12"), id("old")]);
  assert.equal(state.getOutbox(id("next"))?.status, "pending");
  reject = false;
  now += 61_000;
  await w.drain();
  assert.deepEqual(sent, [id("old"), id("next")]);
  assert.equal(state.outboxStats().pending, 0);
});

test("a repeated command rejection is isolated only with independent success, recoverable without a new submission", async t => {
  const f = fixture(t);
  const clientId = inboundReplyClientId("bot", "old");
  let now = 100;
  f.state.enqueueOutbox({ clientId, body: "secret reply", contextToken: "secret", targetUserId: "owner", createdAtMs: now });
  const w = new OutboxWorker({ state: f.state, now: () => now, session, ilink: {
    async sendText({ clientId: id }) {
      if (id === clientId) throw new ILinkError({ kind: "send-refused", ret: -2, message: "mock" });
      return { accepted: true as const, clientId: id };
    },
  } });
  for (let i = 0; i < 3; i++) { await w.drain(); now += 120_000; }
  assert.equal(f.state.outboxStats().isolated, 0, "whole-channel outages must not quarantine");
  f.state.enqueueOutbox({ clientId: "second", body: "independent", contextToken: "new", targetUserId: "owner", createdAtMs: now });
  await w.drain();
  assert.equal(f.state.outboxStats().isolated, 0);
  now += 300_000;
  await w.drain();
  assert.equal(w.status().pending, 0);
  assert.equal(w.status().isolated, 1);
  assert.match(formatDeliveryStatus(w.status()), /retry-replies/u);
  assert.doesNotMatch(JSON.stringify(w.status()), /secret|codex-ilink:inbound|private text/u);
  const state = f.reopen();
  f.receive("fresh");
  const sent: string[] = [];
  const recovered = new OutboxWorker({ state, session, now: () => now, ilink: {
    async sendText({ clientId: id }) { sent.push(id); return { accepted: true as const, clientId: id }; },
  } });
  await recovered.drain();
  assert.equal(sent.length, 0);
  assert.equal(state.recovery.releaseIsolatedReplies(), 1);
  assert.equal(state.recovery.releaseIsolatedReplies(), 0);
  await recovered.drain();
  assert.deepEqual(sent, [clientId]);
  assert.equal(state.getOutbox(clientId)?.body, null);
  assert.equal(state.outboxStats().isolated, 0);
});

test("persistent refusal survives repeated restarts and duplicate input, a new id clears it before wake", async (t) => {
  const f = fixture(t);
  f.receive("1");
  for (const clientId of ["A", "B", "C"]) f.state.enqueueOutbox({
    clientId, contextToken: "private", targetUserId: "owner", createdAtMs: 5, body: "secret",
  });
  let calls = 0;
  let now = 100;
  const worker = (state: SqliteState) => new OutboxWorker({
    state, now: () => now, session,
    ilink: { async sendText() {
      calls++;
      throw new ILinkError({ kind: "send-refused", message: "secret", ret: -2 });
    } },
  });
  await worker(f.state).drain();
  const restored = worker(f.reopen());
  assert.equal(restored.status().failure?.retryAtMs, 30_100);
  assert.doesNotMatch(JSON.stringify(restored.status()), /private|secret|clientId|owner/u);
  assert.equal(f.receive("1").duplicateCount, 1);
  now += 29_999;
  assert.equal((await worker(f.reopen()).drain()).deferred, 3);
  assert.equal(calls, 2);
  now++;
  await worker(f.reopen()).drain();
  assert.equal(worker(f.reopen()).status().failure?.retryAtMs, now + 60_000);
  f.receive("2");
  assert.equal(worker(f.reopen()).status().failure, undefined);
});

test("a priority reply reads only its own payload ahead of a large frozen notification backlog", async (t) => {
  const { state } = fixture(t);
  const payload = "x".repeat(8192);
  const reply = inboundReplyClientId(session.botId, "1");
  state.enqueueOutboxBatch([...Array.from({ length: 1024 }, (_, i) => ({
    clientId: "codex-ilink:desktop:t:id-" + i + ":final", contextToken: "private",
    targetUserId: "owner", createdAtMs: i, body: payload,
  })), { clientId: reply, contextToken: "query", targetUserId: "owner", createdAtMs: 1500, body: "st" }]);
  const get = state.getOutbox.bind(state);
  state.listPendingOutbox = () => assert.fail("no full body scans");
  state.getOutbox = (id) => {
    assert.equal(id, reply);
    return get(id);
  };
  const worker = new OutboxWorker({
    state, session, now: () => 2000, deferNotifications: () => true,
    ilink: { async sendText({ clientId }) {
      assert.equal(clientId, reply);
      return { accepted: true, clientId };
    } },
  });
  assert.deepEqual(await worker.drain(), { confirmed: 1, failed: 0, deferred: 1024 });
  assert.equal(state.listPendingOutboxHeaders().some((item) => "body" in item || "contextToken" in item), false);
});

test("terminal retries are per turn, bounded, visible, durable and deleted with the job", (t) => {
  const f = fixture(t);
  const job = { threadId: "private", turnId: "old", evidence: "unmatched" as const, capturedAtMs: 10, cwd: null };
  f.state.putTerminalNotificationJob(job);
  f.state.recovery.deferTerminal(job, "unavailable", 100);
  assert.equal(f.state.listTerminalNotificationJobs(100, true).length, 1);
  f.state.recovery.deferTerminal(job, "unavailable", 200);
  const state = f.reopen();
  state.putTerminalNotificationJob({ ...job, turnId: "recent" });
  assert.deepEqual(state.listTerminalNotificationJobs(201, true).map((j) => j.turnId), ["recent"]);
  const stages = state.recovery.pipelineStats();
  assert.deepEqual(stages.verification, { count: 2, oldestAtMs: 10 });
  assert.match(formatDeliveryStatus({ ...state.outboxStats(), stages }), /暂不可读.*2 轮/u);
  assert.equal(state.listTerminalNotificationJobs(30_200, true).length, 2);
  for (let i = 0; i < 20; i++) state.recovery.deferTerminal(job, "unconfirmed", 31_000);
  assert.equal(state.recovery.pipelineStats().terminalFailure?.retryAtMs, 931_000);
  state.deleteTerminalNotificationJob(job.threadId, job.turnId);
  assert.equal(state.recovery.pipelineStats().terminalFailure, undefined);
});

test("a queued task resumes once on an exact prior-segment interruption, never on age or public status", async (t) => {
  const { file, root, state, cleanup } = fixture(t);
  const leases = new SqliteTurnLeaseStore(file);
  const previousHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = root;
  const sessionFolder = join(root, "sessions", "2026", "01", "03");
  mkdirSync(sessionFolder, { recursive: true });
  const path = join(sessionFolder, "rollout-main.jsonl");
  const createdAtMs = new Date(2026, 0, 4, 12).getTime();
  const threadId = "main", turnId = "prior";
  state.observeDesktopTurn({ threadId, turnId, createdAtMs });
  let started = 0;
  let active = false;
  const bridge = new BridgeEngine({
    bridgeInstanceId: "test", session, leases, state, mainThreadId: threadId,
    now: () => createdAtMs + 86_400_000, newId: () => "op",
    ilink: { async sendText({ clientId }) { return { accepted: true, clientId }; } },
    codex: {
      async readThread() {
        return { thread: { id: threadId, turns: [{ id: turnId, status: active ? "inProgress" : "interrupted" }] } };
      },
      async resumeThread() { return { thread: { id: threadId } }; },
      async startTurn() { started++; return { turn: { id: "new" } }; },
    },
  });
  cleanup.push(() => {
    bridge.close();
    leases.close();
    if (previousHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousHome;
  });
  state.enqueueQueuedTurn({
    threadId, createdAtMs, dedupeKey: "unique", contextToken: "ctx",
    body: JSON.stringify({ version: 1, text: "queued", attachments: [] }),
  });
  assert.equal(state.recovery.pipelineStats().blockedThreads, 1);
  const record = (payload: object, ending = "\n") =>
    writeFileSync(path, JSON.stringify({ type: "event_msg", payload }) + ending);
  const abort = { type: "turn_aborted", reason: "interrupted", turn_id: turnId };
  record({ type: "task_complete", completed_at: 1, turn_id: turnId });
  await bridge.reconcilePendingWork();
  record({ ...abort, turn_id: "some-other-turn" });
  await bridge.reconcilePendingWork();
  record(abort, "");
  await bridge.reconcilePendingWork();
  record(abort);
  active = true;
  await bridge.reconcilePendingWork();
  assert.equal(started, 0);
  active = false;
  await bridge.reconcilePendingWork();
  assert.equal(started, 1);
  assert.equal(state.getDesktopTurnObservation(threadId), null);
  assert.equal(state.observeDesktopTurn({ threadId, turnId, createdAtMs }), false);
  assert.equal(state.markDesktopTurnObservationStopped({ threadId, turnId, stoppedAtMs: createdAtMs }), false);
  assert.equal(state.countQueuedTurns(), 0);
});

test("observation checks rotate over waiting threads and stale checks cannot unlock replacements", async (t) => {
  const { state } = fixture(t);
  for (let i = 0; i < 7; i++) {
    const threadId = "t-" + i;
    state.observeDesktopTurn({ threadId, turnId: "old", createdAtMs: 1 });
    if (i > 0) state.enqueueQueuedTurn({ threadId, dedupeKey: threadId, body: "x", createdAtMs: 1 });
  }
  const recovery = new DesktopRecovery();
  const seen = new Set<string>();
  const read = async (id: string) => {
    seen.add(id);
    return { id, turns: [{ id: "old", status: "inProgress" }] };
  };
  await recovery.reconcile(state, read, Date.now);
  assert.equal(seen.size, 4);
  await recovery.reconcile(state, read, Date.now);
  assert.equal(seen.size, 6);
  assert.ok(!seen.has("t-0"));
  const old = state.getDesktopTurnObservation("t-1")!;
  state.observeDesktopTurn({ threadId: "t-1", turnId: "new", createdAtMs: 2 });
  assert.equal(state.releaseInterruptedObservation(old, 3), false);
  assert.equal(state.getDesktopTurnObservation("t-1")?.turnId, "new");
});
