import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, toNamespacedPath } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { SqliteState } from "../src/bridge/sqlite-state.ts";
import { SqliteTurnLeaseStore } from "../src/coordination/turn-lease.ts";

const hookScript = resolve(
  "plugins/codex-ilink-probe/scripts/turn-lifecycle-hook.mjs",
);
const hooksManifest = resolve(
  "plugins/codex-ilink-probe/hooks/hooks.json",
);
const threadId = "019f6663-3fa7-7581-93d6-f8a5aee9a067";
const blocked = {
  continue: false,
  stopReason: "CODEX_ILINK_THREAD_BUSY",
  systemMessage: "iLink 暂时无法确认此会话可写，本条消息未提交。请稍后重发，或运行 ilink status 查看原因。",
};

test("UserPromptSubmit emits telemetry only after the guard decides to fail open", () => {
  const manifest = JSON.parse(readFileSync(hooksManifest, "utf8")) as {
    hooks?: {
      UserPromptSubmit?: Array<{
        hooks?: Array<{ command?: string; commandWindows?: string }>;
      }>;
    };
  };
  const commands = (manifest.hooks?.UserPromptSubmit ?? []).flatMap(
    (group) => group.hooks ?? [],
  );
  assert.equal(commands.length, 1);
  assert.equal(
    commands[0]?.command,
    "ilink __hook turn UserPromptSubmit",
  );
  assert.equal(
    commands[0]?.commandWindows,
    "ilink __hook turn UserPromptSubmit",
  );
});

test("Stop hooks allow enough time for lifecycle delivery and turn reconciliation", () => {
  const manifest = JSON.parse(readFileSync(hooksManifest, "utf8")) as {
    hooks?: {
      Stop?: Array<{
        hooks?: Array<{ command?: string; timeout?: number }>;
      }>;
    };
  };
  const commands = (manifest.hooks?.Stop ?? []).flatMap(
    (group) => group.hooks ?? [],
  );

  assert.equal(
    commands.find((hook) => hook.command === "ilink __hook lifecycle")
      ?.timeout,
    5,
  );
  assert.equal(
    commands.find((hook) => hook.command === "ilink __hook turn Stop")
      ?.timeout,
    5,
  );
});

