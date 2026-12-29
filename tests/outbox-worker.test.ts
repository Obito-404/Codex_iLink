import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { OutboxWorker } from "../src/bridge/outbox-worker.ts";
import { SqliteState } from "../src/bridge/sqlite-state.ts";
import { ILinkError, type ILinkSession } from "../src/ilink/protocol.ts";
import { formatDeliveryStatus } from "../src/cli/ilink.ts";
import {
  parseOutboundPayload,
  serializeOutboundPayload,
  stageOutboundMedia,
} from "../src/media/outbound-media.ts";

const session: ILinkSession = {
  baseUrl: "https://ilink.example",
  botId: "bot-a",
  botToken: "token",
  controllerUserId: "controller-a",
};

function enqueue(state: SqliteState, clientId: string, createdAtMs = 1): void {
  state.enqueueOutbox({
    body: "private text", clientId, contextToken: "private context",
    createdAtMs, targetUserId: session.controllerUserId,
  });
}

function receive(state: SqliteState, now: number, id = "1"): void {
  const accountId = session.botId;
  const controllerUserId = session.controllerUserId;
  state.bindController({ accountId, userId: controllerUserId, boundAtMs: 0 });
  state.acceptInboundBatch({
    accountId, controllerUserId, nextCursor: id, updatedAtMs: now,
    messages: [{ body: "st", contextToken: "new-" + id, messageId: id, receivedAtMs: now }],
  });
  state.clearInboundBody(accountId, controllerUserId, id);
}

test("explicit send refusals back off the channel, report safe facts and recover on a real input", async () => {
  await withState(async (state) => {
    let now = 1_000;
    receive(state, now);
    for (let i = 0; i < 10; i++) {
      enqueue(state, "confirmed-" + i);
      state.confirmOutbox("confirmed-" + i, now++);
    }
    for (let i = 0; i < 12; i++) enqueue(state, "pending-" + i, now);
    let blocked = true;
    const sent: string[] = [];
    const worker = new OutboxWorker({
      state, session, now: () => now,
      async sleep() { assert.fail("no immediate retry on an explicit refusal"); },
      ilink: { async sendText({ clientId }) {
        sent.push(clientId);
        if (blocked) throw new ILinkError({
          kind: "send-refused", message: "private server message", ret: -2, clientId,
        });
        return { accepted: true, clientId };
      } },
    });
    assert.deepEqual(await worker.drain(), { confirmed: 0, deferred: 10, failed: 2 });
    const report = worker.status();
    assert.equal(report.confirmedSinceInbound, 10);
    assert.equal(report.lastInboundAtMs, 1_000);
    assert.equal(report.pending, 12);
    assert.equal(report.oldestPendingAtMs, now);
    assert.equal(report.failure?.retryAtMs, now + 30_000);
    assert.match(formatDeliveryStatus(report), /ret=-2.*微信接口拒收/u);
    assert.doesNotMatch(JSON.stringify(report), /private|pending-|controller-a/u);
    now += 29_999;
    assert.equal((await worker.drain()).deferred, 12);
    assert.equal(sent.length, 2);
    now++;
    assert.equal((await worker.drain()).failed, 2);
    assert.equal(worker.status().failure?.retryAtMs, now + 60_000);
    assert.equal(sent.length, 4);
    receive(state, now, "2");
    worker.resetDeferred();
    blocked = false;
    assert.equal((await worker.drain()).confirmed, 12);
    assert.equal(worker.status().failure, undefined);
    assert.equal(worker.status().pending, 0);
  });
});

test("one refused payload does not block independent work, and a later success cannot hide the failure", async () => {
  await withState(async (state) => {
    enqueue(state, "bad");
    enqueue(state, "good");
    const health: boolean[] = [];
    const worker = new OutboxWorker({
      state, session, now: () => 10, onDeliveryHealth: (ok) => health.push(ok),
      ilink: { async sendText({ clientId }) {
        if (clientId === "bad") throw new ILinkError({ kind: "send-refused", ret: -2, message: "no" });
        return { accepted: true, clientId };
      } },
    });
    assert.deepEqual(await worker.drain(), { confirmed: 1, deferred: 0, failed: 1 });
    assert.equal(health.at(-1), false);
    assert.equal(worker.status().failure?.ret, -2);
  });
});

