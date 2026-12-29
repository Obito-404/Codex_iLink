import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { BridgeEngine } from "../src/bridge/bridge.ts";
import { OutboxWorker } from "../src/bridge/outbox-worker.ts";
import { SqliteState } from "../src/bridge/sqlite-state.ts";
import { SqliteTurnLeaseStore } from "../src/coordination/turn-lease.ts";
import { ILinkClient } from "../src/ilink/ilink-client.ts";
import { quotedMessageId } from "../src/ilink/message-id.ts";
import type { WireRefMessage } from "../src/ilink/protocol.ts";

const session = { baseUrl: "https://example.invalid", botId: "bot", controllerUserId: "owner", botToken: "test" };
const a = "9223372036854775806", b = "9223372036854775807";
const ttl = 30 * 86400000;
function message(id: number, text: string, ref?: WireRefMessage) {
  return {
    message_id: id, from_user_id: "owner", context_token: "context-" + id,
    item_list: [{ type: 1, text_item: { text }, ...(ref ? { ref_msg: ref } : {}) }],
  };
}
function outgoing(clientId: string, createdAtMs = 10) {
  return { clientId, createdAtMs, targetUserId: "owner", contextToken: "context", body: "private body" };
}
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "ilink-quote-test-"));
  const path = join(root, "state.sqlite");
  let now = 100;
  const started: { threadId: string; text: string }[] = [];
  const replies: string[] = [];
  const open = () => {
    const state = new SqliteState(path);
    if (!state.getController()) state.bindController({ accountId: "bot", userId: "owner", boundAtMs: 1 });
    const leases = new SqliteTurnLeaseStore(path);
    const bridge = new BridgeEngine({
      state, leases, session, now: () => now, bridgeInstanceId: "example",
      mainThreadId: "main", newId: randomUUID, inboxDirectory: root,
      ilink: {
        async sendText(input) {
          replies.push(input.text);
          return { accepted: true, clientId: input.clientId };
        },
      },
      codex: {
        async readThread({ threadId }) {
          return { thread: { id: threadId, cwd: "D:\\Workspace-" + threadId, name: "Task " + threadId } };
        },
        async resumeThread(id) { return { thread: { id } }; },
        async startTurn({ threadId, text }) {
          started.push({ threadId, text });
          return { turn: { id: randomUUID() } };
        },
      },
    });
    return { state, bridge, close() { bridge.close(); leases.close(); state.close(); } };
  };
  let live = open();
  t.after(() => { live.close(); rmSync(root, { recursive: true, force: true }); });
  return {
    started, replies,
    get state() { return live.state; },
    get bridge() { return live.bridge; },
    reboot() { live.close(); live = open(); },
    time(n: number) { now = n; },
    send(clientId: string, serverId?: string) {
      live.state.enqueueOutbox(outgoing(clientId));
      live.state.confirmOutbox(clientId, 20, undefined, serverId);
    },
    async input(id: number, text: string, ref?: WireRefMessage) {
      return live.bridge.ingestBatch({ cursor: String(id), messages: [message(id, text, ref)] });
    },
  };
}

test("two real-format receipts route in reverse order across restart and protect follow-ups from new notifications", async (t) => {
  const f = fixture(t);
  const deliveries: string[] = [];
  f.state.enqueueOutboxBatch([
    outgoing("codex-ilink:desktop:A:turn-a:final"),
    outgoing("codex-ilink:automation:B:turn-b:final"),
  ]);
  const api = new ILinkClient({ fetch: async (_, options) => {
    const { msg } = JSON.parse(String(options?.body));
    const id = msg.client_id.includes(":B:") ? b : a;
    deliveries.push(id);
    return new Response('{"ret":0,"message_id":' + id + '}');
  } });
  const worker = new OutboxWorker({ ilink: api, state: f.state, session, now: () => 20 });
  assert.equal((await worker.drain()).confirmed, 2);
  assert.deepEqual(deliveries, [b, a]); // scheduled before ordinary
  assert.equal(f.state.getOutbox("codex-ilink:desktop:A:turn-a:final")?.body, null);
  f.state.setBinding({ threadId: "C", projectPath: null, updatedAtMs: 40, expiresAtMs: 5000 });
  for (const threadId of ["A", "B"]) f.state.putNotificationRoute({
    threadId, eventId: threadId, deliveredAtMs: 50, expiresAtMs: 5000,
  });
  const reply = message(1, "继续", { message_item: { msg_id: b, type: 0 } });
  await f.bridge.acceptBatch({ messages: [reply], cursor: "1" });
  f.reboot();
  await f.bridge.drainInbox();
  assert.equal(f.state.getBinding(101)?.threadId, "B");
  assert.equal((await f.input(1, "继续", { svr_id: b })).accepted, 0);
  await f.input(2, "继续", { svr_id: a });
  assert.deepEqual(f.started, [{ threadId: "B", text: "继续" }, { threadId: "A", text: "继续" }]);
  assert.equal(f.state.getBinding(101)?.projectPath, "D:\\Workspace-A");
  assert.equal(f.state.getBridgeSettings().selectedProjectPath, "D:\\Workspace-A");
  assert.equal(f.state.getBinding(101)?.viaQuote, true);
  f.state.putNotificationRoute({ threadId: "C", eventId: "later", deliveredAtMs: 120, expiresAtMs: 5000 });
  f.time(130);
  await f.input(3, "还有一点");
  assert.ok(f.state.peekQueuedTurn("A"));
  assert.equal(f.state.peekQueuedTurn("C"), null);
  f.state.setBindingForNavigation({ threadId: "C", projectPath: null, expiresAtMs: 5000, updatedAtMs: 140 });
  assert.equal(f.state.getBinding(141)?.viaQuote, undefined);
  assert.equal(f.state.resolveQuotedThread(session, b, 141), "B");
});

