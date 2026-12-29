import { closeSync, fstatSync, openSync, readdirSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, toNamespacedPath } from "node:path";

const TRANSCRIPT_TAIL_LIMIT_BYTES = 1024 * 1024;
const MAX_PRIOR_FILES = 4;
const MAX_SESSION_DAYS = 7;
const ROLLOUT_NAME = /^rollout-(?:\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-)?([a-z0-9-]+)(?:_[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})?\.jsonl$/iu;

export function findFinishedDesktopLease(
  database,
  threadId,
  nextTurnId,
  transcriptPath,
) {
  const current = database
    .prepare(`
      SELECT
        operation_id AS operationId,
        turn_id AS turnId,
        created_at_ms AS createdAtMs,
        stop_seen_at_ms AS stopSeenAtMs
      FROM turn_leases
      WHERE thread_id = ?
        AND owner = 'desktop'
        AND instance_id = 'desktop'
        AND operation_id = turn_id
        AND turn_id IS NOT ?
    `)
    .get(threadId, nextTurnId);
  if (
    typeof current?.operationId !== "string" ||
    typeof current.turnId !== "string" ||
    typeof current.createdAtMs !== "number" ||
    !hasTerminalRecord(transcriptPath, threadId, current)
  ) {
    return null;
  }
  return current;
}

// Observations never authorize a normal completion without its Stop.
export function hasInterruptedDesktopObservation(transcriptPath, observation) {
  return hasTerminalRecord(transcriptPath, observation.threadId, {
    turnId: observation.turnId,
    createdAtMs: observation.createdAtMs,
    stopSeenAtMs: null,
  });
}

function hasTerminalRecord(transcriptPath, threadId, lease) {
  if (transcriptPath) {
    if (!isTranscriptPathForThread(transcriptPath, threadId)) return false;
    if (transcriptShowsTerminalTurn(transcriptPath, lease)) return true;
  }

  // Editing or rolling back a prompt can put the interrupted turn outside
  // the new history branch. Search by lease date, even after a restart.
  const root = process.env.CODEX_HOME || join(homedir(), ".codex");
  const date = new Date(lease.createdAtMs);
  let remaining = MAX_PRIOR_FILES;
  for (let day = 0; day < MAX_SESSION_DAYS; day++) {
    const folder = join(
      root, "sessions", String(date.getFullYear()),
      String(date.getMonth() + 1).padStart(2, "0"),
      String(date.getDate()).padStart(2, "0"),
    );
    date.setDate(date.getDate() - 1);
    if (!isLocalPath(folder)) return false;
    let files;
    try {
      files = readdirSync(folder, { withFileTypes: true });
    } catch {
      continue;
    }
    const names = files
      .filter((entry) => entry.isFile() && matchesThread(entry.name, threadId))
      .map((entry) => entry.name)
      .sort().reverse();
    for (const name of names) {
      const candidate = join(folder, name);
      if (transcriptPath && toNamespacedPath(candidate) === toNamespacedPath(transcriptPath)) {
        continue;
      }
      if (transcriptShowsTerminalTurn(candidate, lease)) return true;
      if (--remaining === 0) return false;
    }
  }
  return false;
}

function transcriptShowsTerminalTurn(transcriptPath, lease) {
  let descriptor;
  try {
    descriptor = openSync(transcriptPath, "r");
    const stats = fstatSync(descriptor);
    if (!stats.isFile() || !Number.isSafeInteger(stats.size) || stats.size < 1) {
      return false;
    }

    const start = Math.max(0, stats.size - TRANSCRIPT_TAIL_LIMIT_BYTES);
    const buffer = Buffer.alloc(stats.size - start);
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const count = readSync(
        descriptor,
        buffer,
        bytesRead,
        buffer.length - bytesRead,
        start + bytesRead,
      );
      if (count === 0) break;
      bytesRead += count;
    }

    let tail = buffer.subarray(0, bytesRead).toString("utf8");
    if (start > 0) {
      const firstLineEnd = tail.indexOf("\n");
      if (firstLineEnd < 0) return false;
      tail = tail.slice(firstLineEnd + 1);
    }
    if (!tail.endsWith("\n")) return false;

    let finished = false;
    for (const line of tail.slice(0, -1).split(/\r?\n/u)) {
      if (!line.trim()) return false;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        return false;
      }
      if (!record || typeof record !== "object" || Array.isArray(record)) {
        return false;
      }
      const event = record.payload;
      if (record.type !== "event_msg" || event?.turn_id !== lease.turnId) continue;
      // A normal completion needs both the exact Stop and a durable end
      // record. The host can omit Stop when the user interrupts the turn.
      if (event.type === "turn_aborted" && event.reason === "interrupted") {
        finished = true;
      } else if (
        event.type === "task_complete" &&
        lease.stopSeenAtMs !== null &&
        Number.isSafeInteger(event.completed_at) &&
        event.completed_at > 0
      ) {
        finished = true;
      }
    }
    return finished;
  } catch {
    return false;
  } finally {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor);
      } catch {
        // Recovery evidence is optional and remains fail-closed.
      }
    }
  }
}

function isTranscriptPathForThread(transcriptPath, threadId) {
  return isLocalPath(transcriptPath) && matchesThread(basename(transcriptPath), threadId);
}

function isLocalPath(transcriptPath) {
  if (!transcriptPath || !isAbsolute(transcriptPath)) return false;
  if (process.platform === "win32") {
    // Windows Codex can pass a canonical \\?\C:\... path. Only allow
    // ordinary drive paths and their local-drive verbatim equivalents.
    const drivePath = transcriptPath.startsWith("\\\\?\\")
      ? transcriptPath.slice(4)
      : transcriptPath;
    if (!/^[A-Za-z]:[\\/][^:\0]+$/u.test(drivePath)) return false;
  }
  return true;
}

function matchesThread(name, threadId) {
  return ROLLOUT_NAME.exec(name)?.[1] === threadId;
}