test("on restart a reply precedes scheduled and ordinary notices, only whole stale Desktop groups collapse", async () => {
  await withState(async (state) => {
    const now = 2_000_000;
    const partial = "codex-ilink:desktop:t:partial:final:part:";
    const automation = "codex-ilink:automation:t:a:final";
    const fresh = "codex-ilink:desktop:t:fresh:final";
    const reply = "codex-ilink:inbound:bot-a:1:reply";
    const final = "codex-ilink:wechat:final";
    enqueue(state, partial + 1);
    enqueue(state, partial + 2);
    state.confirmOutbox(partial + 1, 2);
    for (let i = 0; i < 18; i++) {
      const id = "codex-ilink:desktop:t:missed-" + i + ":final";
      if (i < 12) {
        enqueue(state, id + ":part:1");
        enqueue(state, id + ":part:2");
      } else enqueue(state, id);
    }
    enqueue(state, automation);
    enqueue(state, fresh, now - 1000);
    receive(state, now);
    enqueue(state, reply, now + 1);
    enqueue(state, final, now + 2);
    const sent: string[] = [];
    const worker = new OutboxWorker({
      state, session, now: () => now + 3,
      ilink: { async sendText({ clientId, text, contextToken }) {
        sent.push(clientId);
        if (clientId.includes("desktop-summary")) {
          assert.match(text, /18 条/u);
          assert.doesNotMatch(text, /private/u);
          assert.equal(contextToken, "new-1");
        }
        return { accepted: true, clientId };
      } },
    });
    assert.equal((await worker.drain()).confirmed, 6);
    assert.deepEqual(sent.slice(0, 5), [reply, final, automation, partial + 2, fresh]);
    assert.match(sent[5]!, /^codex-ilink:desktop-summary:18:/u);
    assert.equal(state.outboxStats().pending, 0);
    assert.equal(state.listLiveNotificationRoutes(now + 5).length, 0);
  });
});

test("lifting the inbox barrier during a reply cannot flush the raw Desktop backlog", async () => {
  await withState(async (state) => {
    const now = 2_000_000;
    const reply = "codex-ilink:inbound:bot-a:1:reply";
    enqueue(state, "codex-ilink:desktop:t:a:final");
    enqueue(state, "codex-ilink:desktop:t:b:final");
    receive(state, now);
    enqueue(state, reply, now);
    let held = true;
    const sent: string[] = [];
    const worker = new OutboxWorker({
      state, session, now: () => now, deferNotifications: () => held,
      ilink: { async sendText({ clientId }) {
        sent.push(clientId);
        held = false;
        return { accepted: true, clientId };
      } },
    });
    assert.equal((await worker.drain()).deferred, 2);
    assert.deepEqual(sent, [reply]);
    assert.equal((await worker.drain()).confirmed, 1);
    assert.match(sent[1]!, /^codex-ilink:desktop-summary:2:/u);
  });
});

test("the clock alone cannot collapse notices and stale compaction rolls back atomically", async () => {
  await withState(async (state) => {
    receive(state, 1);
    const a = "codex-ilink:desktop:t:a:final";
    const b = "codex-ilink:desktop:t:b:final";
    enqueue(state, a, 2);
    enqueue(state, b, 3);
    assert.throws(() => state.replacePendingWithSummary([a, "missing"], {
      body: "summary", clientId: "summary", contextToken: "ctx",
      createdAtMs: 4, targetUserId: session.controllerUserId,
    }), /E_OUTBOX_SUMMARY_STALE/u);
    assert.equal(state.getOutbox(a)?.status, "pending");
    assert.equal(state.getOutbox("summary"), null);
    const sent: string[] = [];
    const worker = new OutboxWorker({
      state, session, now: () => 90_000_000,
      ilink: { async sendText({ clientId }) {
        sent.push(clientId);
        return { accepted: true, clientId };
      } },
    });
    await worker.drain();
    assert.deepEqual(sent, [a, b]);
  });
});

test("an outbox item without context is deferred without a failed attempt", async () => {
  await withState(async (state) => {
    state.enqueueOutbox({
      body: "离线时产生的通知",
      clientId: "no-context-client",
      contextToken: "",
      createdAtMs: 1,
      targetUserId: "controller-a",
    });
    let calls = 0;
    const worker = new OutboxWorker({
      ilink: {
        async sendText() {
          calls += 1;
          throw new Error("must wait for controller context");
        },
      },
      now: () => 2,
      session,
      state,
    });

    assert.deepEqual(await worker.drain(), {
      confirmed: 0,
      deferred: 1,
      failed: 0,
    });
    assert.equal(calls, 0);
    assert.equal(worker.resetDeferred(), 0);
    assert.equal(state.getOutbox("no-context-client")?.status, "pending");
  });
});