test("quoted st previews the target, controls are not run and a missing quote cannot fall through to the wrong session", async (t) => {
  const f = fixture(t);
  f.send("codex-ilink:desktop:A:t:final", a);
  const current = { threadId: "B", projectPath: null, updatedAtMs: 2, expiresAtMs: 500 };
  f.state.setBinding(current);
  await f.input(1, "st", { message_item: { msg_id: a } });
  assert.match(f.replies.at(-1)!, /Workspace-A.*Task A.*\n.*未切换/u);
  for (const cmd of ["clear", "stop", "new", "ya", "p1", "y"]) {
    await f.input(f.replies.length + 1, cmd, { svr_id: a });
    assert.match(f.replies.at(-1)!, /命令没有执行/u);
  }
  for (const ref of [{ svr_id: b }, { title: "Task A" }, { svr_id: a, message_item: { msg_id: b } }]) {
    await f.input(f.replies.length + 1, "继续", ref);
    assert.match(f.replies.at(-1)!, /未提交/u);
  }
  assert.deepEqual(f.state.getBinding(100), current);
  assert.equal(f.state.countQueuedTurns(), 0);
  assert.deepEqual(f.started, []);
  await f.input(20, "没有引用");
  assert.deepEqual(f.started, [{ threadId: "B", text: "没有引用" }]);
});

test("each part of a completed WeChat task is independently quotable, without opening a passive reply window", async (t) => {
  const f = fixture(t);
  f.state.createDispatchIntent({ operationId: "op", createdAtMs: 1, dedupeKey: "old", threadId: "A", body: "old" });
  f.state.markDispatchAccepted("op", "turn-a", 2);
  const first = "codex-ilink:turn-a:final:part:1", last = "codex-ilink:turn-a:final:part:2";
  f.state.completeDispatchWithOutbox({
    operationId: "op", turnId: "turn-a", completedAtMs: 10, outbox: [outgoing(first), outgoing(last)],
  });
  f.state.confirmOutbox(first, 20, undefined, a);
  f.state.confirmOutbox(last, 20, undefined, b);
  assert.equal(f.state.resolveQuotedThread(session, a, 30), "A");
  assert.equal(f.state.resolveQuotedThread(session, b, 30), "A");
  assert.equal(f.state.listLiveNotificationRoutes(30).length, 0);
  await f.input(1, "看第一部分", { svr_id: a });
  assert.equal(f.started[0]?.threadId, "A");
});

test("receipt lookup rejects mismatched controllers, collisions, expired data and non-task receipts", (t) => {
  const f = fixture(t);
  f.send("codex-ilink:desktop:A:x:final:part:1", a);
  f.send("codex-ilink:desktop:A:x:final:part:2", b);
  assert.equal(f.state.resolveQuotedThread(session, b, ttl + 19), "A");
  assert.equal(f.state.resolveQuotedThread(session, b, ttl + 20), null);
  assert.equal(f.state.resolveQuotedThread({ ...session, botId: "other" }, a, 30), null);
  assert.equal(f.state.resolveQuotedThread({ ...session, controllerUserId: "other" }, a, 30), null);
  f.send("codex-ilink:desktop:B:y:final", a);
  assert.equal(f.state.resolveQuotedThread(session, a, 30), null);
  f.send("codex-ilink:desktop:C:z:notice", "4");
  f.send("codex-ilink:inbound:bot:3:reply", "5");
  f.send("codex-ilink:desktop:D:q:final");
  for (const id of ["4", "5", "0"]) assert.equal(f.state.resolveQuotedThread(session, id, 30), null);
  f.state.pruneExpiredTransportState(ttl + 21);
  assert.equal(f.state.resolveQuotedThread(session, b, 30), null);
});

test("quote parsing ignores message text, rejects ambiguous items and cannot round IDs", () => {
  assert.equal(quotedMessageId([{ text_item: { text: a } }]), undefined);
  assert.equal(quotedMessageId([{ ref_msg: { svr_id: a } }, { ref_msg: { svr_id: b } }]), null);
  assert.equal(quotedMessageId([{ ref_msg: { svr_id: Number(a) } }]), null);
  assert.equal(quotedMessageId([{ ref_msg: { svr_id: a, message_item: { msg_id: a } } }]), a);
});