test("Desktop Stop is reconciled only after the exact turn is terminal", () => {
  const directory = mkdtempSync(join(tmpdir(), "codex-ilink-hook-lease-"));
  const databasePath = join(directory, "coordination.sqlite");
  const store = new SqliteTurnLeaseStore(databasePath);

  try {
    assertAllowed(
      runHook(databasePath, "UserPromptSubmit", {
        hook_event_name: "UserPromptSubmit",
        session_id: threadId,
        turn_id: "desktop-turn-a",
      }),
    );
    assertBlocked(
      runHook(databasePath, "UserPromptSubmit", {
        hook_event_name: "UserPromptSubmit",
        session_id: threadId,
        turn_id: "desktop-turn-b",
      }),
    );

    assertAllowed(
      runHook(databasePath, "Stop", {
        hook_event_name: "Stop",
        session_id: threadId,
        turn_id: "desktop-turn-a",
      }),
    );
    assertBlocked(
      runHook(databasePath, "UserPromptSubmit", {
        hook_event_name: "UserPromptSubmit",
        session_id: threadId,
        turn_id: "desktop-turn-b",
      }),
    );

    assert.equal(
      store.releaseStoppedDesktop({ threadId, turnId: "desktop-turn-a" }),
      true,
    );
    assertAllowed(
      runHook(databasePath, "UserPromptSubmit", {
        hook_event_name: "UserPromptSubmit",
        session_id: threadId,
        turn_id: "desktop-turn-b",
      }),
    );
  } finally {
    store.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("an interrupted Desktop turn without Stop does not permanently block the next prompt", () => {
  const directory = mkdtempSync(join(tmpdir(), "codex-ilink-hook-interrupted-"));
  const databasePath = join(directory, "coordination.sqlite");
  const transcriptPath = join(directory, `rollout-${threadId}.jsonl`);
  const store = new SqliteTurnLeaseStore(databasePath);

  try {
    assertAllowed(
      runHook(databasePath, "UserPromptSubmit", {
        hook_event_name: "UserPromptSubmit",
        session_id: threadId,
        transcript_path: transcriptPath,
        turn_id: "desktop-turn-interrupted",
      }),
    );
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({
        timestamp: "2026-07-31T00:19:38.273Z",
        type: "event_msg",
        payload: {
          type: "turn_aborted",
          turn_id: "desktop-turn-interrupted",
          reason: "interrupted",
        },
      })}\n`,
      "utf8",
    );

    assertAllowed(
      runHook(databasePath, "UserPromptSubmit", {
        hook_event_name: "UserPromptSubmit",
        session_id: threadId,
        transcript_path: transcriptPath,
        turn_id: "desktop-turn-retry",
      }),
    );
    assert.equal(store.getLease(threadId)?.turnId, "desktop-turn-retry");

    assertAllowed(
      runHook(databasePath, "Stop", {
        hook_event_name: "Stop",
        session_id: threadId,
        turn_id: "desktop-turn-interrupted",
      }),
    );
    assert.equal(
      store.releaseStoppedDesktop({
        threadId,
        turnId: "desktop-turn-interrupted",
      }),
      false,
    );
    assert.equal(store.getLease(threadId)?.turnId, "desktop-turn-retry");

    assertBlocked(
      runHook(databasePath, "UserPromptSubmit", {
        hook_event_name: "UserPromptSubmit",
        session_id: threadId,
        transcript_path: transcriptPath,
        turn_id: "desktop-turn-after-retry",
      }),
    );
    assertAllowed(
      runHook(databasePath, "Stop", {
        hook_event_name: "Stop",
        session_id: threadId,
        turn_id: "desktop-turn-retry",
      }),
    );
    assert.equal(
      store.releaseStoppedDesktop({
        threadId,
        turnId: "desktop-turn-retry",
      }),
      true,
    );
  } finally {
    store.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("a new history branch can take over an interrupted turn from an earlier segment", (t) => {
  const root = mkdtempSync(join(tmpdir(), "codex-ilink-segments-"));
  const database = join(root, "state.sqlite");
  const leases = new SqliteTurnLeaseStore(database);
  t.after(() => {
    leases.close();
    rmSync(root, { recursive: true, force: true });
  });
  const day = join(root, "sessions", "2026", "12", "23");
  mkdirSync(day, { recursive: true });
  const oldPath = join(day, `rollout-2026-12-23T17-59-45-${threadId}_01a2a257-b1ac-76f0-9870-6ed1e92bef80.jsonl`);
  const path = join(day, `rollout-2026-12-23T21-34-39-${threadId}_01a2a31c-6e1e-7203-9648-11039308cb2a.jsonl`);
  const send = (turnId: string) => runHook(database, "UserPromptSubmit", {
    hook_event_name: "UserPromptSubmit", session_id: threadId,
    turn_id: turnId, transcript_path: toNamespacedPath(path),
  }, { CODEX_HOME: root });
  const aborted = (turnId: string) => JSON.stringify({
    type: "event_msg",
    payload: { type: "turn_aborted", turn_id: turnId, reason: "interrupted" },
  }) + "\n";
  leases.tryAcquire({
    createdAtMs: new Date(2026, 11, 23, 21, 34, 28).getTime(),
    instanceId: "desktop", owner: "desktop", operationId: "a", threadId, turnId: "a",
  });
  writeFileSync(path, aborted("unrelated"));
  writeFileSync(oldPath.replace(threadId, "other-thread"), aborted("a"));
  writeFileSync(oldPath, aborted("a").trimEnd());
  assertBlocked(send("b"));
  writeFileSync(oldPath, aborted("a"));
  assertAllowed(send("b"));
  assert.equal(leases.getLease(threadId)?.turnId, "b");
  assertBlocked(send("c"));
  writeFileSync(path, aborted("b"));
  assertAllowed(send("c"));
  assert.equal(leases.getLease(threadId)?.turnId, "c");
});

test("a stopped Desktop turn can hand off before notification processing finishes", (t) => {
  const localAppData = mkdtempSync(join(tmpdir(), "codex-ilink-handoff-"));
  const databasePath = join(localAppData, "Codex_iLink", "state.sqlite");
  mkdirSync(join(localAppData, "Codex_iLink"));
  const state = new SqliteState(databasePath);
  const leases = new SqliteTurnLeaseStore(databasePath);
  t.after(() => {
    leases.close();
    state.close();
    rmSync(localAppData, { recursive: true, force: true });
  });
  state.setMainThreadId(threadId);
  state.enableArbitration("test-bridge");
  const path = join(localAppData, `rollout-${threadId}.jsonl`);
  const send = (event: string, turn: string, transcript = path) =>
    runProductionHook(localAppData, event, {
      hook_event_name: event,
      session_id: threadId,
      turn_id: turn,
      transcript_path: transcript,
    });
  const terminal = (id: string) => ({
    type: "event_msg",
    payload: { type: "task_complete", turn_id: id, completed_at: 1_800_000_000 },
  });
  const record = (event: unknown) =>
    writeFileSync(path, JSON.stringify(event) + "\r\n");

  assertAllowed(send("UserPromptSubmit", "a"));
  record(terminal("a"));
  assertBlocked(send("UserPromptSubmit", "b")); // No exact Stop yet.
  assertAllowed(send("Stop", "a"));
  record(terminal("wrong"));
  assertBlocked(send("UserPromptSubmit", "b"));
  record({ type: "event_msg", payload: { type: "user_message", message: terminal("a") } });
  assertBlocked(send("UserPromptSubmit", "b"));
  record(terminal("a"));
  assertAllowed(send("UserPromptSubmit", "b", toNamespacedPath(path)));
  assertAllowed(send("Stop", "a"));
  assert.equal(leases.getLease(threadId)?.turnId, "b");
  assert.equal(leases.releaseStoppedDesktop({ threadId, turnId: "b" }), false);
  assertBlocked(send("UserPromptSubmit", "c"));
});

test("Windows local drive namespace paths support recovery without accepting device or UNC paths", {
  skip: process.platform !== "win32",
}, (t) => {
  const folder = mkdtempSync(join(tmpdir(), "codex-ilink-verbatim-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const database = join(folder, "state.sqlite");
  const file = join(folder, `rollout-${threadId}.jsonl`);
  const send = (turn: string, path: string) =>
    runHook(database, "UserPromptSubmit", {
      hook_event_name: "UserPromptSubmit", session_id: threadId,
      turn_id: turn, transcript_path: path,
    });
  assertAllowed(send("a", file));
  writeFileSync(file, JSON.stringify({
    type: "event_msg",
    payload: { type: "turn_aborted", turn_id: "a", reason: "interrupted" },
  }) + "\n");
  assertBlocked(send("b", "\\\\.\\" + file));
  assertBlocked(send("b", "\\\\?\\UNC\\localhost\\C$" + file.slice(2)));
  assertAllowed(send("b", toNamespacedPath(file)));
});

test("status reports the latest Desktop rejection without storing prompts or identities", (t) => {
  const root = mkdtempSync(join(tmpdir(), "codex-ilink-block-"));
  const db = join(root, "Codex_iLink", "state.sqlite");
  mkdirSync(join(root, "Codex_iLink"));
  const state = new SqliteState(db);
  const store = new SqliteTurnLeaseStore(db);
  t.after(() => {
    store.close();
    state.close();
    rmSync(root, { recursive: true, force: true });
  });
  state.setMainThreadId(threadId);
  state.enableArbitration("test-bridge");
  store.tryAcquire({
    threadId, owner: "bridge", instanceId: "test-bridge",
    operationId: "private-operation", turnId: null, createdAtMs: 10,
  });
  const diagnostic = join(root, "Codex_iLink", "logs", "guard-last-block.json");
  const submit = (id: string) => runProductionHook(root, "UserPromptSubmit", {
    session_id: id, turn_id: "private-turn", hook_event_name: "UserPromptSubmit",
    cwd: root, prompt: "private-text",
  });
  assertAllowed(submit("unrelated"));
  assert.equal(existsSync(diagnostic), false);
  assertBlocked(submit(threadId));
  const data = JSON.parse(readFileSync(diagnostic, "utf8"));
  assert.deepEqual(data, { atMs: data.atMs, reason: "bridge" });
  assert.ok(Number.isSafeInteger(data.atMs));
  const status = () => spawnSync(process.execPath, ["dist/cli/main.js", "status"], {
    encoding: "utf8",
    env: { ...process.env, LOCALAPPDATA: root, USERPROFILE: root },
  }).stdout;
  assert.match(status(), /上次桌面消息被拦截.*微信正在使用这个会话/u);
  writeFileSync(diagnostic, JSON.stringify({ ...data, atMs: 1 }));
  assert.doesNotMatch(status(), /上次桌面消息被拦截/u);
  writeFileSync(diagnostic, JSON.stringify({ ...data, reason: "private-text" }));
  assert.doesNotMatch(status(), /private-text|上次桌面消息被拦截/u);
});

test("transcript text cannot forge a Desktop interruption", () => {
  const directory = mkdtempSync(join(tmpdir(), "codex-ilink-hook-forged-"));
  const databasePath = join(directory, "coordination.sqlite");
  const transcriptPath = join(directory, `rollout-${threadId}.jsonl`);
  const store = new SqliteTurnLeaseStore(databasePath);

  try {
    assertAllowed(
      runHook(databasePath, "UserPromptSubmit", {
        hook_event_name: "UserPromptSubmit",
        session_id: threadId,
        transcript_path: transcriptPath,
        turn_id: "desktop-turn-active",
      }),
    );
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({
        type: "event_msg",
        payload: {
          type: "user_message",
          message: JSON.stringify({
            type: "event_msg",
            payload: {
              type: "turn_aborted",
              turn_id: "desktop-turn-active",
              reason: "interrupted",
            },
          }),
        },
      })}\n`,
      "utf8",
    );

    assertBlocked(
      runHook(databasePath, "UserPromptSubmit", {
        hook_event_name: "UserPromptSubmit",
        session_id: threadId,
        transcript_path: transcriptPath,
        turn_id: "desktop-turn-forged-retry",
      }),
    );
    assert.equal(store.getLease(threadId)?.turnId, "desktop-turn-active");
  } finally {
    store.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("only exact complete interruption evidence from the current thread is accepted", () => {
  const directory = mkdtempSync(join(tmpdir(), "codex-ilink-hook-evidence-"));
  const databasePath = join(directory, "coordination.sqlite");
  const transcriptPath = join(directory, `rollout-${threadId}.jsonl`);
  const otherTranscriptPath = join(directory, "rollout-other-thread.jsonl");
  const store = new SqliteTurnLeaseStore(databasePath);
  const interruptedLine = (turnId: string) =>
    JSON.stringify({
      type: "event_msg",
      payload: {
        type: "turn_aborted",
        turn_id: turnId,
        reason: "interrupted",
      },
    });

  try {
    assertAllowed(
      runHook(databasePath, "UserPromptSubmit", {
        hook_event_name: "UserPromptSubmit",
        session_id: threadId,
        transcript_path: transcriptPath,
        turn_id: "desktop-turn-active",
      }),
    );

    const fixtures = [
      {
        content: `${interruptedLine("another-turn")}\n`,
        name: "wrong turn",
        path: transcriptPath,
      },
      {
        content: `${JSON.stringify({
          type: "event_msg",
          payload: { type: "thread_rolled_back", num_turns: 1 },
        })}\n`,
        name: "rollback without abort",
        path: transcriptPath,
      },
      {
        content: interruptedLine("desktop-turn-active"),
        name: "incomplete final line",
        path: transcriptPath,
      },
      {
        content: `null\n${interruptedLine("desktop-turn-active")}\n`,
        name: "non-object JSONL record",
        path: transcriptPath,
      },
      {
        content: `${interruptedLine("desktop-turn-active")}\n`,
        name: "other thread transcript",
        path: otherTranscriptPath,
      },
    ] as const;

    for (const fixture of fixtures) {
      writeFileSync(fixture.path, fixture.content, "utf8");
      assertBlocked(
        runHook(databasePath, "UserPromptSubmit", {
          hook_event_name: "UserPromptSubmit",
          session_id: threadId,
          transcript_path: fixture.path,
          turn_id: `desktop-turn-after-${fixture.name.replaceAll(" ", "-")}`,
        }),
      );
      assert.equal(store.getLease(threadId)?.turnId, "desktop-turn-active");
    }

    assertBlocked(
      runHook(databasePath, "UserPromptSubmit", {
        hook_event_name: "UserPromptSubmit",
        session_id: threadId,
        transcript_path: `\\\\.\\pipe\\rollout-${threadId}.jsonl`,
        turn_id: "desktop-turn-after-device-path",
      }),
    );
    assert.equal(store.getLease(threadId)?.turnId, "desktop-turn-active");
  } finally {
    store.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("Desktop interruption evidence cannot replace a Bridge lease", () => {
  const directory = mkdtempSync(join(tmpdir(), "codex-ilink-hook-bridge-"));
  const databasePath = join(directory, "coordination.sqlite");
  const transcriptPath = join(directory, `rollout-${threadId}.jsonl`);
  const store = new SqliteTurnLeaseStore(databasePath);

  try {
    assert.deepEqual(
      store.tryAcquire({
        createdAtMs: 1,
        instanceId: "bridge-instance",
        operationId: "bridge-operation",
        owner: "bridge",
        threadId,
        turnId: "bridge-turn-active",
      }).acquired,
      true,
    );
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({
        type: "event_msg",
        payload: {
          type: "turn_aborted",
          turn_id: "bridge-turn-active",
          reason: "interrupted",
        },
      })}\n`,
      "utf8",
    );

    assertBlocked(
      runHook(databasePath, "UserPromptSubmit", {
        hook_event_name: "UserPromptSubmit",
        session_id: threadId,
        transcript_path: transcriptPath,
        turn_id: "desktop-turn-after-bridge",
      }),
    );
    assert.equal(store.getLease(threadId)?.owner, "bridge");
    assert.equal(store.getLease(threadId)?.turnId, "bridge-turn-active");
  } finally {
    store.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("only the owning Bridge instance can claim one concrete turn", () => {
  const directory = mkdtempSync(join(tmpdir(), "codex-ilink-hook-lease-"));
  const databasePath = join(directory, "coordination.sqlite");
  const store = new SqliteTurnLeaseStore(databasePath);

  try {
    store.tryAcquire({
      createdAtMs: 1,
      instanceId: "bridge-instance-a",
      operationId: "dispatch-a",
      owner: "bridge",
      threadId,
      turnId: null,
    });

    assertBlocked(
      runHook(
        databasePath,
        "UserPromptSubmit",
        {
          hook_event_name: "UserPromptSubmit",
          session_id: threadId,
          turn_id: "bridge-turn-a",
        },
        {
          CODEX_ILINK_BRIDGE: "1",
          CODEX_ILINK_BRIDGE_INSTANCE: "bridge-instance-b",
        },
      ),
    );
    assertAllowed(
      runHook(
        databasePath,
        "UserPromptSubmit",
        {
          hook_event_name: "UserPromptSubmit",
          session_id: threadId,
          turn_id: "bridge-turn-a",
        },
        {
          CODEX_ILINK_BRIDGE: "1",
          CODEX_ILINK_BRIDGE_INSTANCE: "bridge-instance-a",
        },
      ),
    );
    assertBlocked(
      runHook(
        databasePath,
        "UserPromptSubmit",
        {
          hook_event_name: "UserPromptSubmit",
          session_id: threadId,
          turn_id: "bridge-turn-b",
        },
        {
          CODEX_ILINK_BRIDGE: "1",
          CODEX_ILINK_BRIDGE_INSTANCE: "bridge-instance-a",
        },
      ),
    );
    assert.equal(
      store.release({
        instanceId: "bridge-instance-a",
        operationId: "dispatch-a",
        owner: "bridge",
        threadId,
        turnId: "bridge-turn-a",
      }),
      true,
    );
  } finally {
    store.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("Desktop turns are observed fail-open while arbitration is disabled", () => {
  const localAppData = mkdtempSync(join(tmpdir(), "codex-ilink-hook-disabled-"));
  const dataDirectory = join(localAppData, "Codex_iLink");
  mkdirSync(dataDirectory, { recursive: true });
  const databasePath = join(dataDirectory, "state.sqlite");
  const state = new SqliteState(databasePath);
  const store = new SqliteTurnLeaseStore(databasePath);

  try {
    state.setMainThreadId(threadId);
    assertAllowed(
      runProductionHook(localAppData, "UserPromptSubmit", {
        hook_event_name: "UserPromptSubmit",
        session_id: threadId,
        turn_id: "desktop-observed-a",
      }),
    );
    assert.equal(store.getLease(threadId)?.turnId, "desktop-observed-a");

    assertAllowed(
      runProductionHook(localAppData, "UserPromptSubmit", {
        hook_event_name: "UserPromptSubmit",
        session_id: threadId,
        turn_id: "desktop-observed-b",
      }),
    );
    assert.equal(store.getLease(threadId)?.turnId, "desktop-observed-b");

    assertAllowed(
      runProductionHook(localAppData, "Stop", {
        hook_event_name: "Stop",
        session_id: threadId,
        turn_id: "desktop-observed-a",
      }),
    );
    assert.equal(store.getLease(threadId)?.turnId, "desktop-observed-b");
    assertAllowed(
      runProductionHook(localAppData, "Stop", {
        hook_event_name: "Stop",
        session_id: threadId,
        turn_id: "desktop-observed-b",
      }),
    );
    assert.equal(store.getLease(threadId), null);

    assertAllowed(
      runProductionHook(localAppData, "UserPromptSubmit", {
        hook_event_name: "UserPromptSubmit",
        session_id: threadId,
        turn_id: "desktop-before-enable",
      }),
    );
    state.enableArbitration("bridge-instance");
    assertBlocked(
      runProductionHook(localAppData, "UserPromptSubmit", {
        hook_event_name: "UserPromptSubmit",
        session_id: threadId,
        turn_id: "desktop-after-enable",
      }),
    );
  } finally {
    store.close();
    state.close();
    rmSync(localAppData, { force: true, recursive: true });
  }
});

test("an unrelated Desktop turn does not create iLink state before login", () => {
  const localAppData = mkdtempSync(join(tmpdir(), "codex-ilink-hook-first-"));
  try {
    assertAllowed(
      runProductionHook(localAppData, "UserPromptSubmit", {
        hook_event_name: "UserPromptSubmit",
        session_id: threadId,
        turn_id: "desktop-first-turn",
      }),
    );
    const databasePath = join(localAppData, "Codex_iLink", "state.sqlite");
    assert.equal(existsSync(databasePath), false);
  } finally {
    rmSync(localAppData, { force: true, recursive: true });
  }
});

test("production Hook never gates or records unrelated Desktop project threads", () => {
  const localAppData = mkdtempSync(join(tmpdir(), "codex-ilink-hook-scoped-"));
  const dataDirectory = join(localAppData, "Codex_iLink");
  mkdirSync(dataDirectory, { recursive: true });
  const databasePath = join(dataDirectory, "state.sqlite");
  const state = new SqliteState(databasePath);
  const store = new SqliteTurnLeaseStore(databasePath);
  const sharedThreadId = "shared-thread";
  const unrelatedThreadId = "unrelated-thread";

  try {
    state.setMainThreadId(sharedThreadId);
    state.setSelectedProjectPath("D:\\Selected");
    state.enableArbitration("bridge-instance");

    assertAllowed(
      runProductionHook(localAppData, "UserPromptSubmit", {
        cwd: "D:\\Other",
        hook_event_name: "UserPromptSubmit",
        session_id: unrelatedThreadId,
        turn_id: "unrelated-turn",
      }),
    );
    assert.equal(store.getLease(unrelatedThreadId), null);
    assert.equal(state.getDesktopTurnObservation(unrelatedThreadId), null);

    assertAllowed(
      runProductionHook(localAppData, "Stop", {
        cwd: "D:\\Other",
        hook_event_name: "Stop",
        session_id: unrelatedThreadId,
        turn_id: "unrelated-turn",
      }),
    );
    assert.equal(state.getDesktopTurnObservation(unrelatedThreadId), null);

    assertAllowed(
      runProductionHook(localAppData, "UserPromptSubmit", {
        cwd: "D:\\Other",
        hook_event_name: "UserPromptSubmit",
        session_id: unrelatedThreadId,
        turn_id: "unrelated-turn",
      }),
    );
    assert.equal(
      state.getDesktopTurnObservation(unrelatedThreadId),
      null,
      "a replayed Prompt must not resurrect the stopped turn",
    );

    assertAllowed(
      runProductionHook(localAppData, "Stop", {
        cwd: "D:\\Other",
        hook_event_name: "Stop",
        session_id: "stop-before-prompt-thread",
        turn_id: "stop-before-prompt-turn",
      }),
    );
    assertAllowed(
      runProductionHook(localAppData, "UserPromptSubmit", {
        cwd: "D:\\Other",
        hook_event_name: "UserPromptSubmit",
        session_id: "stop-before-prompt-thread",
        turn_id: "stop-before-prompt-turn",
      }),
    );
    assert.equal(
      state.getDesktopTurnObservation("stop-before-prompt-thread"),
      null,
      "Stop must suppress a Prompt that is drained later",
    );

    assertAllowed(
      runProductionHook(localAppData, "UserPromptSubmit", {
        hook_event_name: "UserPromptSubmit",
        session_id: sharedThreadId,
        turn_id: "shared-turn",
      }),
    );
    assert.equal(store.getLease(sharedThreadId)?.turnId, "shared-turn");
  } finally {
    store.close();
    state.close();
    rmSync(localAppData, { force: true, recursive: true });
  }
});

test("production Hook observes only the selected iLink project", () => {
  const localAppData = mkdtempSync(join(tmpdir(), "codex-ilink-hook-project-scope-"));
  const dataDirectory = join(localAppData, "Codex_iLink");
  mkdirSync(dataDirectory, { recursive: true });
  const databasePath = join(dataDirectory, "state.sqlite");
  const state = new SqliteState(databasePath);

  try {
    state.setMainThreadId("main-thread");
    state.setSelectedProjectPath("D:\\Selected");
    state.enableArbitration("bridge-instance");

    assertAllowed(
      runProductionHook(localAppData, "UserPromptSubmit", {
        cwd: "D:\\Other",
        hook_event_name: "UserPromptSubmit",
        session_id: "other-project-thread",
        turn_id: "other-project-turn",
      }),
    );
    assert.equal(state.getDesktopTurnObservation("other-project-thread"), null);

    assertAllowed(
      runProductionHook(localAppData, "UserPromptSubmit", {
        cwd: "d:/selected/",
        hook_event_name: "UserPromptSubmit",
        session_id: "selected-project-thread",
        turn_id: "selected-project-turn",
      }),
    );
    assert.equal(
      state.getDesktopTurnObservation("selected-project-thread")?.turnId,
      "selected-project-turn",
    );
  } finally {
    state.close();
    rmSync(localAppData, { force: true, recursive: true });
  }
});

test("an observed turn is cleared after iLink selects another project", () => {
  const localAppData = mkdtempSync(join(tmpdir(), "codex-ilink-hook-project-change-"));
  const dataDirectory = join(localAppData, "Codex_iLink");
  mkdirSync(dataDirectory, { recursive: true });
  const databasePath = join(dataDirectory, "state.sqlite");
  const state = new SqliteState(databasePath);

  try {
    state.setMainThreadId("main-thread");
    state.setSelectedProjectPath("D:\\First");
    state.enableArbitration("bridge-instance");
    assertAllowed(
      runProductionHook(localAppData, "UserPromptSubmit", {
        cwd: "D:\\First",
        hook_event_name: "UserPromptSubmit",
        session_id: "first-project-thread",
        turn_id: "first-project-turn",
      }),
    );
    assert.equal(
      state.getDesktopTurnObservation("first-project-thread")?.turnId,
      "first-project-turn",
    );

    state.setSelectedProjectPath("D:\\Second");
    assertAllowed(
      runProductionHook(localAppData, "Stop", {
        cwd: "D:\\First",
        hook_event_name: "Stop",
        session_id: "first-project-thread",
        turn_id: "first-project-turn",
      }),
    );
    assert.equal(state.getDesktopTurnObservation("first-project-thread"), null);
  } finally {
    state.close();
    rmSync(localAppData, { force: true, recursive: true });
  }
});

test("an exact Stop is retained after a guarded Desktop thread becomes unguarded", () => {
  const localAppData = mkdtempSync(join(tmpdir(), "codex-ilink-hook-exit-"));
  const dataDirectory = join(localAppData, "Codex_iLink");
  mkdirSync(dataDirectory, { recursive: true });
  const databasePath = join(dataDirectory, "state.sqlite");
  const state = new SqliteState(databasePath);
  const store = new SqliteTurnLeaseStore(databasePath);
  const sharedThreadId = "shared-thread";

  try {
    state.setMainThreadId("main-thread");
    state.setBindingForNavigation({
      expiresAtMs: Date.now() + 60_000,
      projectPath: "D:\\Project",
      threadId: sharedThreadId,
      updatedAtMs: 1,
    });
    state.enableArbitration("bridge-instance");
    assertAllowed(
      runProductionHook(localAppData, "UserPromptSubmit", {
        hook_event_name: "UserPromptSubmit",
        session_id: sharedThreadId,
        turn_id: "desktop-turn",
      }),
    );
    state.clearNavigationRoutes();
    assertAllowed(
      runProductionHook(localAppData, "Stop", {
        hook_event_name: "Stop",
        session_id: sharedThreadId,
        turn_id: "desktop-turn",
      }),
    );
    assert.equal(
      store.releaseStoppedDesktop({
        threadId: sharedThreadId,
        turnId: "desktop-turn",
      }),
      true,
    );
  } finally {
    store.close();
    state.close();
    rmSync(localAppData, { force: true, recursive: true });
  }
});

test("production malformed prompts fail open unless their thread is guarded", () => {
  const localAppData = mkdtempSync(join(tmpdir(), "codex-ilink-hook-shape-"));
  const dataDirectory = join(localAppData, "Codex_iLink");
  mkdirSync(dataDirectory, { recursive: true });
  const databasePath = join(dataDirectory, "state.sqlite");
  const state = new SqliteState(databasePath);

  try {
    state.setMainThreadId("shared-thread");
    state.enableArbitration("bridge-instance");
    assertAllowed(
      runProductionHook(localAppData, "UserPromptSubmit", {
        hook_event_name: "UserPromptSubmit",
        session_id: "unrelated-thread",
      }),
    );
    assertBlocked(
      runProductionHook(localAppData, "UserPromptSubmit", {
        hook_event_name: "UserPromptSubmit",
        session_id: "shared-thread",
      }),
    );
  } finally {
    state.close();
    rmSync(localAppData, { force: true, recursive: true });
  }
});

test("a busy lease database does not spool an unrelated Desktop project thread", () => {
  const localAppData = mkdtempSync(join(tmpdir(), "codex-ilink-hook-busy-"));
  const dataDirectory = join(localAppData, "Codex_iLink");
  mkdirSync(dataDirectory, { recursive: true });
  const databasePath = join(dataDirectory, "state.sqlite");
  const state = new SqliteState(databasePath);
  const sharedThreadId = "shared-thread";
  const unrelatedThreadId = "unrelated-thread";

    state.setMainThreadId(sharedThreadId);
    state.setSelectedProjectPath("D:\\Selected");
  state.enableArbitration("bridge-instance");
  state.close();

  const blocker = new DatabaseSync(databasePath);
  try {
    blocker.exec("BEGIN IMMEDIATE");
    assertAllowed(
      runProductionHook(localAppData, "UserPromptSubmit", {
        cwd: "D:\\Other",
        hook_event_name: "UserPromptSubmit",
        session_id: unrelatedThreadId,
        turn_id: "unrelated-turn",
      }),
    );
    const spoolDirectory = join(dataDirectory, "spool");
    assert.equal(existsSync(spoolDirectory), false);
  } finally {
    blocker.exec("ROLLBACK");
    blocker.close();
    rmSync(localAppData, { force: true, recursive: true });
  }
});

test("a guarded prompt stays observable when disabled arbitration meets a write lock", () => {
  const localAppData = mkdtempSync(join(tmpdir(), "codex-ilink-hook-disabled-busy-"));
  const dataDirectory = join(localAppData, "Codex_iLink");
  mkdirSync(dataDirectory, { recursive: true });
  const databasePath = join(dataDirectory, "state.sqlite");
  const state = new SqliteState(databasePath);
  const sharedThreadId = "shared-disabled-thread";
  state.setMainThreadId(sharedThreadId);
  state.close();

  const blocker = new DatabaseSync(databasePath);
  try {
    blocker.exec("BEGIN IMMEDIATE");
    assertAllowed(
      runProductionHook(localAppData, "UserPromptSubmit", {
        hook_event_name: "UserPromptSubmit",
        session_id: sharedThreadId,
        turn_id: "shared-disabled-turn",
      }),
    );
    const spoolDirectory = join(dataDirectory, "spool");
    const files = existsSync(spoolDirectory)
      ? readdirSync(spoolDirectory).filter((name) => name.endsWith(".json"))
      : [];
    assert.equal(files.length, 1);
    const event = JSON.parse(
      readFileSync(join(spoolDirectory, files[0]!), "utf8"),
    ) as Record<string, unknown>;
    assert.equal(event.source, "codex-ilink-guard");
    assert.equal(event.sessionId, sharedThreadId);
    assert.equal(event.turnId, "shared-disabled-turn");
  } finally {
    blocker.exec("ROLLBACK");
    blocker.close();
    rmSync(localAppData, { force: true, recursive: true });
  }
});

test("malformed UserPromptSubmit input fails closed", () => {
  const directory = mkdtempSync(join(tmpdir(), "codex-ilink-hook-lease-"));
  try {
    const result = spawnSync(
      process.execPath,
      [hookScript, "UserPromptSubmit"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          CODEX_ILINK_LEASE_DB: join(directory, "coordination.sqlite"),
        },
        input: "not-json",
        timeout: 10_000,
      },
    );
    assertBlocked(result);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

function runHook(
  databasePath: string,
  expectedEvent: string,
  input: Record<string, unknown>,
  environment: NodeJS.ProcessEnv = {},
) {
  const inheritedEnvironment: NodeJS.ProcessEnv = { ...process.env };
  delete inheritedEnvironment.CODEX_ILINK_BRIDGE;
  delete inheritedEnvironment.CODEX_ILINK_BRIDGE_INSTANCE;
  return spawnSync(process.execPath, [hookScript, expectedEvent], {
    encoding: "utf8",
    env: {
      ...inheritedEnvironment,
      ...environment,
      CODEX_ILINK_LEASE_DB: databasePath,
    },
    input: JSON.stringify(input),
    timeout: 10_000,
  });
}

function runProductionHook(
  localAppData: string,
  expectedEvent: string,
  input: Record<string, unknown>,
) {
  const environment: NodeJS.ProcessEnv = {
    ...process.env,
    LOCALAPPDATA: localAppData,
  };
  delete environment.CODEX_ILINK_BRIDGE;
  delete environment.CODEX_ILINK_BRIDGE_INSTANCE;
  delete environment.CODEX_ILINK_LEASE_DB;
  // Exercise the actual npm entry point, including event selection and stdin.
  const result = spawnSync(process.execPath, [
    "--disable-warning=ExperimentalWarning",
    resolve("dist/cli/launcher.js"),
    "__hook",
    "turn",
    expectedEvent,
  ], {
    encoding: "utf8",
    env: environment,
    input: JSON.stringify(input),
    timeout: 10_000,
  });
  assert.equal(result.stderr, "");
  return result;
}

function assertAllowed(result: ReturnType<typeof spawnSync>): void {
  assert.equal(result.status, 0, String(result.stderr));
  assert.equal(result.stdout, "");
}

function assertBlocked(result: ReturnType<typeof spawnSync>): void {
  assert.equal(result.status, 0, String(result.stderr));
  assert.deepEqual(JSON.parse(String(result.stdout)), blocked);
}