test("an empty-context item uses the latest controller context without changing its identity", async () => {
  await withState(async (state) => {
    state.bindController({ accountId: "bot-a", boundAtMs: 1, userId: "controller-a" });
    state.acceptInboundBatch({
      accountId: "bot-a",
      controllerUserId: "controller-a",
      messages: [
        {
          body: "/help",
          contextToken: "ctx-latest",
          messageId: "context-seed",
          receivedAtMs: 2,
        },
      ],
      nextCursor: "cursor-latest",
      updatedAtMs: 2,
    });
    state.enqueueOutbox({
      body: "等待上下文的通知",
      clientId: "borrow-context-client",
      contextToken: "",
      createdAtMs: 1,
      targetUserId: "controller-a",
    });
    const sent: Array<{ clientId: string; contextToken: string; text: string }> = [];
    const worker = new OutboxWorker({
      ilink: {
        async sendText(input) {
          sent.push(input);
          return { accepted: true, clientId: input.clientId };
        },
      },
      now: () => 3,
      session,
      state,
    });

    assert.deepEqual(await worker.drain(), {
      confirmed: 1,
      deferred: 0,
      failed: 0,
    });
    assert.deepEqual(sent, [
      {
        clientId: "borrow-context-client",
        contextToken: "ctx-latest",
        session,
        text: "等待上下文的通知",
      },
    ]);
    assert.equal(state.getOutbox("borrow-context-client")?.contextToken, "");
  });
});

test("pending outbox is replayed once with its original client and context ids", async () => {
  await withState(async (state) => {
    state.enqueueOutbox({
      body: "完成结果",
      clientId: "stable-client",
      contextToken: "original-context",
      createdAtMs: 1,
      targetUserId: "controller-a",
    });
    const calls: Array<Record<string, unknown>> = [];
    const confirmations: Array<{ clientId: string; confirmedAtMs: number }> = [];
    const worker = new OutboxWorker({
      ilink: {
        async sendText(input) {
          calls.push(input);
          return { accepted: true, clientId: input.clientId };
        },
      },
      now: () => 2,
      onConfirmed(item, confirmedAtMs) {
        confirmations.push({ clientId: item.clientId, confirmedAtMs });
      },
      session,
      state,
    });

    assert.deepEqual(await worker.drain(), {
      confirmed: 1,
      deferred: 0,
      failed: 0,
    });
    assert.equal(calls[0]?.clientId, "stable-client");
    assert.equal(calls[0]?.contextToken, "original-context");
    assert.equal(state.getOutbox("stable-client")?.status, "confirmed");
    assert.deepEqual(confirmations, [
      { clientId: "stable-client", confirmedAtMs: 2 },
    ]);
    assert.deepEqual(await worker.drain(), {
      confirmed: 0,
      deferred: 0,
      failed: 0,
    });
  });
});

test("a deferred send wakes on its own deadline without another inbound message", async () => {
  await withState(async (state) => {
    let now = 1_000;
    let calls = 0;
    state.enqueueOutbox({
      body: "hello", clientId: "stable", contextToken: "ctx", createdAtMs: now,
      targetUserId: session.controllerUserId,
    });
    const worker = new OutboxWorker({
      state, session, now: () => now, maxAttempts: 1,
      ilink: { async sendText({ clientId }) {
        assert.equal(clientId, "stable");
        if (++calls < 3) throw new Error("offline");
        return { clientId, accepted: true as const };
      } },
    });
    assert.equal((await worker.drain()).failed, 1);
    now += 29_999;
    assert.equal((await worker.drain()).deferred, 1);
    now += 1;
    assert.equal((await worker.drain()).failed, 1);
    now += 30_000;
    assert.equal((await worker.drain()).deferred, 1);
    now += 30_000;
    assert.equal((await worker.drain()).confirmed, 1);
    assert.equal(calls, 3);
  });
});

