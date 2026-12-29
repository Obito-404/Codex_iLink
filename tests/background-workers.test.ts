import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { SqliteState } from "../src/bridge/sqlite-state.ts";
import { SqliteTurnLeaseStore } from "../src/coordination/turn-lease.ts";
import { BridgeDaemon, type BridgeDaemonOptions } from "../src/daemon/bridge-daemon.ts";
import { BackgroundWorker } from "../src/daemon/background-worker.ts";
import { ILinkError } from "../src/ilink/protocol.ts";

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => { open = resolve; });
  return { open, wait };
}

async function until(check: () => boolean, timeout = 2_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!check()) {
    assert.ok(Date.now() < deadline, "timed out waiting for background work");
    await delay(10);
  }
}

function fixture(t: TestContext, messages: string[]) {
  const directory = mkdtempSync(join(tmpdir(), "ilink-background-"));
  const path = join(directory, "state.sqlite");
  const state = new SqliteState(path);
  const leases = new SqliteTurnLeaseStore(path);
  state.setMainThreadId("main");
  state.bindController({ accountId: "bot", boundAtMs: 1, userId: "controller" });
  const abort = new AbortController();
  let offset = 0;
  const errors: unknown[] = [];
  const sent: string[] = [];
  const options: BridgeDaemonOptions = {
    bridgeInstanceId: randomUUID(),
    background: { signal: abort.signal, onError: (_, error) => errors.push(error) },
    codex: {
      close() {},
      onEvent() { return () => undefined; },
      async readThread() { return { thread: { turns: [] } }; },
      async resumeThread(id) { return { thread: { id } }; },
      async setThreadName() { return {}; },
      async startThread() { assert.fail("unexpected thread"); },
      async startTurn() { assert.fail("unexpected turn"); },
    },
    hookReceiver: { async close() {}, async drainSpool() { return 0; }, async start() {} },
    ilink: {
      async getUpdates({ cursor }) {
        assert.equal(cursor, offset ? String(offset) : "");
        const text = messages[offset++];
        assert.ok(text);
        return {
          cursor: String(offset), kind: "updates",
          messages: [{
            message_id: offset, context_token: String(offset), from_user_id: "controller",
            item_list: [{ type: 1, text_item: { text } }],
          }],
        };
      },
      async sendText({ clientId, contextToken }) {
        sent.push(contextToken);
        return { accepted: true, clientId };
      },
    },
    inboxDirectory: join(directory, "Inbox"), leases, state,
    session: { baseUrl: "https://ilink.example", botId: "bot", botToken: "token", controllerUserId: "controller" },
    newId: randomUUID, now: Date.now,
  };
  const daemon = new BridgeDaemon(options);
  t.after(async () => {
    abort.abort();
    await daemon.stop();
    leases.close();
    state.close();
    rmSync(directory, { recursive: true, force: true });
    assert.deepEqual(errors, []);
  });
  return { abort, daemon, options, sent, state };
}

test("a slow media batch exposes st before downloads finish, holding the cursor and deduplicating replay", async (t) => {
  const { daemon, options, sent, state } = fixture(t, []);
  const blocked = gate();
  let downloads = 0;
  const image = (id: number) => ({
    context_token: "media-" + id, from_user_id: "controller", message_id: id,
    item_list: [{ type: 2, image_item: { media: {
      full_url: "https://novac2c.cdn.weixin.qq.com/c2c/private-image",
    } } }],
  });
  const st = {
    context_token: "query", from_user_id: "controller", message_id: 4,
    item_list: [{ type: 1, text_item: { text: "st" } }],
  };
  options.ilink.getUpdates = async () => ({
    cursor: "after", kind: "updates", messages: [image(1), image(2), image(3), st, st],
  });
  options.media = {
    async cleanup() {},
    async prune() { return 0; },
    async resolve() {
      downloads++;
      await blocked.wait;
      throw new Error("fake download error");
    },
  };
  await daemon.start();
  const abort = new AbortController();
  const accepting = daemon.pollOnce(abort.signal);
  try {
    await until(() => sent.length > 0);
    assert.deepEqual(sent, ["query"]);
    assert.equal(downloads, 2);
    assert.equal(state.getILinkState("bot")?.cursor, "");
    assert.equal(state.listInboundMessages().length, 1);
    assert.doesNotMatch(JSON.stringify(state.listInboundMessages()), /private-image/u);
  } finally {
    abort.abort(new Error("stop during download"));
    blocked.open();
    await assert.rejects(accepting, /stop during download/u);
  }
  assert.equal((await daemon.pollOnce()).accepted, 3);
  await until(() => sent.length === 4);
  assert.deepEqual(sent, ["query", "media-1", "media-2", "media-3"]);
  assert.equal(state.getILinkState("bot")?.cursor, "after");
  assert.equal((await daemon.pollOnce()).accepted, 0);
  assert.equal(downloads, 5);
});

