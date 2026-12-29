import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { healthIssue } from "../src/bridge/health.ts";
import { SqliteState } from "../src/bridge/sqlite-state.ts";
import { formatDeliveryStatus } from "../src/cli/ilink.ts";
import { LocalHealthAlert } from "../src/windows/health-alert.ts";

const minute = 60_000;
const day = 1440 * minute;
const old = { capturedAtMs: 1, threadId: "private", turnId: "lost", evidence: "unmatched" as const, cwd: null };

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "ilink-health-"));
  const file = join(directory, "state.sqlite");
  let state = new SqliteState(file);
  t.after(() => {
    state.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    directory, get state() { return state; },
    restart() { state.close(); state = new SqliteState(file); },
    report(now: number) {
      return { phase: "running" as const, pid: 1, startedAtMs: 0,
        delivery: { ...state.outboxStats(), stages: state.recovery.pipelineStats(now) } };
    },
  };
}

test("unmatched unreadable Stops slow down after one day and eight failures, without hiding a new failure", t => {
  const f = fixture(t);
  const now = day + 1;
  f.state.putTerminalNotificationJob(old);
  for (let i = 0; i < 7; i++) f.state.recovery.deferTerminal(old, "unavailable", now - 1);
  assert.equal(f.report(now).delivery.stages.historical.count, 0);
  f.state.recovery.deferTerminal(old, "unavailable", now);
  f.restart();
  f.state.putTerminalNotificationJob(old);
  const report = f.report(now);
  assert.equal(report.delivery.stages.historical.count, 1);
  assert.equal(report.delivery.stages.verification.count, 0);
  assert.equal(healthIssue(report, now), undefined);
  assert.match(formatDeliveryStatus(report.delivery), /历史通知 1 条低频核验/u);
  assert.equal(f.state.listTerminalNotificationJobs(now + 360 * minute - 1, true).length, 0);
  assert.equal(f.state.listTerminalNotificationJobs(now + 360 * minute, true).length, 1);
  const recent = { ...old, threadId: "current", capturedAtMs: now };
  f.state.putTerminalNotificationJob(recent);
  for (let i = 0; i < 3; i++) f.state.recovery.deferTerminal(recent, "handoff", now + i);
  const next = f.report(now + 15 * minute);
  assert.equal(next.delivery.stages.verification.count, 1);
  assert.equal(next.delivery.stages.terminalFailure?.kind, "handoff");
  assert.equal(healthIssue(next, now + 15 * minute), "verification");
  assert.equal(f.state.pruneExpiredTerminalNotificationJobs(7 * day + 1), 1);
  assert.equal(f.report(7 * day + 1).delivery.stages.historical.count, 0);
  assert.equal(f.state.listPendingOutbox().length, 0);
});

test("new evidence interrupts a slow retry and protected work never goes onto the historical schedule", t => {
  const f = fixture(t);
  const now = day * 2;
  const fail = (job: typeof old, kind: "unavailable" | "handoff" | "unconfirmed") => {
    for (let i = 0; i < 8; i++) f.state.recovery.deferTerminal(job, kind, now);
  };
  f.state.putTerminalNotificationJob(old);
  fail(old, "unavailable");
  f.state.putTerminalNotificationJob({ ...old, evidence: "managed-desktop" });
  assert.equal(f.state.listTerminalNotificationJobs(now, true).length, 1);
  fail(old, "unavailable");
  const queued = { ...old, threadId: "queued" };
  f.state.putTerminalNotificationJob(queued);
  f.state.enqueueQueuedTurn({ createdAtMs: now, body: "secret", threadId: queued.threadId, dedupeKey: "x" });
  fail(queued, "unavailable");
  for (const kind of ["handoff", "unconfirmed"] as const) {
    const job = { ...old, threadId: kind };
    f.state.putTerminalNotificationJob(job);
    fail(job, kind);
  }
  const young = { ...old, threadId: "young", capturedAtMs: now - day + 1 };
  f.state.putTerminalNotificationJob(young);
  fail(young, "unavailable");
  assert.equal(f.report(now).delivery.stages.historical.count, 0);
  assert.equal(f.state.listTerminalNotificationJobs(now + 15 * minute, true).length, 5);
  assert.equal(healthIssue(f.report(now), now + 5 * minute), "queue");
  assert.doesNotMatch(JSON.stringify(f.report(now)), /private|secret/u);
});

test("a local alert respects the incident boundary, cooldown, restart and recovery without sending over WeChat", t => {
  const f = fixture(t);
  const now = day;
  const shown: string[] = [];
  const alerts = () => new LocalHealthAlert(f.directory, message => shown.push(message));
  const monitor = alerts();
  f.state.enqueueOutbox({ clientId: "secret-id", body: "private", contextToken: "secret", targetUserId: "owner", createdAtMs: now });
  const failure = { atMs: now, retryAtMs: now + 30_000, kind: "send-refused" as const, ret: -2 };
  const blocked = { ...f.report(now), delivery: { ...f.report(now).delivery, failure } };
  monitor.check(blocked, now + 2 * minute - 1);
  assert.equal(shown.length, 0);
  monitor.check(blocked, now + 2 * minute);
  alerts().check(blocked, now + 3 * minute);
  monitor.check(blocked, now + 33 * minute);
  assert.equal(shown.length, 1);
  assert.match(shown[0]!, /拒收/u);
  assert.doesNotMatch(shown[0]!, /owner|private|secret/u);
  assert.match(readFileSync(join(f.directory, "last-local-alert.txt"), "utf8"), /^\d+$/u);
  assert.equal(f.state.outboxStats().pending, 1);
  f.state.confirmOutbox("secret-id", now + 34 * minute);
  monitor.check(f.report(now + 34 * minute), now + 34 * minute);
  monitor.check({ ...f.report(now), pollFailedSinceMs: now + 34 * minute }, now + 36 * minute);
  assert.equal(shown.length, 2);
  assert.match(shown[1]!, /接收/u);
  assert.equal(healthIssue({ ...blocked, ilinkAuthPausedUntilMs: now + day }, now), "login");
  assert.equal(healthIssue(f.report(now), now + day), undefined);
});

test("a missing context or a failing tray is observable without affecting the worker", t => {
  const f = fixture(t);
  f.state.enqueueOutbox({ clientId: "hold", targetUserId: "owner", body: "task", contextToken: "", createdAtMs: 1 });
  const report = f.report(1);
  assert.equal(healthIssue(report, 5 * minute), undefined);
  assert.equal(healthIssue(report, 5 * minute + 1), "delivery");
  const alerts = new LocalHealthAlert(join(f.directory, "missing"), () => { throw new Error("no tray"); });
  assert.doesNotThrow(() => alerts.check(report, day));
  assert.equal(f.state.outboxStats().pending, 1);
});
