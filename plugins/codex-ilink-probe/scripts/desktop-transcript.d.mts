import type { DatabaseSync } from "node:sqlite";

export function hasInterruptedDesktopObservation(
  transcriptPath: string | null,
  observation: { threadId: string; turnId: string; createdAtMs: number },
): boolean;

export function findFinishedDesktopLease(
  database: DatabaseSync,
  threadId: string,
  nextTurnId: string | null,
  transcriptPath: string | null,
): {
  operationId: string;
  turnId: string;
  createdAtMs: number;
  stopSeenAtMs: number | null;
} | null;