test("a new st wins over a refused snapshot even if the previous send finishes during dispatch", async (t) => {
  const { daemon, options, state } = fixture(t, ["st"]);
  const releaseSend = gate();
  const releaseInbox = gate();
  const sent: string[] = [];
  let firstAttempt = true;
  let pauseDispatch = false;
  let processing = false;
  for (let i = 0; i < 3; i++) {
    state.enqueueOutbox({
      body: "missed-" + i, clientId: "codex-ilink:desktop:t:task-" + i + ":final",
      contextToken: "old", createdAtMs: Date.now(), targetUserId: "controller",
    });
  }
  options.hookReceiver.drainSpool = async () => {
    if (pauseDispatch) {
      processing = true;
      await releaseInbox.wait;
    }
    return 0;
  };
  options.ilink.sendText = async ({ clientId }) => {
    if (firstAttempt) {
      firstAttempt = false;
      await releaseSend.wait;
      throw new ILinkError({ kind: "send-refused", ret: -2, message: "no" });
    }
    sent.push(clientId);
    return { accepted: true, clientId };
  };
  try {
    await daemon.start();
    await until(() => !firstAttempt);
    pauseDispatch = true;
    await daemon.pollOnce();
    await until(() => processing);
    releaseSend.open();
    await delay(50);
    assert.deepEqual(sent, []);
  } finally {
    releaseInbox.open();
    releaseSend.open();
  }
  await until(() => sent.length === 4);
  assert.equal(sent[0], "codex-ilink:inbound:bot:1:reply");
  assert.equal(daemon.deliveryStatus()?.pending, 0);
});

test("intake and command processing continue during a slow WeChat send", { timeout: 6_000 }, async (t) => {
  const { daemon, options, sent, state } = fixture(t, ["help", "help", "help"]);
  const send = gate();
  let active = 0;
  let peak = 0;
  options.ilink.sendText = async ({ clientId, contextToken }) => {
    active++;
    peak = Math.max(peak, active);
    await send.wait;
    active--;
    sent.push(contextToken);
    return { accepted: true, clientId };
  };
  try {
    await daemon.start();
    await daemon.pollOnce();
    await until(() => active === 1);
    await daemon.pollOnce();
    await daemon.pollOnce();
    await until(() => state.listPendingOutbox().length === 3);
    assert.equal(state.getILinkState("bot")?.cursor, "3");
    assert.equal(peak, 1);
  } finally {
    send.open();
  }
  await until(() => sent.length === 3);
  assert.deepEqual(sent, ["1", "2", "3"]);
  assert.equal(state.listPendingOutbox().length, 0);
});