test("delivery uncertainty retries the same client id and then defers until eligible", async () => {
  await withState(async (state) => {
    state.enqueueOutbox({
      body: "通知",
      clientId: "retry-client",
      contextToken: "ctx",
      createdAtMs: 1,
      targetUserId: "controller-a",
    });
    const clientIds: string[] = [];
    const delays: number[] = [];
    const worker = new OutboxWorker({
      ilink: {
        async sendText(input) {
          clientIds.push(input.clientId);
          throw new Error("delivery unknown");
        },
      },
      maxAttempts: 3,
      now: () => 2,
      session,
      async sleep(milliseconds) {
        delays.push(milliseconds);
      },
      state,
    });

    assert.deepEqual(await worker.drain(), {
      confirmed: 0,
      deferred: 0,
      failed: 1,
    });
    assert.deepEqual(clientIds, ["retry-client", "retry-client", "retry-client"]);
    assert.deepEqual(delays, [250, 500]);
    assert.equal(state.getOutbox("retry-client")?.status, "pending");
    assert.deepEqual(await worker.drain(), {
      confirmed: 0,
      deferred: 1,
      failed: 0,
    });
  });
});

test("expired authentication stops an outbox retry cycle immediately", async () => {
  await withState(async (state) => {
    state.enqueueOutbox({
      body: "通知",
      clientId: "auth-expired-client",
      contextToken: "ctx",
      createdAtMs: 1,
      targetUserId: "controller-a",
    });
    let calls = 0;
    let sleeps = 0;
    let authenticated = false;
    const worker = new OutboxWorker({
      ilink: {
        async sendText(input) {
          calls += 1;
          if (!authenticated) {
            throw new ILinkError({
              kind: "auth-expired",
              message: "sendText paused after expired authentication",
            });
          }
          return { accepted: true, clientId: input.clientId };
        },
      },
      now: () => 2,
      session,
      async sleep() {
        sleeps += 1;
      },
      state,
    });

    await assert.rejects(
      worker.drain(),
      (error: unknown) =>
        error instanceof ILinkError && error.kind === "auth-expired",
    );
    assert.equal(calls, 1);
    assert.equal(sleeps, 0);
    assert.equal(state.getOutbox("auth-expired-client")?.status, "pending");

    authenticated = true;
    assert.deepEqual(await worker.drain(), {
      confirmed: 1,
      deferred: 0,
      failed: 0,
    });
    assert.equal(calls, 2);
  });
});

test("a real inbound can allow one deferred delivery retry", async () => {
  await withState(async (state) => {
    state.enqueueOutbox({
      body: "original undelivered reply",
      clientId: "deferred-client",
      contextToken: "ctx-original",
      createdAtMs: 1,
      targetUserId: "controller-a",
    });
    let available = false;
    let calls = 0;
    const worker = new OutboxWorker({
      ilink: {
        async sendText(input) {
          calls += 1;
          if (!available) throw new Error("temporarily unavailable");
          return { accepted: true, clientId: input.clientId };
        },
      },
      maxAttempts: 1,
      now: () => 2,
      session,
      state,
    });

    assert.deepEqual(await worker.drain(), {
      confirmed: 0,
      deferred: 0,
      failed: 1,
    });
    assert.deepEqual(await worker.drain(), {
      confirmed: 0,
      deferred: 1,
      failed: 0,
    });
    assert.equal(calls, 1);

    available = true;
    assert.equal(worker.resetDeferred(), 1);
    assert.deepEqual(await worker.drain(), {
      confirmed: 1,
      deferred: 0,
      failed: 0,
    });
    assert.equal(calls, 2);
  });
});

test("concurrent drains share one in-flight delivery", async () => {
  await withState(async (state) => {
    state.enqueueOutbox({
      body: "single flight",
      clientId: "single-client",
      contextToken: "ctx",
      createdAtMs: 1,
      targetUserId: "controller-a",
    });
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const worker = new OutboxWorker({
      ilink: {
        async sendText(input) {
          calls += 1;
          await gate;
          return { accepted: true, clientId: input.clientId };
        },
      },
      now: () => 2,
      session,
      state,
    });

    const first = worker.drain();
    const second = worker.drain();
    release();
    assert.deepEqual(await first, await second);
    assert.equal(calls, 1);
  });
});

