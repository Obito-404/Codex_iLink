import { DatabaseSync } from "node:sqlite";
import { runWindowsHost } from "../src/windows/host.ts";
import { runtimePaths } from "../src/windows/runtime-paths.ts";
import { QuoteProbeClient } from "./quote-poc.ts";

// Run in place of a stopped host. The regular host's single-instance pipe
// guards the only poller. An external launcher restores the normal service.
function ready() {
  const db = new DatabaseSync(runtimePaths().stateDatabasePath, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout=1500;PRAGMA query_only=ON");
    const { n } = db.prepare(`SELECT
      (SELECT count(*) FROM turn_leases WHERE owner='bridge') +
      (SELECT count(*) FROM dispatch_intents WHERE completed_at_ms IS NULL) +
      (SELECT count(*) FROM queued_turns) +
      (SELECT count(*) FROM inbound_messages WHERE body IS NOT NULL) +
      (SELECT count(*) FROM control_intents) +
      (SELECT count(*) FROM outbox WHERE status='pending') AS n`).get()!;
    return n === 0 && db.prepare("PRAGMA user_version").get()?.user_version === 20 &&
      !!db.prepare("SELECT 1 FROM bridge_settings WHERE main_thread_id IS NOT NULL").get() &&
      !!db.prepare("SELECT 1 FROM ilink_session").get();
  } finally { db.close(); }
}

function log(event: string) {
  process.stdout.write(new Date().toISOString() + " " + event + "\n");
}

async function run() {
  if (!ready()) throw new Error("not idle or incompatible");
  if (process.argv[2] === "--check") return log("preflight-ok");
  if (process.argv[2] !== "--live") throw new Error("expected --live");
  const abort = new AbortController();
  let probe: QuoteProbeClient | undefined;
  let endAt = Date.now() + 15 * 60_000;
  let finishing = false;
  const timer = setInterval(() => {
    if (Date.now() < endAt) return;
    if (!finishing) {
      finishing = true;
      probe?.finish();
      log("probe-ended");
    }
    try { if (ready()) abort.abort(); } catch { /* Retry once SQLite becomes available. */ }
  }, 2000);
  try {
    await runWindowsHost({
      signal: abort.signal,
      createILinkClient(options, state) {
        probe = new QuoteProbeClient(options, id => state.getILinkState(id)?.contextToken ?? undefined, event => {
          log(event);
          if (["both-matched", "duplicate-id", "missing-id"].includes(event) || event.startsWith("failed-")) {
            endAt = Math.min(endAt, Date.now() + 5000);
          }
        });
        return probe;
      },
    });
  } finally {
    clearInterval(timer);
    probe?.finish();
    log("probe-host-closed");
  }
}
run().catch(() => { log("host-preflight-or-runtime-failure"); process.exitCode = 1; });
