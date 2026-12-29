import { hasInterruptedDesktopObservation } from "../../plugins/codex-ilink-probe/scripts/desktop-transcript.mjs";
import type { SqliteState } from "./sqlite-state.ts";

export function findThreadTurn(thread: Record<string, unknown>, turnId: string) {
  const turns: unknown[] = Array.isArray(thread.turns) ? thread.turns : [];
  return turns.find((turn): turn is Record<string, unknown> =>
    !!turn && typeof turn === "object" && !Array.isArray(turn) &&
    "id" in turn && turn.id === turnId,
  );
}

export function isTerminalTurnStatus(value: unknown): boolean {
  return value === "completed" || value === "failed" || value === "interrupted";
}

/** Reconcile only observations. This code cannot transfer or release leases. */
export class DesktopRecovery {
  #afterThread = "";

  async reconcile(
    state: SqliteState,
    read: (threadId: string) => Promise<Record<string, unknown>>,
    now: () => number,
  ): Promise<boolean> {
    const blocked = state.listBlockedDesktopObservations(this.#afterThread, 4);
    this.#afterThread = blocked.at(-1)?.threadId ?? "";
    let released = false;
    for (const observation of [...blocked, ...state.listStoppedDesktopTurnObservations()]) {
      let thread: Record<string, unknown> | undefined;
      try {
        thread = await read(observation.threadId);
      } catch {
        // An interrupted turn can be absent from the current history branch.
      }
      if (thread?.id !== undefined && thread.id !== observation.threadId) continue;
      const turn = thread && findThreadTurn(thread, observation.turnId);
      if (observation.stopSeenAtMs !== null) {
        if (isTerminalTurnStatus(turn?.status) && state.releaseStoppedDesktopTurnObservation(observation)) {
          released = true;
        }
        continue;
      }
      if (turn && !isTerminalTurnStatus(turn.status)) continue;
      const path = typeof thread?.path === "string" ? thread.path : null;
      if (hasInterruptedDesktopObservation(path, observation) &&
          state.releaseInterruptedObservation(observation, now())) {
        released = true;
      }
    }
    return released;
  }
}
