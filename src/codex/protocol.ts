export type JsonObject = Record<string, unknown>;

export type CodexOutcomeUnknownReason = "eof" | "timeout";

export class AppServerRpcError extends Error {
  readonly code: number | undefined;

  constructor(code: number | undefined, message: string) {
    super(`${message} (code=${code ?? "unknown"})`);
    this.name = "AppServerRpcError";
    this.code = code;
  }
}

export function isThreadWriterConflict(error: unknown, threadId?: string): boolean {
  if (!(error instanceof AppServerRpcError) ||
      (error.code !== -32600 && error.code !== -32603)) return false;
  const match = /\bthread ([a-z0-9-]+) already has an active writer\b/iu.exec(error.message);
  return match !== null && (threadId === undefined || match[1] === threadId);
}

export class CodexOutcomeUnknownError extends Error {
  readonly kind = "outcome-unknown";
  readonly method: string;
  readonly reason: CodexOutcomeUnknownReason;

  constructor(method: string, reason: CodexOutcomeUnknownReason) {
    super(`${method} outcome is unknown after ${reason}`);
    this.name = "CodexOutcomeUnknownError";
    this.method = method;
    this.reason = reason;
  }
}

export type AppServerCommand = readonly [string, ...string[]];

export type AppServerEvent = {
  id?: number | string;
  method: string;
  params: JsonObject;
};

export type AppServerEventListener = (event: AppServerEvent) => void;

export type ThreadListResult = JsonObject & {
  data: unknown[];
  nextCursor: string | null;
};

export type ProjectListResult = {
  data: unknown[];
  nextCursor: string | null;
};

export type ThreadPermissionSettings = {
  approvalPolicy?: "never" | "on-request";
  approvalsReviewer?: "auto_review" | "user";
  permissions?: ":danger-full-access" | ":read-only" | ":workspace";
};

export type ModelSummary = JsonObject & {
  defaultReasoningEffort: string;
  displayName: string;
  hidden: boolean;
  id: string;
  model: string;
  supportedReasoningEfforts: Array<
    JsonObject & { description: string; reasoningEffort: string }
  >;
};

export type ModelListResult = JsonObject & {
  data: ModelSummary[];
  nextCursor: string | null;
  refreshFailed?: boolean;
};

export type CodexThread = JsonObject & { id: string };
export type CodexTurn = JsonObject & { id: string };

export type ThreadReadResult = JsonObject & { thread: CodexThread };
export type ThreadArchiveResult = JsonObject & { thread: CodexThread };
export type ThreadResumeResult = JsonObject & {
  activePermissionProfile?: JsonObject & { id: string };
  approvalPolicy?: unknown;
  approvalsReviewer?: unknown;
  thread: CodexThread;
};
export type ThreadStartResult = ThreadResumeResult;
export type ThreadUnarchiveResult = JsonObject & { thread: CodexThread };

export type TurnStartResult = JsonObject & { turn: CodexTurn };
