import type { TurnSubmission } from "../codex/codex-runtime.ts";

export type DesktopQueuePort = {
  queueTurn(input: TurnSubmission): Promise<void>;
  findQueuedTurn(threadId: string, clientUserMessageId: string): Promise<string | null>;
  deleteQueuedTurn(threadId: string, queuedSubmissionId: string): Promise<boolean>;
};

const CLIENT_PREFIX = "codex-ilink:desktop:";

export function desktopQueueClientId(operationId: string): string {
  return CLIENT_PREFIX + operationId;
}

// The queue item ID, the persisted user-message ID and the turn ID are
// different. Only this client ID survives the handoff to another process.
export function desktopQueueOperationId(turn: Record<string, unknown>): string | undefined {
  if (!Array.isArray(turn.items)) return;
  for (const item of turn.items) {
    if (item?.type !== "userMessage" || typeof item.clientId !== "string") continue;
    if (item.clientId.startsWith(CLIENT_PREFIX)) return item.clientId.slice(CLIENT_PREFIX.length);
  }
}

export async function canQueueOnDesktop(
  codex: Partial<DesktopQueuePort>,
  threadId: string,
  operationId: string,
): Promise<boolean> {
  if (!codex.queueTurn || !codex.findQueuedTurn || !codex.deleteQueuedTurn) return false;
  try {
    // A read-only probe keeps older app servers on the bounded resume path.
    return await codex.findQueuedTurn(threadId, desktopQueueClientId(operationId)) === null;
  } catch {
    return false;
  }
}