test("media is uploaded once, persisted before send, and blocks a false text claim", async () => {
  await withState(async (state, directory) => {
    const outboundDirectory = join(directory, "Outbound");
    const workspaceRoot = join(directory, "workspace");
    const sourcePath = join(workspaceRoot, "image.png");
    mkdirSync(workspaceRoot);
    writeFileSync(sourcePath, "staged image");
    const snapshot = stageOutboundMedia({
      exportRoot: outboundDirectory,
      label: "凭证.png",
      path: sourcePath,
      workspaceRoot,
    });
    const snapshotPath = snapshot.path;
    state.enqueueOutbox({
      body: serializeOutboundPayload(snapshot),
      clientId: "codex-ilink:turn-media:final:part:1",
      contextToken: "ctx",
      createdAtMs: 1,
      targetUserId: "controller-a",
    });
    state.enqueueOutbox({
      body: "已发给你。",
      clientId: "codex-ilink:turn-media:final:part:2",
      contextToken: "ctx",
      createdAtMs: 1,
      targetUserId: "controller-a",
    });
    let available = false;
    let prepareCalls = 0;
    let mediaCalls = 0;
    let textCalls = 0;
    const worker = new OutboxWorker({
      ilink: {
        async prepareMedia(input) {
          prepareCalls += 1;
          writeFileSync(snapshotPath, "changed after verified read");
          assert.equal(
            Buffer.from(input.plaintext ?? []).toString("utf8"),
            "staged image",
          );
          return {
            aesKeyBase64: "YWVzLWtleQ==",
            ciphertextSize: 32,
            encryptedQueryParam: "download-param",
            kind: input.media.kind,
            name: input.media.name,
            plaintextSize: 20,
            type: "prepared-media",
            v: 1,
          };
        },
        async sendMedia(input) {
          mediaCalls += 1;
          if (!available) throw new Error("network unavailable");
          return { accepted: true, clientId: input.clientId };
        },
        async sendText(input) {
          textCalls += 1;
          return { accepted: true, clientId: input.clientId };
        },
      },
      maxAttempts: 1,
      now: () => 2,
      outboundDirectory,
      session,
      state,
    });

    assert.deepEqual(await worker.drain(), {
      confirmed: 0,
      deferred: 1,
      failed: 1,
    });
    assert.equal(prepareCalls, 1);
    assert.equal(mediaCalls, 1);
    assert.equal(textCalls, 0);
    const persisted = state.getOutbox("codex-ilink:turn-media:final:part:1");
    assert.ok(persisted?.body);
    assert.equal(parseOutboundPayload(persisted.body).type, "prepared-media");
    assert.equal(existsSync(snapshotPath), false);

    available = true;
    assert.equal(worker.resetDeferred(), 1);
    assert.deepEqual(await worker.drain(), {
      confirmed: 2,
      deferred: 0,
      failed: 0,
    });
    assert.equal(prepareCalls, 1, "a retry must reuse the durable CDN payload");
    assert.equal(mediaCalls, 2);
    assert.equal(textCalls, 1);
  });
});

test("legacy local-media is replaced by a warning without reading the path", async () => {
  await withState(async (state) => {
    state.enqueueOutbox({
      body: serializeOutboundPayload({
        kind: "file",
        name: "旧附件.txt",
        path: "C:\\Users\\controller\\secret.txt",
        type: "local-media",
        v: 1,
      }),
      clientId: "legacy-local-media",
      contextToken: "ctx",
      createdAtMs: 1,
      targetUserId: "controller-a",
    });
    const sent: string[] = [];
    const worker = new OutboxWorker({
      ilink: {
        async prepareMedia() {
          assert.fail("legacy paths must never be read or uploaded");
        },
        async sendMedia() {
          assert.fail("legacy paths must never be sent");
        },
        async sendText(input) {
          sent.push(input.text);
          return { accepted: true, clientId: input.clientId };
        },
      },
      now: () => 2,
      session,
      state,
    });

    assert.deepEqual(await worker.drain(), {
      confirmed: 1,
      deferred: 0,
      failed: 0,
    });
    assert.match(sent[0] ?? "", /附件记录.*未发送/u);
    assert.equal(state.getOutbox("legacy-local-media")?.status, "confirmed");
    assert.equal(state.getOutbox("legacy-local-media")?.body, null);
  });
});

async function withState(
  run: (state: SqliteState, directory: string) => Promise<void>,
): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "codex-ilink-outbox-"));
  const state = new SqliteState(join(directory, "state.sqlite"));
  try {
    await run(state, directory);
  } finally {
    state.close();
    rmSync(directory, { force: true, recursive: true });
  }
}