test("a slow turn/start does not stall intake or allow a second inbox consumer", { timeout: 6_000 }, async (t) => {
  const { daemon, options, sent, state } = fixture(t, ["first task", "help", "second task"]);
  const start = gate();
  const started: string[] = [];
  options.codex.startTurn = async ({ text }) => {
    started.push(text);
    await start.wait;
    return { turn: { id: "turn" } };
  };
  try {
    await daemon.start();
    await daemon.pollOnce();
    await until(() => started.length === 1);
    await daemon.pollOnce();
    await daemon.pollOnce();
    assert.equal(state.getILinkState("bot")?.cursor, "3");
    assert.equal(state.listInboundMessages().filter((row) => row.body !== null).length, 2);
    assert.deepEqual(sent, []);
  } finally {
    start.open();
  }
  await until(() => sent.length === 2);
  assert.deepEqual(sent, ["2", "3"]);
  assert.equal(state.countQueuedTurns(), 1);
  assert.deepEqual(started, ["first task"]);
});

test("deferred replies retry without a new message or a completed poll", { timeout: 12_000 }, async (t) => {
  const { daemon, options, state } = fixture(t, ["help"]);
  let now = 3_000;
  options.now = () => now;
  const ids: string[] = [];
  options.ilink.sendText = async ({ clientId }) => {
    ids.push(clientId);
    if (ids.length <= 3) throw new Error("temporary offline");
    return { accepted: true, clientId };
  };
  await daemon.start();
  await daemon.pollOnce();
  await until(() => ids.length === 3);
  assert.equal(state.listPendingOutbox().length, 1);
  now += 30_001;
  await until(() => ids.length === 4, 8_000);
  assert.equal(new Set(ids).size, 1);
  assert.equal(state.listPendingOutbox().length, 0);
});

test("shutdown aborts delivery and leaves a durable pending reply", async (t) => {
  const { daemon, options, state } = fixture(t, ["help"]);
  let sending = false;
  let cancelled = false;
  options.ilink.sendText = async ({ signal }) => {
    assert.ok(signal);
    sending = true;
    await delay(30_000, undefined, { signal }).catch(() => { cancelled = true; });
    throw new Error("aborted");
  };
  await daemon.start();
  await daemon.pollOnce();
  await until(() => sending);
  await daemon.stop();
  assert.equal(cancelled, true);
  assert.equal(state.listPendingOutbox().length, 1);
});

test("a completion arriving during shutdown is flushed before notifyStop", async (t) => {
  const { abort, daemon, options, sent, state } = fixture(t, ["first task"]);
  let listener!: Parameters<typeof options.codex.onEvent>[0];
  const read = gate();
  let reading = false;
  options.codex.onEvent = (handler) => {
    listener = handler;
    return () => undefined;
  };
  options.codex.startTurn = async () => ({ turn: { id: "ending" } });
  options.codex.readThread = async () => {
    reading = true;
    await read.wait;
    return { thread: { status: "idle", turns: [{
      id: "ending", status: "completed",
      items: [{ type: "agentMessage", phase: "final_answer", text: "done" }],
    }] } };
  };
  options.ilink.notifyStop = async () => { sent.push("stop"); };
  try {
    await daemon.start();
    await daemon.pollOnce();
    await until(() => state.getDispatchIntentByTurnId("ending")?.status === "accepted");
    listener({ method: "turn/completed", params: { threadId: "main", turn: { id: "ending" } } });
    await until(() => reading);
    abort.abort();
    const stopping = daemon.stop();
    await delay(10);
    assert.deepEqual(sent, []);
    read.open();
    await stopping;
    assert.deepEqual(sent, ["1", "stop"]);
    assert.equal(state.listPendingOutbox().length, 0);
  } finally {
    read.open();
  }
});

test("worker coalesces wakeups, recovers after a failure and stops on abort", async () => {
  const abort = new AbortController();
  const gate1 = gate();
  let attempts = 0;
  let errors = 0;
  const worker = new BackgroundWorker(abort.signal, 60_000, async () => {
    if (++attempts === 1) {
      await gate1.wait;
      throw new Error("transient");
    }
  }, () => { errors++; });
  worker.wake();
  await until(() => attempts === 1);
  for (let i = 0; i < 10; i++) worker.wake();
  assert.equal(attempts, 1);
  gate1.open();
  await until(() => attempts === 2);
  abort.abort();
  worker.wake();
  await worker.settled();
  assert.equal(attempts, 2);
  assert.equal(errors, 1);
});
