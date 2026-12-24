import { randomBytes } from "node:crypto";
import { win32 } from "node:path";

import {
  type AtomicControlIntent,
  COMMAND_HELP,
  looksLikeControlRequest,
  parseInboundText,
  routedControlIntent,
} from "./commands.ts";
import {
  ApprovalCoordinator,
  type PendingApproval,
} from "./approval-coordinator.ts";
import { BridgeInbox, inboundReplyClientId, type InboundMediaPort } from "./inbox.ts";
import {
  inboundFailureText,
  serializeDurableTurnInput,
  type DurableTurnInput,
} from "./turn-input.ts";
import type { TurnSubmission } from "../codex/codex-runtime.ts";
import { canQueueOnDesktop, desktopQueueOperationId, type DesktopQueuePort } from "./desktop-queue.ts";
import {
  SqliteState,
  OutboundAttachmentIntentError,
  isDesktopQueueDispatch,
  type DispatchIntent,
  type OutboundAttachmentIntent,
  type OutboxItem,
  type PendingOutboxInput,
} from "./sqlite-state.ts";
import {
  extractWechatLocalFileReferences,
  formatWechatFinalReply,
} from "./wechat-output.ts";
import {
  parseOutboundPayload,
  outboundMediaDirectory,
  removeOutboundMediaSnapshot,
  serializeOutboundPayload,
  stageOutboundMedia,
  stagedOutboundMedia,
} from "../media/outbound-media.ts";
import {
  dispatchOutboxItem,
  type OutboxILinkSender,
} from "./outbox-delivery.ts";
import {
  CODEX_OUTCOME_UNKNOWN_TEXT,
  TurnScheduler,
} from "./turn-scheduler.ts";
import { routeInboundText } from "../domain/route-inbound.ts";
import {
  SqliteTurnLeaseStore,
} from "../coordination/turn-lease.ts";
import {
  buildThreadPreview,
  findThreadTitle,
  listActiveThreads,
  paginateThreads,
  type ThreadPreview,
} from "./thread-catalog.ts";
import type {
  ILinkSession,
  WireWeixinMessage,
} from "../ilink/protocol.ts";
import {
  CodexOutcomeUnknownError,
  isThreadWriterConflict,
  type ThreadPermissionSettings,
} from "../codex/protocol.ts";
import type { SendTypingInput } from "../ilink/ilink-client.ts";

export type ILinkSender = OutboxILinkSender & {
  sendTyping?(input: SendTypingInput): Promise<boolean>;
};

export type BridgeEngineOptions = {
  bridgeInstanceId?: string;
  codex?: CodexTurnStarter;
  ilink: ILinkSender;
  inboxDirectory?: string;
  leases?: SqliteTurnLeaseStore;
  mainThreadId?: string;
  newId: () => string;
  newThreadPermissions?: () => ThreadPermissionSettings;
  now: () => number;
  wakeOutbox?: () => void;
  listProjects?: () =>
    | Promise<readonly ProjectNavigationEntry[]>
    | readonly ProjectNavigationEntry[];
  media?: InboundMediaPort;
  session: ILinkSession;
  slowTurnNoticeAfterMs?: number;
  state: SqliteState;
};

export type { InboundMediaPort } from "./inbox.ts";

export type ProjectNavigationEntry = {
  cwd: string;
  id?: string;
  name: string;
  roots?: readonly string[];
};

type ControlReplyResult = {
  ok: boolean;
  reply: string | null;
};

class ControlCommandRejected extends Error {
  readonly reply: string;

  constructor(reply: string) {
    super(reply);
    this.name = "ControlCommandRejected";
    this.reply = reply;
  }
}

export type CodexTurnStarter = Partial<DesktopQueuePort> & {
  archiveThread?(threadId: string): Promise<Record<string, unknown>>;
  classifyControlIntent?(input: {
    cwd: string;
    text: string;
  }): Promise<unknown>;
  compactThread?(threadId: string): Promise<Record<string, unknown>>;
  ensureThread?(threadId: string): Promise<void>;
  listModels?(input?: { cursor?: string | null }): Promise<{
    data: ModelCatalogEntry[];
    nextCursor: string | null;
    refreshFailed?: boolean;
  }>;
  listThreads?(input: {
    archived: boolean;
    cursor?: string;
  }): Promise<{ data: unknown[]; nextCursor: string | null }>;
  readThread?(input: {
    includeTurns: boolean;
    threadId: string;
  }): Promise<{ thread: Record<string, unknown> }>;
  isServerRequestLive?(id: number | string): boolean;
  interruptTurn?(input: {
    threadId: string;
    turnId: string;
  }): Promise<Record<string, unknown>>;
  respondToServerRequest?(
    id: number | string,
    result: Record<string, unknown>,
  ): boolean | void;
  resumeThread?(threadId: string): Promise<Record<string, unknown>>;
  setThreadName?(input: {
    name: string;
    threadId: string;
  }): Promise<Record<string, unknown>>;
  startThread?(
    cwd: string,
    permissions?: ThreadPermissionSettings,
  ): Promise<Record<string, unknown> & {
    thread: { id: string } & Record<string, unknown>;
  }>;
  updateThreadModelSettings?(
    threadId: string,
    settings: { effort?: string; model?: string },
  ): Promise<Record<string, unknown>>;
  unarchiveThread?(threadId: string): Promise<Record<string, unknown>>;
  unsubscribeThread?(threadId: string): Promise<void>;
  startTurn(input: TurnSubmission): Promise<{ turn: { id: string } }>;
};

export type CodexEvent = {
  id?: number | string;
  method: string;
  params: Record<string, unknown>;
};

type CodexTurnFailure = {
  category: "network" | "other";
  httpStatusCode: number | undefined;
};

type ModelCatalogEntry = {
  defaultReasoningEffort: string;
  displayName: string;
  hidden: boolean;
  id: string;
  model: string;
  supportedReasoningEfforts: Array<{
    description: string;
    reasoningEffort: string;
  }>;
};

const MAX_REMEMBERED_CODEX_FAILURES = 256;
const MODEL_REFRESH_WARNING = "模型刷新失败，以下选项可能已过期。请稍后再发 model。";
const BATCH_APPROVAL_CONFIRMATION_MS = 2 * 60 * 1_000;
const DEFAULT_SLOW_TURN_NOTICE_AFTER_MS = 2 * 60 * 1_000;
const TYPING_KEEPALIVE_INTERVAL_MS = 5_000;
const CODEX_EMPTY_REPLY_TEXT =
  "❌ Codex 未生成回复，可能发生网络或系统错误。请稍后重试；详情请在 Codex Desktop 查看。";
const CODEX_SLOW_TURN_TEXT =
  "⏳ Codex 任务仍在执行，已长时间没有结束；可能正在等待工具、审批或网络。任务未被取消，可用 st 查看或用 stop 停止。";
const LEGACY_ATTACHMENT_REJECTED_TEXT =
  "⚠️ 旧版附件记录未通过当前安全校验，未发送本机文件；请在新的 iLink 任务中重新发送。";

export class BridgeEngine {
  readonly #approvals: ApprovalCoordinator | undefined;
  readonly #ilink: ILinkSender;
  readonly #wakeOutbox: (() => void) | undefined;
  readonly #inboxDirectory: string | undefined;
  readonly #bridgeInstanceId: string | undefined;
  readonly #codex: CodexTurnStarter | undefined;
  readonly #leases: SqliteTurnLeaseStore | undefined;
  #mainThreadId: string | undefined;
  readonly #outboundDirectory: string | undefined;
  readonly #inbox: BridgeInbox;
  readonly #listProjects: BridgeEngineOptions["listProjects"];
  readonly #newId: () => string;
  readonly #newThreadPermissions: BridgeEngineOptions["newThreadPermissions"];
  readonly #now: () => number;
  readonly #session: ILinkSession;
  readonly #shutdown = new AbortController();
  readonly #slowTurnNoticeAfterMs: number;
  readonly #state: SqliteState;
  readonly #scheduler: TurnScheduler | undefined;
  readonly #turnFailures = new Map<string, CodexTurnFailure>();
  readonly #userStoppedTurns = new Set<string>();
  readonly #clearOperations = new Map<string, string>();
  readonly #compactOperations = new Map<
    string,
    {
      contextToken: string;
      operationId: string;
      unknownReason: "eof" | "timeout" | null;
    }
  >();
  readonly #typingTurns = new Set<string>();
  #modelMenu: { threadId: string; models: string[] } | undefined;
  #effortMenu: { threadId: string; model: string; efforts: string[] } | undefined;
  #batchApprovalConfirmation:
    | {
        approved: boolean;
        codes: readonly string[];
        confirmationCode: string;
        expiresAtMs: number;
        preview: string;
      }
    | undefined;
  readonly #usedBatchApprovalConfirmationCodes = new Set<string>();
  #closing = false;
  #ilinkHealthy = true;
  #reconcilePromise: Promise<void> | undefined;
  #typingContextToken: string | undefined;
  #typingKeepalive: ReturnType<typeof setInterval> | undefined;
  #pendingTyping:
    | { contextToken: string; status: "cancel" | "typing" }
    | undefined;
  #typingPumpRunning = false;

  constructor(options: BridgeEngineOptions) {
    this.#bridgeInstanceId = options.bridgeInstanceId;
    this.#codex = options.codex;
    this.#ilink = options.ilink;
    this.#wakeOutbox = options.wakeOutbox;
    this.#inboxDirectory = options.inboxDirectory;
    this.#leases = options.leases;
    this.#mainThreadId = options.mainThreadId;
    this.#outboundDirectory = options.inboxDirectory
      ? outboundMediaDirectory(options.inboxDirectory)
      : undefined;
    this.#inbox = new BridgeInbox(options);
    this.#listProjects = options.listProjects;
    this.#newId = options.newId;
    this.#newThreadPermissions = options.newThreadPermissions;
    this.#now = options.now;
    this.#session = options.session;
    this.#slowTurnNoticeAfterMs =
      options.slowTurnNoticeAfterMs ?? DEFAULT_SLOW_TURN_NOTICE_AFTER_MS;
    if (
      !Number.isFinite(this.#slowTurnNoticeAfterMs) ||
      this.#slowTurnNoticeAfterMs < 0
    ) {
      throw new Error("E_SLOW_TURN_NOTICE_AFTER_INVALID");
    }
    this.#state = options.state;
    if (options.codex && options.leases && options.bridgeInstanceId) {
      this.#scheduler = new TurnScheduler({
        beginTyping: (turnId, token) => this.#beginTyping(turnId, token),
        bridgeInstanceId: options.bridgeInstanceId,
        cleanupMedia: (key) => this.#inbox.cleanupMedia(key),
        codex: options.codex,
        ensureThread: (threadId) => this.#ensureThread(threadId),
        isClosing: () => this.#closing,
        leases: options.leases,
        newId: options.newId,
        now: options.now,
        persistUnknownDiagnostic: (token, id, text) =>
          this.#persistUnknownDiagnostic(token, id, text),
        send: (token, text, id) => this.#send(token, text, id),
        session: options.session,
        state: options.state,
      });
    }
    const isLive = options.codex?.isServerRequestLive?.bind(options.codex);
    const respond = options.codex?.respondToServerRequest?.bind(options.codex);
    this.#approvals = respond
      ? new ApprovalCoordinator({
          notify: async (text, clientId) => {
            const contextToken = this.#state.getILinkState(
              this.#session.botId,
            )?.contextToken;
            if (!contextToken) throw new Error("E_ILINK_CONTEXT_MISSING");
            // ApprovalCoordinator owns the deadline and retries. Never replay
            // a live approval through the ordinary durable sender.
            await this.#deliverText(clientId, contextToken, text);
          },
          ...(isLive ? { isLive } : {}),
          now: this.#now,
          onExpired: (approval, reason) => {
            const contextToken =
              this.#state.getDispatchIntentByTurnId(approval.turnId)
                ?.contextToken ??
              this.#state.getILinkState(this.#session.botId)?.contextToken;
            if (!contextToken) return;
            const text =
              reason === "request-lost"
                ? "⚠️ 审批已失效，受限操作未执行；请重新发送操作。"
                : approval.deliveryStatus === "retrying"
                  ? "🌐 审批因微信网络异常未送达且已超时，受限操作未执行；请重新发送操作。"
                  : "⌛ 审批已超时，受限操作未执行；请重新发送操作。";
            void this.#send(
              contextToken,
              text,
              `codex-ilink:approval:${approval.turnId}:${approval.code}:expired`,
            ).catch(() => undefined);
          },
          respond,
        })
      : undefined;
  }

  async ingestBatch(input: {
    beforeAcceptedMessage?: () => Promise<void>;
    cursor: string;
    messages: readonly WireWeixinMessage[];
  }): Promise<{ accepted: number; sent: number }> {
    const accepted = await this.acceptBatch(input);
    const sent = await this.drainInbox(input.beforeAcceptedMessage);
    return { accepted, sent };
  }

  async acceptBatch(input: {
    cursor: string;
    messages: readonly WireWeixinMessage[];
  }, signal?: AbortSignal): Promise<number> {
    return this.#inbox.acceptBatch(input, signal
      ? AbortSignal.any([signal, this.#shutdown.signal])
      : this.#shutdown.signal);
  }

  async ingestCodexEvent(event: CodexEvent): Promise<boolean> {
    if (event.method === "error") {
      const threadId = stringField(event.params, "threadId");
      const turnId = stringField(event.params, "turnId");
      const error = objectField(event.params, "error");
      if (!threadId || !turnId || !error || event.params.willRetry !== false) {
        return false;
      }
      this.#turnFailures.set(
        turnFailureKey(threadId, turnId),
        sanitizeCodexTurnFailure(error),
      );
      if (this.#turnFailures.size > MAX_REMEMBERED_CODEX_FAILURES) {
        const oldest = this.#turnFailures.keys().next().value;
        if (oldest !== undefined) this.#turnFailures.delete(oldest);
      }
      return true;
    }
    if (event.method === "item/tool/call") {
      return await this.#handleSendFileCall(event);
    }
    if (this.#approvals && (await this.#approvals.ingest(event))) return true;
    if (event.method === "item/started") {
      const threadId = stringField(event.params, "threadId");
      const turnId = stringField(event.params, "turnId");
      const item = objectField(event.params, "item");
      const operation = threadId
        ? this.#compactOperation(threadId)
        : undefined;
      if (
        !threadId ||
        !turnId ||
        stringField(item, "type") !== "contextCompaction" ||
        !operation ||
        !this.#leases
      ) {
        return false;
      }
      return this.#leases.claimBridgeTurn({
        instanceId: this.#bridgeInstanceId ?? "",
        threadId,
        turnId,
      });
    }
    if (event.method !== "turn/completed") return false;
    const threadId = stringField(event.params, "threadId");
    const turn = objectField(event.params, "turn");
    const turnId = stringField(turn, "id") ?? stringField(event.params, "turnId");
    const compactOperation = threadId
      ? this.#compactOperation(threadId)
      : undefined;
    if (threadId && turnId && compactOperation && this.#leases) {
      const lease = this.#leases.getLease(threadId);
      if (
        !lease ||
        lease.owner !== "bridge" ||
        lease.instanceId !== this.#bridgeInstanceId ||
        lease.operationId !== compactOperation.operationId ||
        lease.turnId !== turnId ||
        !this.#leases.release(lease)
      ) {
        return false;
      }
      this.#compactOperations.delete(threadId);
      this.#turnFailures.delete(turnFailureKey(threadId, turnId));
      const completionStatus = turn ? stringField(turn, "status") : null;
      try {
        await this.#notifyCompactCompletion(
          compactOperation.contextToken,
          turnId,
          completionStatus ?? null,
        );
      } finally {
        await this.scheduleQueuedTurns();
      }
      return true;
    }
    if (
      !threadId ||
      !turnId ||
      !this.#codex?.readThread ||
      !this.#leases
    ) {
      return false;
    }

    const dispatch = this.#state.getDispatchIntentByTurnId(turnId);
    if (!dispatch || dispatch.status !== "accepted" || dispatch.threadId !== threadId) {
      return false;
    }
    const stoppedTurnKey = turnFailureKey(threadId, turnId);
    const existingFinalOutbox = this.#finalReplyOutbox(turnId);
    if (
      dispatch.completedAtMs !== null &&
      existingFinalOutbox.length > 0 &&
      existingFinalOutbox.every(({ status }) => status === "confirmed")
    ) {
      await this.#inbox.cleanupMedia(dispatch.dedupeKey);
      this.#turnFailures.delete(turnFailureKey(threadId, turnId));
      this.#userStoppedTurns.delete(stoppedTurnKey);
      await this.scheduleQueuedTurns();
      this.#finishTyping(turnId);
      return true;
    }

    const mustPersistFinal =
      existingFinalOutbox.length === 0 || dispatch.completedAtMs === null;
    const completionStatus = turn ? stringField(turn, "status") : null;
    const completionError = turn ? objectField(turn, "error") : undefined;
    const rememberedFailure = this.#turnFailures.get(
      turnFailureKey(threadId, turnId),
    );
    const preliminaryFailureText = mustPersistFinal
      ? formatCodexTurnFailure(
          completionStatus,
          completionError,
          rememberedFailure,
        )
      : null;
    const knownLease =
      dispatch.completedAtMs === null ? this.#leases.getLease(threadId) : null;
    const exactDispatchLease =
      knownLease?.owner === "bridge" &&
      knownLease.operationId === dispatch.operationId &&
      knownLease.turnId === turnId
        ? knownLease
        : null;
    const needsThreadForLeaseRelease =
      dispatch.completedAtMs === null && exactDispatchLease === null;
    const readThread =
      mustPersistFinal &&
      (!preliminaryFailureText ||
        needsThreadForLeaseRelease ||
        completionStatus === null)
        ? (await this.#codex.readThread({ includeTurns: true, threadId })).thread
        : null;
    const persistedTurn = readThread
      ? findThreadTurn(readThread, turnId)
      : undefined;
    const effectiveCompletionStatus =
      completionStatus ??
      (persistedTurn ? stringField(persistedTurn, "status") : null);
    const suppressInterruptedFinal =
      effectiveCompletionStatus === "interrupted" &&
      this.#userStoppedTurns.has(stoppedTurnKey);
    const failureText = mustPersistFinal
      ? formatCodexTurnFailure(
          effectiveCompletionStatus,
          completionError ??
            (persistedTurn ? objectField(persistedTurn, "error") : undefined),
          rememberedFailure,
        )
      : null;
    const contextToken =
      existingFinalOutbox[0]?.contextToken ||
      dispatch.contextToken ||
      this.#state.getILinkState(this.#session.botId)?.contextToken;
    const attachmentIntents = mustPersistFinal
      ? this.#state.listOutboundAttachmentIntents(turnId)
      : [];
    const finalOutboxInput =
      mustPersistFinal && contextToken && !suppressInterruptedFinal
        ? this.#finalReplyInput(
            contextToken,
            failureText ??
              finalAgentText(readThread ?? {}, turnId) ??
              CODEX_EMPTY_REPLY_TEXT,
            turnId,
            failureText === null && effectiveCompletionStatus === "completed"
              ? attachmentIntents
              : [],
          )
        : null;
    if (dispatch.completedAtMs === null) {
      if (exactDispatchLease) {
        if (!this.#leases.release(exactDispatchLease)) {
          return false;
        }
      } else {
        const persistedDispatchTurn = readThread
          ? findThreadTurn(readThread, turnId)
          : undefined;
        if (
          !readThread ||
          !isExplicitlyIdleThread(readThread) ||
          !isTerminalTurnStatus(persistedDispatchTurn?.status)
        ) {
          return false;
        }
        if (knownLease) {
          const persistedLeaseTurn = knownLease.turnId
            ? findThreadTurn(readThread, knownLease.turnId)
            : undefined;
          if (
            !this.#leases.isHeldBy(knownLease) ||
            !isTerminalTurnStatus(persistedLeaseTurn?.status)
          ) {
            return false;
          }
        } else if (this.#leases.getLease(threadId) !== null) {
          return false;
        }
      }
      if (!contextToken) return false;
    }
    let finalOutbox = existingFinalOutbox;
    if (finalOutboxInput) {
      finalOutbox = this.#state.completeDispatchWithOutbox({
        completedAtMs: this.#now(),
        operationId: dispatch.operationId,
        outbox: finalOutboxInput,
        turnId,
      }).outbox;
    } else if (dispatch.completedAtMs === null) {
      this.#state.markDispatchCompleted(dispatch.operationId, turnId, this.#now());
    }
    if (
      this.#codex.unsubscribeThread &&
      !this.#threadHasPendingWork(threadId)
    ) {
      void this.#codex.unsubscribeThread(threadId).catch(() => undefined);
    }
    this.#removeDetachedAttachmentSnapshots(attachmentIntents, finalOutbox);
    await this.#inbox.cleanupMedia(dispatch.dedupeKey);
    this.#turnFailures.delete(turnFailureKey(threadId, turnId));
    this.#userStoppedTurns.delete(stoppedTurnKey);
    try {
      await this.#sendFinalOutbox(finalOutbox);
    } finally {
      try {
        await this.scheduleQueuedTurns();
      } finally {
        this.#finishTyping(turnId);
      }
    }
    return true;
  }

  async requestDesktopApproval(input: {
    requestId: string;
    requestFingerprint: string;
    signal: AbortSignal;
    summary: string;
    threadId: string;
    toolName: string | null;
    turnId: string;
  }): Promise<"allow" | "deny" | "passthrough"> {
    if (this.#closing) return "deny";
    const approvals = this.#approvals;
    if (!approvals || input.signal.aborted) return "passthrough";

    let settled = false;
    let resolveDecision!: (decision: "allow" | "deny" | "passthrough") => void;
    const decision = new Promise<"allow" | "deny" | "passthrough">(
      (resolve) => {
        resolveDecision = resolve;
      },
    );
    const finish = (behavior: "allow" | "deny" | "passthrough"): boolean => {
      if (settled) return false;
      settled = true;
      resolveDecision(behavior);
      return true;
    };
    const abort = () => {
      approvals.expire();
      finish("passthrough");
    };
    input.signal.addEventListener("abort", abort, { once: true });

    const method =
      input.toolName?.toLowerCase() === "apply_patch"
        ? "item/fileChange/requestApproval"
        : "item/commandExecution/requestApproval";
    void approvals.ingestCallback({
      isLive: () => !settled && !input.signal.aborted,
      method,
      params: {
        command: input.summary,
        itemId: input.requestId,
        requestFingerprint: input.requestFingerprint,
        threadId: input.threadId,
        turnId: input.turnId,
      },
      respond: (approved) => finish(approved ? "allow" : "deny"),
    }).then(
      (ingested) => {
        if (!ingested) finish("passthrough");
      },
      () => finish("passthrough"),
    );

    try {
      return await decision;
    } finally {
      input.signal.removeEventListener("abort", abort);
    }
  }

  async #handleSendFileCall(event: CodexEvent): Promise<boolean> {
    if (stringField(event.params, "tool") !== "send_file") return false;
    const respond = this.#codex?.respondToServerRequest;
    if (event.id === undefined || !respond) return false;
    const failure = (text: string): boolean =>
      respond.call(this.#codex, event.id!, {
        contentItems: [{ text, type: "inputText" }],
        success: false,
      }) !== false;
    const success = (): boolean =>
      respond.call(this.#codex, event.id!, {
        contentItems: [
          {
            text: "附件已登记，将随最终回复发送；不要再输出本地路径。",
            type: "inputText",
          },
        ],
        success: true,
      }) !== false;
    const threadId = stringField(event.params, "threadId");
    const turnId = stringField(event.params, "turnId");
    const callId = stringField(event.params, "callId");
    const argumentsValue = objectField(event.params, "arguments");
    const path = argumentsValue
      ? stringField(argumentsValue, "path")
      : undefined;
    if (
      !threadId ||
      !turnId ||
      !callId ||
      event.params.namespace !== null ||
      !argumentsValue ||
      Object.keys(argumentsValue).length !== 1 ||
      !path
    ) {
      return failure(
        "参数无效：path 必须是要发送的本机 Windows 绝对文件路径。",
      );
    }
    const dispatch = this.#state.getDispatchIntentByTurnId(turnId);
    if (
      !dispatch ||
      dispatch.status !== "accepted" ||
      dispatch.completedAtMs !== null ||
      dispatch.threadId !== threadId ||
      !this.#leases?.isHeldBy({
        instanceId: this.#bridgeInstanceId ?? "",
        operationId: dispatch.operationId,
        owner: "bridge",
        threadId,
        turnId,
      })
    ) {
      return failure("当前回合不属于微信入口，不能登记附件。");
    }
    if (!this.#outboundDirectory) {
      return failure("附件未登记：无法确认当前任务工作区。");
    }
    const existing = this.#state
      .listOutboundAttachmentIntents(turnId)
      .find((attachment) => attachment.callId === callId);
    if (existing) {
      if (existing.snapshotProvenance !== "staged-v1") {
        return failure("附件未登记：旧版附件记录不再受信任，请重新调用。");
      }
      try {
        stagedOutboundMedia({
          exportRoot: this.#outboundDirectory,
          label: existing.name,
          path: existing.path,
        });
        return success();
      } catch {
        return failure("附件未登记：旧版附件记录不再受信任，请重新调用。");
      }
    }
    if (!this.#codex?.readThread) {
      return failure("附件未登记：无法确认当前任务工作区。");
    }
    let workspaceRoot: string | undefined;
    try {
      const current = await this.#codex.readThread({
        includeTurns: false,
        threadId,
      });
      workspaceRoot = stringField(current.thread, "cwd");
    } catch {
      return failure("附件未登记：无法确认当前任务工作区。");
    }
    if (!workspaceRoot) {
      return failure("附件未登记：无法确认当前任务工作区。");
    }
    let media: ReturnType<typeof stageOutboundMedia> | undefined;
    try {
      media = stageOutboundMedia({
        exportRoot: this.#outboundDirectory,
        label: win32.basename(path.trim()),
        path,
        workspaceRoot,
      });
      this.#state.registerOutboundAttachmentIntent({
        callId,
        createdAtMs: this.#now(),
        kind: media.kind,
        name: media.name,
        operationId: dispatch.operationId,
        path: media.path,
        threadId,
        turnId,
      });
    } catch (error) {
      if (media) {
        removeOutboundMediaSnapshot(media.path, this.#outboundDirectory);
      }
      if (
        error instanceof OutboundAttachmentIntentError &&
        error.code === "TOO_MANY_ATTACHMENTS"
      ) {
        return failure("单次回复最多发送 2 个附件。");
      }
      if (
        error instanceof OutboundAttachmentIntentError &&
        error.code === "CALL_ID_COLLISION"
      ) {
        return failure("附件调用冲突，请重新调用。");
      }
      return failure(`附件未登记：${outboundMediaFailureText(error)}。`);
    }
    return success();
  }

  close(): void {
    this.beginShutdown();
    if (!this.#shutdown.signal.aborted) {
      this.#shutdown.abort(new Error("E_BRIDGE_CLOSING"));
    }
    this.#batchApprovalConfirmation = undefined;
    this.#approvals?.close();
  }

  beginShutdown(): void {
    if (this.#closing) return;
    this.#closing = true;
    this.#finishAllTyping();
  }

  /** Startup only. Never reclassify a live submission on a periodic pass. */
  async restorePendingWork(): Promise<void> {
    this.#state.markPendingDispatchesUnknown(this.#now());
    await this.#persistRecoveredUnknownDiagnostics();
    this.#restoreTyping();
  }

  async recoverPendingWork(): Promise<void> {
    await this.restorePendingWork();
    await this.reconcilePendingWork();
    await this.drainInbox();
    await this.scheduleQueuedTurns();
  }

  /** Both startup and live delivery consume the same persisted FIFO. */
  async drainInbox(beforeMessage?: () => Promise<void>): Promise<number> {
    let sent = 0;
    for (const inbound of this.#inbox.pending()) {
      if (this.#closing) break;
      await beforeMessage?.();
      if (this.#closing) break;
      const decoded = this.#inbox.decode(inbound);
      if (!decoded) continue;
      const { contextToken, messageId } = inbound;
      if ("failure" in decoded) {
        this.#batchApprovalConfirmation = undefined;
        await this.#send(
          contextToken,
          inboundFailureText(decoded.failure),
          inboundReplyClientId(this.#session.botId, messageId),
        );
        this.#inbox.claim(messageId);
        await this.#inbox.cleanupMedia(this.#inbox.dedupeKey(messageId));
        sent += 1;
        continue;
      }
      sent += await this.#processAcceptedTurn({ contextToken, messageId, ...decoded });
    }
    return sent;
  }

  async scheduleQueuedTurns(): Promise<void> {
    await this.#scheduler?.drain();
  }

  async reconcilePendingWork(): Promise<void> {
    if (this.#reconcilePromise) return this.#reconcilePromise;
    const pending = (async () => {
      await this.#notifyExpiredBinding();
      await this.#reconcileDispatchLeases();
    })();
    this.#reconcilePromise = pending;
    try {
      await pending;
    } finally {
      if (this.#reconcilePromise === pending) this.#reconcilePromise = undefined;
    }
  }

  async #notifyExpiredBinding(): Promise<void> {
    const nowMs = this.#now();
    const binding = this.#state.getExpiredBindingForReminder(nowMs);
    if (!binding) return;
    const contextToken = this.#state.getILinkState(
      this.#session.botId,
    )?.contextToken;
    if (!contextToken) return;

    let title = binding.threadId;
    if (this.#codex?.readThread) {
      try {
        const read = await this.#codex.readThread({
          includeTurns: true,
          threadId: binding.threadId,
        });
        title =
          stringField(read.thread, "name") ??
          stringField(read.thread, "title") ??
          binding.threadId;
      } catch {
        // The routing reminder remains useful even if the preview is unavailable.
      }
    }
    const timeoutMinutes = Math.max(
      1,
      Math.round((binding.expiresAtMs - binding.updatedAtMs) / 60_000),
    );
    try {
      await this.#send(
        contextToken,
        [
          `会话“${title}”的微信绑定已因 ${String(timeoutMinutes)} 分钟无交互结束。`,
          "后续普通消息将进入微信主会话；原会话和运行中的任务仍保留，可用 s<n> 重新进入。",
        ].join("\n"),
        `codex-ilink:binding-expired:${binding.threadId}:${String(binding.updatedAtMs)}`,
      );
    } catch {
      // The durable outbox retries without blocking the user's next message.
      return;
    }
    this.#state.markBindingExpiryNotified(
      binding.threadId,
      binding.updatedAtMs,
      this.#now(),
    );
  }

  async #processAcceptedTurn(input: {
    contextToken: string;
    messageId: string;
    turnInput: DurableTurnInput;
  }): Promise<number> {
    await this.#notifyExpiredBinding();
    let intent = parseInboundText(input.turnInput.text);
    if (
      intent.kind === "message" &&
      input.turnInput.attachments.length === 0 &&
      this.#inboxDirectory &&
      this.#codex?.classifyControlIntent &&
      looksLikeControlRequest(input.turnInput.text)
    ) {
      try {
        const classified = routedControlIntent(
          await this.#codex.classifyControlIntent({
            cwd: this.#inboxDirectory,
            text: input.turnInput.text,
          }),
        );
        if (classified) intent = classified;
      } catch {
        // Classification is only a convenience fallback. Normal task delivery
        // remains available when the isolated router is unavailable.
      }
    }
    const isBatchApproval =
      intent.kind === "approveAll" || intent.kind === "denyAll";
    if (!isBatchApproval) this.#batchApprovalConfirmation = undefined;
    if (
      (intent.kind === "approve" || intent.kind === "deny") &&
      intent.code === null &&
      (this.#approvals?.list().length ?? 0) === 0
    ) {
      intent = { kind: "message", text: input.turnInput.text };
    }
    if (intent.kind !== "message" && !this.#inbox.claim(input.messageId)) {
      // Another Bridge already claimed or terminally handled this control.
      // Only the atomic inbound winner may execute control side effects.
      return 0;
    }
    if (intent.kind === "unknownCommand") {
      return this.#replyToCommand(
        input.contextToken,
        input.messageId,
        `未知命令。\n${COMMAND_HELP}`,
      );
    }
    if (intent.kind === "message") {
      return this.#dispatchTurn({
        contextToken: input.contextToken,
        messageId: input.messageId,
        turnInput: {
          ...input.turnInput,
          text: intent.text,
        },
      });
    }
    this.#touchBinding();
    const controls: readonly AtomicControlIntent[] =
      intent.kind === "controlSequence"
        ? intent.intents
        : [intent];
    const replies: string[] = [];
    for (const control of controls) {
      const result = await this.#controlReply(control, input.contextToken);
      if (result.reply) replies.push(result.reply);
      if (!result.ok) break;
    }
    if (replies.length === 0) {
      this.#inbox.claim(input.messageId);
      return 0;
    }
    return this.#replyToCommand(
      input.contextToken,
      input.messageId,
      replies.join("\n\n"),
    );
  }

  async #controlReply(
    intent: AtomicControlIntent,
    contextToken: string,
  ): Promise<ControlReplyResult> {
    if (intent.kind === "help") return { ok: true, reply: COMMAND_HELP };
    if (
      intent.kind === "clearSession" ||
      intent.kind === "compactSession" ||
      intent.kind === "stopTurn"
    ) {
      try {
        const reply =
          intent.kind === "clearSession"
            ? await this.#clearSessionReply()
            : intent.kind === "compactSession"
              ? await this.#compactSessionReply(contextToken)
              : await this.#stopTurnReply();
        return { ok: true, reply };
      } catch (error) {
        const action =
          intent.kind === "clearSession"
            ? "清除上下文"
            : intent.kind === "compactSession"
              ? "压缩上下文"
              : "停止任务";
        const code =
          intent.kind === "clearSession"
            ? "E_CONTEXT_CLEAR"
            : intent.kind === "compactSession"
              ? "E_CONTEXT_COMPACT"
              : "E_TURN_STOP";
        return controlFailureReply(
          error,
          `${code}：${action}失败，请稍后重试。`,
        );
      }
    }
    if (intent.kind === "projects" || intent.kind === "selectProject") {
      try {
        const reply =
          intent.kind === "projects"
            ? await this.#projectListReply()
            : await this.#selectProjectReply(intent.index);
        return { ok: true, reply };
      } catch (error) {
        return controlFailureReply(error, "项目命令执行失败，请稍后重试。");
      }
    }
    if (intent.kind === "sessions" || intent.kind === "enterSession") {
      try {
        const reply =
          intent.kind === "sessions"
            ? await this.#sessionListReply(intent.page)
            : await this.#enterSessionReply(intent.index);
        return { ok: true, reply };
      } catch (error) {
        return controlFailureReply(error, "会话命令执行失败，请稍后重试。");
      }
    }
    if (intent.kind === "permissions") {
      try {
        const reply = await this.#permissionReply();
        return { ok: true, reply };
      } catch (error) {
        return controlFailureReply(error, "权限查询失败，请稍后重试。");
      }
    }
    if (intent.kind === "models" || intent.kind === "selectModel") {
      try {
        const reply = await this.#modelReply(
          intent.kind === "selectModel"
            ? "id" in intent
              ? { id: intent.id }
              : { index: intent.index }
            : {},
        );
        return { ok: true, reply };
      } catch (error) {
        return controlFailureReply(error, "模型命令执行失败，请稍后重试。");
      }
    }
    if (intent.kind === "efforts" || intent.kind === "selectEffort") {
      try {
        const reply = await this.#effortReply(
          intent.kind === "selectEffort"
            ? "effort" in intent
              ? { effort: intent.effort }
              : { index: intent.index }
            : {},
        );
        return { ok: true, reply };
      } catch (error) {
        return controlFailureReply(
          error,
          "推理强度命令执行失败，请稍后重试。",
        );
      }
    }
    if (
      intent.kind === "newSession" ||
      intent.kind === "exitSession" ||
      intent.kind === "status"
    ) {
      try {
        const reply =
          intent.kind === "newSession"
            ? await this.#newSessionReply()
            : intent.kind === "exitSession"
              ? this.#exitSessionReply()
              : await this.#statusReply();
        return { ok: true, reply };
      } catch (error) {
        return controlFailureReply(error, "命令执行失败，请稍后重试。");
      }
    }

    if (intent.kind === "approveAll" || intent.kind === "denyAll") {
      const approved = intent.kind === "approveAll";
      const nowMs = this.#now();
      const confirmation = this.#batchApprovalConfirmation;
      if (intent.confirmationCode !== null) {
        const matches =
          confirmation !== undefined &&
          confirmation.expiresAtMs > nowMs &&
          confirmation.approved === approved &&
          confirmation.confirmationCode === intent.confirmationCode;
        this.#batchApprovalConfirmation = undefined;
        if (!matches) {
          return {
            ok: false,
            reply: `批量确认码无效或已过期，请重新发送 ${approved ? "ya" : "na"} 查看清单。`,
          };
        }
        const decision = this.#approvals?.decideMany(
          confirmation.codes,
          approved,
        );
        if (!decision) return { ok: false, reply: "当前没有待审批。" };
        const action = approved ? "批准" : "拒绝";
        const missing = decision.attempted - decision.decided;
        const remaining = this.#approvals?.list().length ?? 0;
        const remainingText =
          remaining > 0
            ? `另有 ${String(remaining)} 个新审批未包含在本次操作中。`
            : null;
        if (missing === 0) {
          return {
            ok: true,
            reply: [
              `已${action}当前 ${String(decision.decided)} 个审批。`,
              remainingText,
            ]
              .filter((line): line is string => line !== null)
              .join("\n"),
          };
        }
        return {
          ok: false,
          reply: [
            decision.decided === 0
              ? `当前 ${String(decision.attempted)} 个审批均已失效。`
              : `已${action} ${String(decision.decided)} 个审批；另 ${String(missing)} 个已失效。`,
            remainingText,
          ]
            .filter((line): line is string => line !== null)
            .join("\n"),
        };
      }

      const pending = this.#approvals?.list() ?? [];
      if (pending.length === 0) {
        this.#batchApprovalConfirmation = undefined;
        return { ok: false, reply: "当前没有待审批。" };
      }
      if (
        confirmation &&
        confirmation.approved === approved &&
        confirmation.expiresAtMs > nowMs
      ) {
        return { ok: true, reply: confirmation.preview };
      }
      const confirmationCode = this.#newBatchApprovalConfirmationCode();
      const preview = formatBatchApprovalConfirmation(
        pending,
        approved,
        confirmationCode,
      );
      this.#batchApprovalConfirmation = {
        approved,
        codes: pending.map((approval) => approval.code),
        confirmationCode,
        expiresAtMs: nowMs + BATCH_APPROVAL_CONFIRMATION_MS,
        preview,
      };
      return { ok: true, reply: preview };
    }

    const decision = this.#approvals?.decide(
      intent.code,
      intent.kind === "approve",
    );
    if (decision?.kind === "decided") {
      return { ok: true, reply: null };
    }
    const reply =
      decision?.kind === "ambiguous"
        ? formatAmbiguousApprovals(decision.approvals)
        : intent.code
          ? `审批 ${intent.code} 已失效或不存在。`
          : "当前没有待审批。";
    return { ok: false, reply };
  }

  async #send(
    contextToken: string,
    text: string,
    requestedClientId?: string,
  ): Promise<boolean> {
    const clientId = requestedClientId ?? this.#newId();
    if (this.#state.getOutbox(clientId)?.status === "confirmed") return false;
    const createdAtMs = this.#now();
    this.#state.enqueueOutbox({
      body: text,
      clientId,
      contextToken,
      createdAtMs,
      targetUserId: this.#session.controllerUserId,
    });
    if (this.#wakeOutbox) {
      this.#wakeOutbox();
      return true;
    }
    await this.#deliverText(clientId, contextToken, text);
    this.#state.confirmOutbox(clientId, this.#now());
    return true;
  }

  async #deliverText(clientId: string, contextToken: string, text: string): Promise<void> {
    try {
      await this.#ilink.sendText({
        clientId,
        contextToken,
        session: this.#session,
        signal: this.#shutdown.signal,
        text,
      });
      this.#ilinkHealthy = true;
    } catch (error) {
      this.#ilinkHealthy = false;
      throw error;
    }
  }

  recordDeliveryHealth(healthy: boolean): void {
    this.#ilinkHealthy = healthy;
  }

  async #persistUnknownDiagnostic(
    contextToken: string,
    operationId: string,
    text: string,
  ): Promise<void> {
    const clientId = `codex-ilink:${operationId}:unknown`;
    const existing = this.#state.getOutbox(clientId);
    if (existing?.status === "confirmed") return;
    const item =
      existing ??
      this.#state.enqueueOutbox({
        body: text,
        clientId,
        contextToken,
        createdAtMs: this.#now(),
        targetUserId: this.#session.controllerUserId,
      });
    if (item.body === null) throw new Error("pending unknown diagnostic has no body");
    if (this.#wakeOutbox) return this.#wakeOutbox();
    try {
      await this.#ilink.sendText({
        clientId: item.clientId,
        contextToken: item.contextToken,
        session: this.#session,
        signal: this.#shutdown.signal,
        text: item.body,
      });
    } catch {
      // The durable outbox owns later replay with the same client id.
      return;
    }
    this.#state.confirmOutbox(item.clientId, this.#now());
  }

  async #persistRecoveredUnknownDiagnostics(): Promise<void> {
    const inboundByDedupeKey = new Map(
      this.#state.listInboundMessages().map((inbound) => [
        `${inbound.accountId}/${inbound.controllerUserId}/${inbound.messageId}`,
        inbound,
      ]),
    );
    for (const dispatch of this.#state.listUnresolvedDispatchIntents()) {
      if (dispatch.status !== "unknown") continue;
      const inbound = inboundByDedupeKey.get(dispatch.dedupeKey);
      const contextToken =
        dispatch.contextToken ||
        inbound?.contextToken ||
        this.#state.getILinkState(this.#session.botId)?.contextToken;
      if (!contextToken) {
        continue;
      }
      await this.#persistUnknownDiagnostic(
        contextToken,
        dispatch.operationId,
        CODEX_OUTCOME_UNKNOWN_TEXT,
      );
      if (inbound) this.#inbox.claim(inbound.messageId);
    }
  }

  #finalReplyInput(
    contextToken: string,
    text: string,
    turnId: string,
    registeredAttachments: readonly OutboundAttachmentIntent[],
  ): PendingOutboxInput[] {
    const extracted = extractWechatLocalFileReferences(text);
    const mediaBodies: string[] = [];
    const mediaFailures: string[] = [];
    if (extracted.references.length > 0) {
      mediaFailures.push(
        registeredAttachments.length > 0
          ? "⚠️ 已忽略回复中的本地路径；附件仅按 send_file 的登记结果发送。"
          : "⚠️ 本地文件未发送；请在微信中新建 iLink 任务后使用 send_file。",
      );
    }
    if (
      registeredAttachments.some(
        ({ snapshotProvenance }) => snapshotProvenance !== "staged-v1",
      )
    ) {
      mediaFailures.push(LEGACY_ATTACHMENT_REJECTED_TEXT);
    }
    const uniqueReferences: Array<{ label: string; path: string }> = [];
    const seenPaths = new Set<string>();
    for (const reference of [
      ...registeredAttachments
        .filter(({ snapshotProvenance }) => snapshotProvenance === "staged-v1")
        .map((attachment) => ({
          label: attachment.name,
          path: attachment.path,
          pathKey: attachment.pathKey,
        })),
    ]) {
      if (seenPaths.has(reference.pathKey)) continue;
      seenPaths.add(reference.pathKey);
      uniqueReferences.push({ label: reference.label, path: reference.path });
    }
    for (const reference of uniqueReferences.slice(0, 2)) {
      try {
        mediaBodies.push(
          serializeOutboundPayload(
            stagedOutboundMedia({
              exportRoot: this.#outboundDirectory ?? "",
              label: reference.label,
              path: reference.path,
            }),
          ),
        );
      } catch (error) {
        mediaFailures.push(
          `⚠️ 附件“${reference.label}”未发送：${outboundMediaFailureText(error)}`,
        );
      }
    }
    if (uniqueReferences.length > 2) {
      mediaFailures.push("⚠️ 单次回复最多发送 2 个附件，其余未发送。");
    }
    const finalText = [...mediaFailures, extracted.text]
      .filter((part) => part.length > 0)
      .join("\n\n");
    const messages = formatWechatFinalReply(finalText, {
      maxMessages: 3 - mediaBodies.length,
    });
    const bodies = [...mediaBodies, ...messages];
    if (bodies.length === 0) bodies.push(CODEX_EMPTY_REPLY_TEXT);
    const baseClientId = `codex-ilink:${turnId}:final`;
    const createdAtMs = this.#now();
    return bodies.map((body, index) => ({
      body,
      clientId:
        bodies.length === 1
          ? baseClientId
          : `${baseClientId}:part:${String(index + 1)}`,
      contextToken,
      createdAtMs,
      targetUserId: this.#session.controllerUserId,
    }));
  }

  async #sendFinalOutbox(items: readonly OutboxItem[]): Promise<void> {
    if (this.#wakeOutbox) return this.#wakeOutbox();
    for (const item of items) {
      if (item.status === "confirmed") continue;
      if (item.body === null) throw new Error("pending final reply has no body");
      await dispatchOutboxItem({
        contextToken: item.contextToken,
        ilink: this.#ilink,
        item,
        ...(this.#outboundDirectory
          ? { outboundDirectory: this.#outboundDirectory }
          : {}),
        session: this.#session,
        signal: this.#shutdown.signal,
        state: this.#state,
      });
      this.#state.confirmOutbox(item.clientId, this.#now());
    }
  }

  #removeDetachedAttachmentSnapshots(
    attachments: readonly OutboundAttachmentIntent[],
    outbox: readonly OutboxItem[],
  ): void {
    if (!this.#outboundDirectory || attachments.length === 0) return;
    const referenced = new Set<string>();
    for (const item of outbox) {
      if (!item.body) continue;
      try {
        const payload = parseOutboundPayload(item.body);
        if (payload.type === "local-media" && payload.staged === true) {
          referenced.add(payload.path.toLowerCase());
        }
      } catch {
        // Invalid payloads do not authorize retaining a private snapshot.
      }
    }
    for (const attachment of attachments) {
      if (attachment.snapshotProvenance !== "staged-v1") continue;
      if (!referenced.has(attachment.path.toLowerCase())) {
        removeOutboundMediaSnapshot(
          attachment.path,
          this.#outboundDirectory,
        );
      }
    }
  }

  #finalReplyOutbox(turnId: string): OutboxItem[] {
    const baseClientId = `codex-ilink:${turnId}:final`;
    const single = this.#state.getOutbox(baseClientId);
    if (single) return [single];
    return Array.from({ length: 3 }, (_, index) =>
      this.#state.getOutbox(`${baseClientId}:part:${String(index + 1)}`),
    ).filter((item): item is OutboxItem => item !== null);
  }

  async #replyToCommand(
    contextToken: string,
    messageId: string,
    text: string,
  ): Promise<number> {
    try {
      return (await this.#send(
        contextToken,
        text,
        inboundReplyClientId(this.#session.botId, messageId),
      ))
        ? 1
        : 0;
    } finally {
      this.#inbox.claim(messageId);
    }
  }

  async #projectListReply(): Promise<string> {
    const projects = await this.#refreshProjectSnapshot();
    if (projects.length === 0) {
      return "暂无可选项目。";
    }
    return [
      "项目",
      ...projects.map(
        (project, index) => `${String(index + 1)}. ${project.name}`,
      ),
      "使用 p<n> 选择项目；编号自本列表生成起 10 分钟内有效。",
    ].join("\n");
  }

  async #readProjects(): Promise<readonly ProjectNavigationEntry[]> {
    if (!this.#inboxDirectory || !this.#listProjects) {
      throw new Error("project navigation is not configured");
    }
    return (await this.#listProjects()).filter(
      (project) => !sameWindowsPath(project.cwd, this.#inboxDirectory ?? ""),
    );
  }

  async #refreshProjectSnapshot(): Promise<readonly ProjectNavigationEntry[]> {
    const projects = await this.#readProjects();
    const nowMs = this.#now();
    this.#state.replaceProjectSnapshot({
      createdAtMs: nowMs,
      expiresAtMs: nowMs + 10 * 60 * 1_000,
      projects: projects.map(({ cwd }) => cwd),
    });
    return projects;
  }

  async #selectProjectReply(index: number): Promise<string> {
    const snapshot = this.#state.getProjectSnapshot(this.#now());
    const projects = snapshot
      ? await this.#readProjects()
      : await this.#refreshProjectSnapshot();
    const listedPath = snapshot?.projects[index - 1];
    const project = snapshot
      ? projects.find(({ cwd }) => listedPath !== undefined && sameWindowsPath(cwd, listedPath))
      : projects[index - 1];
    if (!project) {
      throw new ControlCommandRejected("项目编号无效，请按 p 当前列表选择。");
    }
    this.#state.selectProjectForNavigation(project.cwd);
    return `已选择项目：${project.name}\n已退出原会话，请用 s 查看会话或用 new 新建。`;
  }

  async #sessionListReply(
    mode: "archived" | "first" | "next",
  ): Promise<string> {
    if (!this.#inboxDirectory) {
      throw new Error("session navigation is not configured");
    }
    let archived = mode === "archived";
    let pageNumber = 1;
    if (mode === "next") {
      const previous = this.#state.getSessionSnapshot(this.#now());
      if (!previous) {
        throw new ControlCommandRejected(
          "会话列表已过期，请先用 s 或 sarc 刷新。",
        );
      }
      if (!previous.hasNext) {
        throw new ControlCommandRejected("当前会话列表没有下一页。");
      }
      archived = previous.archived;
      pageNumber = previous.page + 1;
    }
    const { projectName: scope, page } = await this.#refreshSessionSnapshot(
      archived,
      pageNumber,
    );
    if (page.items.length === 0) {
      return `${archived ? "归档会话" : "会话"} · ${scope}\n暂无会话。`;
    }
    return [
      `${archived ? "归档会话" : "会话"} · ${scope} · 第 ${String(page.page)} 页`,
      ...page.items.map((thread, index) => {
        const title = thread.title ?? thread.id;
        const status = thread.status ?? "unknown";
        return `${String(index + 1)}. ${title} [${status}]`;
      }),
      ...(page.hasNext ? ["下一页：s+"] : []),
      "使用 s<n> 进入会话；编号自本页生成起 10 分钟内有效。",
    ].join("\n");
  }

  async #refreshSessionSnapshot(archived: boolean, pageNumber: number) {
    if (!this.#inboxDirectory) {
      throw new Error("session navigation is not configured");
    }
    const currentProject = this.#state.getBridgeSettings().selectedProjectPath;
    const [rawPages, projects] = await Promise.all([
      this.#listThreadPages(archived),
      currentProject && this.#listProjects ? this.#readProjects() : [],
    ]);
    const project = currentProject
      ? projects.find(({ cwd }) => sameWindowsPath(cwd, currentProject)) ??
        projects.find(({ roots }) => roots?.some((root) => sameWindowsPath(root, currentProject)))
      : undefined;
    const page = paginateThreads(rawPages, {
      archived,
      inboxCwd: this.#inboxDirectory,
      mainThreadId: this.#mainThreadId ?? null,
      page: pageNumber,
      projectCwd: currentProject,
      ...(project?.id ? { projectId: project.id } : {}),
      ...(project?.roots ? { projectRoots: project.roots } : {}),
    });
    const nowMs = this.#now();
    this.#state.replaceSessionSnapshot({
      archived,
      createdAtMs: nowMs,
      expiresAtMs: nowMs + 10 * 60 * 1_000,
      hasNext: page.hasNext,
      page: page.page,
      projectPath: currentProject,
      threads: page.items.map((thread) => ({
        archived,
        projectPath: currentProject,
        threadId: thread.id,
      })),
    });
    return { projectName: project?.name ?? projectDisplayName(currentProject), page };
  }

  async #enterSessionReply(index: number): Promise<string> {
    const nowMs = this.#now();
    let snapshot = this.#state.getSessionSnapshot(nowMs);
    if (!snapshot) {
      await this.#refreshSessionSnapshot(false, 1);
      snapshot = this.#state.getSessionSnapshot(this.#now());
    }
    if (!snapshot) throw new Error("session snapshot was not created");
    const target = snapshot.threads[index - 1];
    if (!target) {
      throw new ControlCommandRejected("会话编号无效，请按当前 s 列表选择。");
    }
    if (
      !this.#codex?.resumeThread ||
      !this.#codex.readThread ||
      (target.archived && !this.#codex.unarchiveThread)
    ) {
      throw new Error("session resume is not configured");
    }
    if (target.archived) {
      await this.#codex.unarchiveThread?.(target.threadId);
    }
    let resumed: Record<string, unknown> | undefined;
    let desktopRead: { thread: Record<string, unknown> } | undefined;
    try {
      resumed = await this.#resumeThreadForControl(target.threadId);
    } catch (error) {
      if (!isThreadWriterConflict(error, target.threadId) ||
          !await canQueueOnDesktop(this.#codex, target.threadId, this.#newId())) throw error;
      // Navigation needs a verified target, not a second writer. Don't
      // change the old binding if the requested history can't be read.
      desktopRead = await this.#codex.readThread({ includeTurns: true, threadId: target.threadId });
      if (desktopRead.thread.id !== target.threadId) throw error;
    }
    this.#state.setBindingForNavigation({
      expiresAtMs: nowMs + this.#bindingIdleTimeoutMs(),
      projectPath: target.projectPath,
      threadId: target.threadId,
      updatedAtMs: nowMs,
    });
    let preview: ThreadPreview | null = null;
    try {
      const read = desktopRead ?? await this.#codex.readThread({
        includeTurns: true,
        threadId: target.threadId,
      });
      preview = buildThreadPreview(read, resumed);
    } catch {
      // Resume is already committed. A missing preview must not make the user
      // believe that navigation itself failed.
    }
    return [
      ...(target.archived ? ["Unarchived"] : []),
      this.#formatThreadPreview(preview, target.threadId),
      ...(desktopRead ? ["电脑正开着这条聊天，可以直接发消息接着聊。"] : []),
      `${String(this.#bindingIdleTimeoutMinutes())} 分钟无活动后自动退出。`,
    ].join("\n");
  }

  #formatThreadPreview(preview: ThreadPreview | null, threadId: string): string {
    if (!preview) return `已进入会话：${threadId}`;
    return [
      `已进入会话：${preview.title ?? preview.id}`,
      `状态：${preview.status ?? "未知"}`,
      `模型：${preview.model ? compactModelName(preview.model, " ") : "未知"}`,
      `强度：${preview.reasoningEffort ?? "未知"}`,
      `权限：${preview.approvalsReviewer ?? "未知"}`,
      "",
      `最近提问：${preview.latestUserText ?? "（无）"}`,
      `最近回复：${preview.finalAgentText ?? "（无）"}`,
    ].join("\n");
  }

  async #newSessionReply(): Promise<string> {
    return this.#startSessionReply(
      this.#state.getBridgeSettings().selectedProjectPath,
    );
  }

  async #startSessionReply(
    projectPath: string | null,
    mode: "clear" | "new" = "new",
  ): Promise<string> {
    if (!this.#codex?.startThread || !this.#inboxDirectory) {
      throw new Error("new session is not configured");
    }
    const cwd = projectPath ?? this.#inboxDirectory;
    const started = await this.#codex.startThread(
      cwd,
      this.#readNewThreadPermissions(),
    );
    const threadId = stringField(started.thread, "id");
    if (!threadId) throw new Error("Codex did not return a thread id");
    const nowMs = this.#now();
    this.#state.setBindingForNavigation({
      expiresAtMs: nowMs + this.#bindingIdleTimeoutMs(),
      projectPath,
      threadId,
      updatedAtMs: nowMs,
    });
    return [
      mode === "clear"
        ? "已清除当前上下文并进入空白会话。"
        : `已新建并进入会话：${threadId}`,
      `项目：${projectDisplayName(projectPath)}`,
      `权限：${approvalsReviewerText(started)}`,
      `${String(this.#bindingIdleTimeoutMinutes())} 分钟无活动后自动退出。`,
    ].join("\n");
  }

  async #clearSessionReply(): Promise<string> {
    if (!this.#bridgeInstanceId || !this.#leases) {
      throw new Error("atomic context clearing is not configured");
    }
    const binding = this.#state.getBinding(this.#now());
    const threadId = binding?.threadId ?? this.#currentThreadId();
    const projectPath = await this.#clearProjectPath(binding, threadId);
    if (this.#threadHasScheduledWork(threadId)) {
      throw new ControlCommandRejected(
        "当前会话仍有任务正在执行或排队，请先用 stop 停止或等待任务结束。",
      );
    }
    const operationId = this.#newId();
    const acquired = this.#leases.tryAcquire({
      createdAtMs: this.#now(),
      instanceId: this.#bridgeInstanceId,
      operationId,
      owner: "bridge",
      threadId,
      turnId: null,
    });
    if (!acquired.acquired) {
      throw new ControlCommandRejected(
        "当前会话正在被其他任务使用，请先用 stop 停止或等待任务结束。",
      );
    }
    this.#clearOperations.set(threadId, operationId);
    try {
      if (this.#threadHasScheduledWork(threadId)) {
        throw new ControlCommandRejected(
          "当前会话仍有任务正在执行或排队，请先用 stop 停止或等待任务结束。",
        );
      }
      if (!binding && threadId === this.#mainThreadId) {
        return await this.#replaceMainSessionReply(threadId);
      }
      const replacement = await this.#startSessionReply(projectPath, "clear");
      const archived = await this.#archiveClearedThread(threadId);
      return [
        replacement,
        archived
          ? "原会话已归档，可用 sarc 查看。"
          : "原会话仍保留在任务列表中。",
      ].join("\n");
    } finally {
      this.#clearOperations.delete(threadId);
      this.#leases.release(acquired.lease);
    }
  }

  async #compactSessionReply(contextToken: string): Promise<string> {
    if (
      !this.#bridgeInstanceId ||
      !this.#codex?.compactThread ||
      !this.#leases
    ) {
      throw new Error("context compaction is not configured");
    }
    const threadId = this.#currentThreadId();
    if (this.#threadHasPendingWork(threadId)) {
      throw new ControlCommandRejected(
        "当前会话仍有任务正在执行或排队，请先用 stop 停止或等待任务结束。",
      );
    }

    const operationId = this.#newId();
    const acquired = this.#leases.tryAcquire({
      createdAtMs: this.#now(),
      instanceId: this.#bridgeInstanceId,
      operationId,
      owner: "bridge",
      threadId,
      turnId: null,
    });
    if (!acquired.acquired) {
      throw new ControlCommandRejected(
        "当前会话正在被其他任务使用，请稍后再 compact。",
      );
    }
    this.#compactOperations.set(threadId, {
      contextToken,
      operationId,
      unknownReason: null,
    });
    try {
      await this.#ensureThread(threadId);
      await this.#codex.compactThread(threadId);
    } catch (error) {
      if (error instanceof CodexOutcomeUnknownError) {
        this.#compactOperations.set(threadId, {
          contextToken,
          operationId,
          unknownReason: error.reason,
        });
        throw new ControlCommandRejected(
          "压缩请求结果未知，请在 Desktop 查看；确认结束前的新消息会自动排队。",
        );
      }
      this.#compactOperations.delete(threadId);
      this.#leases.release(acquired.lease);
      throw error;
    }
    return "已开始压缩当前会话上下文；完成前的新消息会自动排队。";
  }

  async #notifyCompactCompletion(
    contextToken: string,
    turnId: string,
    status: string | null,
  ): Promise<void> {
    if (status === "failed") {
      await this.#send(
        contextToken,
        "E_CONTEXT_COMPACT_FAILED：上下文压缩失败，请在 Desktop 查看。",
        `codex-ilink:compact:${turnId}:failed`,
      );
    } else if (status === "interrupted") {
      await this.#send(
        contextToken,
        "上下文压缩已停止。",
        `codex-ilink:compact:${turnId}:interrupted`,
      );
    }
  }

  async #stopTurnReply(): Promise<string> {
    if (!this.#codex?.interruptTurn) {
      throw new Error("turn interruption is not configured");
    }
    const threadId = this.#currentThreadId();
    const dispatch = this.#state
      .listUnresolvedDispatchIntents()
      .find(
        (candidate) =>
          candidate.threadId === threadId &&
          (candidate.status === "accepted" || candidate.status === "unknown") &&
          candidate.turnId !== null,
      );
    let turnId = dispatch?.turnId ?? null;
    const compactOperation = this.#compactOperation(threadId);
    const lease = this.#leases?.getLease(threadId) ?? null;
    if (
      !turnId &&
      compactOperation &&
      lease?.owner === "bridge" &&
      lease.operationId === compactOperation.operationId
    ) {
      turnId = lease.turnId;
    }
    if (!turnId) {
      const unresolved = this.#state
        .listUnresolvedDispatchIntents()
        .find((candidate) => candidate.threadId === threadId);
      if (unresolved && isDesktopQueueDispatch(unresolved)) {
        throw new ControlCommandRejected(
          "这条消息已交给电脑上的 Codex，微信暂时无法中断电脑里的任务。",
        );
      }
      if (unresolved || compactOperation) {
        throw new ControlCommandRejected(
          "当前任务尚未取得可中断的 Turn ID，请稍后再试。",
        );
      }
      if (lease?.owner === "desktop") {
        throw new ControlCommandRejected(
          "当前任务由 Desktop 发起，请在电脑端停止。",
        );
      }
      return "当前会话没有正在执行的微信任务。";
    }
    const stoppedTurnKey = turnFailureKey(threadId, turnId);
    this.#userStoppedTurns.add(stoppedTurnKey);
    if (this.#userStoppedTurns.size > MAX_REMEMBERED_CODEX_FAILURES) {
      const oldest = this.#userStoppedTurns.values().next().value;
      if (oldest !== undefined) this.#userStoppedTurns.delete(oldest);
    }
    try {
      await this.#codex.interruptTurn({ threadId, turnId });
    } catch (error) {
      if (error instanceof CodexOutcomeUnknownError) {
        throw new ControlCommandRejected(
          "停止请求结果未知，请在 Desktop 查看当前任务状态。",
        );
      }
      this.#userStoppedTurns.delete(stoppedTurnKey);
      throw error;
    }
    return "已请求停止当前任务。";
  }

  #compactOperation(
    threadId: string,
  ):
    | {
        contextToken: string;
        operationId: string;
        unknownReason: "eof" | "timeout" | null;
      }
    | undefined {
    const operation = this.#compactOperations.get(threadId);
    if (!operation) return undefined;
    const lease = this.#leases?.getLease(threadId) ?? null;
    if (
      lease?.owner === "bridge" &&
      lease.instanceId === this.#bridgeInstanceId &&
      lease.operationId === operation.operationId
    ) {
      return operation;
    }
    this.#compactOperations.delete(threadId);
    return undefined;
  }

  #activeControlOperationId(threadId: string): string | undefined {
    const compactOperation = this.#compactOperation(threadId);
    if (compactOperation && compactOperation.unknownReason !== "eof") {
      return compactOperation.operationId;
    }
    const clearOperationId = this.#clearOperations.get(threadId);
    if (!clearOperationId) return undefined;
    const lease = this.#leases?.getLease(threadId) ?? null;
    if (
      lease?.owner === "bridge" &&
      lease.instanceId === this.#bridgeInstanceId &&
      lease.operationId === clearOperationId
    ) {
      return clearOperationId;
    }
    this.#clearOperations.delete(threadId);
    return undefined;
  }

  async #clearProjectPath(
    binding: ReturnType<SqliteState["getBinding"]>,
    threadId: string,
  ): Promise<string | null> {
    if (!binding || threadId === this.#mainThreadId) return null;
    if (binding.projectPath) return binding.projectPath;
    if (!this.#inboxDirectory) {
      throw new Error("clear session environment is not configured");
    }
    const thread = await this.#readThreadForReconciliation(threadId);
    const cwd = stringField(thread, "cwd");
    if (!cwd || sameWindowsPath(cwd, this.#inboxDirectory)) return null;
    return cwd;
  }

  #currentThreadId(): string {
    const threadId =
      this.#state.getBinding(this.#now())?.threadId ?? this.#mainThreadId;
    if (!threadId) throw new Error("current session is not configured");
    return threadId;
  }

  #threadHasPendingWork(threadId: string): boolean {
    const lease = this.#leases?.getLease(threadId) ?? null;
    return this.#threadHasScheduledWork(threadId) || lease !== null;
  }

  #threadHasScheduledWork(threadId: string): boolean {
    return (
      this.#state.hasActiveDispatchForThread(threadId) ||
      this.#state.getDesktopTurnObservation(threadId) !== null ||
      this.#state.peekQueuedTurn(threadId) !== null
    );
  }

  async #permissionReply(): Promise<string> {
    if (!this.#codex?.resumeThread || !this.#mainThreadId) {
      throw new Error("permission metadata is not configured");
    }
    const binding = this.#state.getBinding(this.#now());
    const threadId = binding?.threadId ?? this.#mainThreadId;
    const current = await this.#resumeThreadForControl(threadId);
    return `权限：${approvalsReviewerText(current)}`;
  }

  async #replaceMainSessionReply(previousThreadId: string): Promise<string> {
    if (!this.#codex?.startThread || !this.#inboxDirectory) {
      throw new Error("main session replacement is not configured");
    }
    const started = await this.#codex.startThread(
      this.#inboxDirectory,
      this.#readNewThreadPermissions(),
    );
    const threadId = stringField(started.thread, "id");
    if (!threadId) throw new Error("Codex did not return a thread id");
    try {
      await this.#codex.setThreadName?.({ name: "微信主会话", threadId });
    } catch {
      // The main identity is the durable thread id; naming is best-effort UI.
    }
    this.#state.replaceMainThreadForNavigation(threadId);
    this.#mainThreadId = threadId;
    const archived = await this.#archiveClearedThread(previousThreadId);
    return [
      "已清除微信主会话上下文，当前仍在微信主会话。",
      "当前未选择项目。",
      ...(archived ? [] : ["原主会话仍保留在任务列表中。"]),
    ].join("\n");
  }

  async #archiveClearedThread(threadId: string): Promise<boolean> {
    if (!this.#codex?.archiveThread) return false;
    try {
      await this.#codex.archiveThread(threadId);
      return true;
    } catch {
      return false;
    }
  }

  async #modelReply(selection: {
    id?: string;
    index?: number;
  }): Promise<string> {
    if (
      !this.#codex?.listModels ||
      !this.#codex.resumeThread ||
      !this.#codex.updateThreadModelSettings
    ) {
      throw new Error("model settings are not configured");
    }
    const threadId = this.#currentThreadId();
    const [{ models, refreshFailed }, current] = await Promise.all([
      this.#availableModels(),
      this.#resumeThreadForControl(threadId),
    ]);
    const currentModel = stringField(current, "model");
    const currentEffort = stringField(current, "reasoningEffort");

    if (selection.id !== undefined || selection.index !== undefined) {
      // Revalidate the model the user saw, even if a refresh moved its row.
      let selected: ModelCatalogEntry | undefined;
      if (selection.id !== undefined) {
        selected = findModelByReference(models, selection.id);
      } else if (selection.index !== undefined) {
        const index = selection.index - 1;
        if (this.#modelMenu?.threadId === threadId) {
          const displayed = this.#modelMenu.models[index];
          selected = models.find((model) => model.model === displayed);
        } else {
          selected = models[index];
        }
      }
      if (!selected) {
        throw new ControlCommandRejected(
          "模型不可用，请发送 model 查看当前可选模型。",
        );
      }
      const supportedEfforts = selected.supportedReasoningEfforts.map(
        (option) => option.reasoningEffort,
      );
      const effort =
        currentEffort && supportedEfforts.includes(currentEffort)
          ? currentEffort
          : supportedEfforts.includes(selected.defaultReasoningEffort)
            ? selected.defaultReasoningEffort
            : supportedEfforts[0];
      const changed = await this.#codex.updateThreadModelSettings(threadId, {
        ...(effort ? { effort } : {}),
        model: selected.model,
      });
      return [
        `模型：${formatModel(selected)}`,
        `强度：${stringField(changed, "reasoningEffort") ?? "未知"}`,
      ].join("\n");
    }

    this.#modelMenu = { threadId, models: models.map((model) => model.model) };
    const activeModel = models.find(
      (model) => model.model === currentModel || model.id === currentModel,
    );
    const name = activeModel ? formatModel(activeModel)
      : currentModel ? compactModelName(currentModel, "-") : "未知";
    return [
      `模型：${name}${currentModel && !activeModel ? "（当前会话使用，未列入可选模型）" : ""}`,
      ...(refreshFailed ? [MODEL_REFRESH_WARNING] : []),
      ...(models.length === 0 ? ["暂无可选模型。"] : []),
      ...models.map(
        (model, index) => `${String(index + 1)}. ${formatModel(model)}`,
      ),
      ...(models.length ? ["回复 model<n> 切换。"] : []),
    ].join("\n");
  }

  async #effortReply(selection: {
    effort?: string;
    index?: number;
  }): Promise<string> {
    if (
      !this.#codex?.listModels ||
      !this.#codex.resumeThread ||
      !this.#codex.updateThreadModelSettings
    ) {
      throw new Error("model settings are not configured");
    }
    const threadId = this.#currentThreadId();
    const [{ models, refreshFailed }, current] = await Promise.all([
      this.#availableModels(),
      this.#resumeThreadForControl(threadId),
    ]);
    const currentModel = stringField(current, "model");
    const model = models.find(
      (candidate) =>
        candidate.model === currentModel || candidate.id === currentModel,
    );
    if (!model) {
      throw new ControlCommandRejected(
        "当前模型不在可选目录中，无法切换推理强度。请发送 model 查看可选模型。",
      );
    }
    const options = model.supportedReasoningEfforts;

    if (selection.effort !== undefined || selection.index !== undefined) {
      let effort = selection.effort;
      if (selection.index !== undefined) {
        const index = selection.index - 1;
        const menu = this.#effortMenu;
        if (menu?.threadId === threadId && menu.model !== model.model) {
          throw new ControlCommandRejected("模型已变更，请发送 effort 重新查看强度选项。");
        }
        effort = menu?.threadId === threadId
          ? menu.efforts[index]
          : options[index]?.reasoningEffort;
      }
      const selected = options.find((option) => option.reasoningEffort === effort);
      if (!selected) {
        throw new ControlCommandRejected(
          `推理强度不可用，请发送 effort 查看 ${formatModel(model)} 支持的选项。`,
        );
      }
      await this.#codex.updateThreadModelSettings(threadId, {
        effort: selected.reasoningEffort,
      });
      return [
        `模型：${formatModel(model)}`,
        `强度：${selected.reasoningEffort}`,
      ].join("\n");
    }

    this.#effortMenu = {
      threadId,
      model: model.model,
      efforts: options.map((option) => option.reasoningEffort),
    };
    return [
      `模型：${formatModel(model)}`,
      `强度：${stringField(current, "reasoningEffort") ?? "未知"}`,
      ...(refreshFailed ? [MODEL_REFRESH_WARNING] : []),
      ...options.map(
        (option, index) => `${String(index + 1)}. ${option.reasoningEffort}`,
      ),
      "回复 effort<n> 切换。",
    ].join("\n");
  }

  async #availableModels(): Promise<{
    models: ModelCatalogEntry[];
    refreshFailed: boolean;
  }> {
    if (!this.#codex?.listModels) throw new Error("model list is not configured");
    const models: ModelCatalogEntry[] = [];
    let refreshFailed = false;
    const seenCursors = new Set<string>();
    let cursor: string | null | undefined;
    do {
      const page = await this.#codex.listModels(
        cursor === undefined ? {} : { cursor },
      );
      refreshFailed ||= page.refreshFailed === true;
      models.push(
        ...page.data.filter(isModelCatalogEntry).filter((model) => !model.hidden),
      );
      cursor = page.nextCursor;
      if (cursor !== null) {
        if (seenCursors.has(cursor)) throw new Error("model list cursor repeated");
        seenCursors.add(cursor);
      }
    } while (cursor !== null);
    return { models, refreshFailed };
  }

  #exitSessionReply(): string {
    const binding = this.#state.getBinding(this.#now());
    const hadProject =
      this.#state.getBridgeSettings().selectedProjectPath !== null;
    this.#state.returnToMainForNavigation();
    const returned = hadProject
      ? "已返回微信主会话。已退出当前项目。"
      : "已返回微信主会话。";
    return binding
      ? [
          returned,
          "原会话和运行中的任务仍保留。",
        ].join("\n")
      : returned;
  }

  async #statusReply(): Promise<string> {
    const nowMs = this.#now();
    const projectPath = this.#state.getBridgeSettings().selectedProjectPath;
    const binding = this.#state.getBinding(nowMs);
    const notificationCount = this.#state.listLiveNotificationRoutes(nowMs).length;
    const queueCount = this.#state.countQueuedTurns();
    const arbitrationHealthy =
      this.#state.getBridgeRuntime()?.arbitrationEnabled === true;
    let codexHealthy = true;
    let threadPages: unknown[] = [];
    let active: ReturnType<typeof listActiveThreads> = [];
    try {
      threadPages = await this.#listThreadPages(false);
      active = listActiveThreads(threadPages);
    } catch {
      codexHealthy = false;
    }
    let permissionMetadata: Record<string, unknown> | null = null;
    const permissionThreadId = binding?.threadId ?? this.#mainThreadId;
    if (permissionThreadId && this.#codex?.resumeThread) {
      try {
        permissionMetadata = await this.#resumeThreadForControl(
          permissionThreadId,
        );
      } catch (error) {
        if (!isThreadWriterConflict(error, permissionThreadId)) codexHealthy = false;
      }
    }
    const knownActive = new Map(
      active.map((thread) => [
        thread.id,
        { id: thread.id, title: thread.title },
      ]),
    );
    const guardedThreadIds = new Set(this.#state.listGuardedThreadIds(nowMs));
    for (const dispatch of this.#state.listUnresolvedDispatchIntents()) {
      if (!isDesktopQueueDispatch(dispatch) || knownActive.has(dispatch.threadId)) continue;
      knownActive.set(dispatch.threadId, { id: dispatch.threadId, title: "微信消息已交给电脑处理" });
    }
    for (const lease of this.#leases?.listLeases() ?? []) {
      if (lease.owner === "desktop" && !guardedThreadIds.has(lease.threadId)) {
        continue;
      }
      if (knownActive.has(lease.threadId)) continue;
      knownActive.set(lease.threadId, {
        id: lease.threadId,
        title:
          lease.owner === "desktop"
            ? "Desktop 任务（租约活动，状态保守）"
            : "微信任务（租约活动，状态保守）",
      });
    }
    const knownActiveTasks = [...knownActive.values()];
    const pendingApprovals = this.#approvals?.list() ?? [];
    const retryingApprovalCount = pendingApprovals.filter(
      (approval) => approval.deliveryStatus === "retrying",
    ).length;
    const approvalDeliveryAttempts = pendingApprovals.reduce(
      (total, approval) => total + approval.deliveryAttempts,
      0,
    );
    const approvalReminderCount = pendingApprovals.reduce(
      (total, approval) => total + approval.reminderCount,
      0,
    );
    const approvalRemainingMinutes =
      pendingApprovals.length === 0
        ? 0
        : Math.max(
            0,
            Math.ceil(
              (Math.min(
                ...pendingApprovals.map((approval) => approval.expiresAtMs),
              ) -
                nowMs) /
                60_000,
            ),
          );
    const sessionTitle = binding
      ? (findThreadTitle(threadPages, binding.threadId) ?? "当前会话")
      : null;
    const session = binding
      ? `${sessionTitle}（剩余 ${String(Math.max(1, Math.ceil((binding.expiresAtMs - nowMs) / 60_000)))} 分钟）`
      : "微信主会话";
    const hasPendingWork =
      knownActiveTasks.length > 0 ||
      queueCount > 0 ||
      pendingApprovals.length > 0;
    const connectionsHealthy =
      codexHealthy && arbitrationHealthy && this.#ilinkHealthy;
    return [
      `项目：${projectDisplayName(projectPath)}`,
      `会话：${session}`,
      `模型：${formatModelAndEffort(
        permissionMetadata ? stringField(permissionMetadata, "model") : undefined,
        permissionMetadata
          ? stringField(permissionMetadata, "reasoningEffort")
          : undefined,
      )}`,
      `权限：${permissionMetadata ? approvalsReviewerText(permissionMetadata) : "未知"}`,
      ...(!hasPendingWork ? ["状态：空闲"] : []),
      ...(knownActiveTasks.length > 0
        ? [
            `活动任务：${String(knownActiveTasks.length)}`,
            ...knownActiveTasks.map(
              (thread) => `- ${thread.title ?? thread.id} (${thread.id})`,
            ),
          ]
        : []),
      ...(queueCount > 0 ? [`队列：${String(queueCount)}`] : []),
      ...(notificationCount > 0
        ? [`通知回复窗口：${String(notificationCount)}`]
        : []),
      ...(pendingApprovals.length > 0
        ? [
            `待审批：${String(pendingApprovals.length)}（${
              retryingApprovalCount > 0
                ? `通知重试中：${String(retryingApprovalCount)}`
                : "微信接口已接收"
            }；发送尝试：${String(approvalDeliveryAttempts)}；提醒：${String(approvalReminderCount)}；最短剩余：${String(approvalRemainingMinutes)} 分钟）`,
          ]
        : []),
      connectionsHealthy
        ? "连接：正常"
        : `连接：Codex ${codexHealthy ? "正常" : "异常"}；仲裁${arbitrationHealthy ? "正常" : "关闭"}；微信${this.#ilinkHealthy ? "正常" : "异常"}`,
    ].join("\n");
  }

  #touchBinding(): void {
    const nowMs = this.#now();
    const binding = this.#state.getBinding(nowMs);
    if (!binding) return;
    this.#state.setBinding({
      ...binding,
      expiresAtMs: nowMs + this.#bindingIdleTimeoutMs(),
      updatedAtMs: nowMs,
    });
  }

  #bindingIdleTimeoutMinutes(): number {
    return this.#state.getBridgeSettings().sessionTimeoutMinutes;
  }

  #newBatchApprovalConfirmationCode(): string {
    for (;;) {
      const code = `B${randomBytes(3).toString("hex").slice(0, 5)}`.toUpperCase();
      if (this.#usedBatchApprovalConfirmationCodes.has(code)) continue;
      this.#usedBatchApprovalConfirmationCodes.add(code);
      return code;
    }
  }

  #readNewThreadPermissions(): ThreadPermissionSettings {
    try {
      const readPermissions = this.#newThreadPermissions;
      if (!readPermissions) throw new Error("E_DESKTOP_PERMISSION_SOURCE_MISSING");
      return readPermissions();
    } catch {
      throw new ControlCommandRejected(
        "无法读取 Codex Desktop 当前权限，未创建新会话。请先在 Desktop 选择权限后重试。",
      );
    }
  }

  #bindingIdleTimeoutMs(): number {
    return this.#bindingIdleTimeoutMinutes() * 60 * 1_000;
  }

  async #listThreadPages(archived: boolean): Promise<unknown[]> {
    const listThreads = this.#codex?.listThreads;
    if (!listThreads) throw new Error("thread listing is not configured");
    const pages: unknown[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    for (;;) {
      const page = await listThreads.call(this.#codex, {
        archived,
        ...(cursor ? { cursor } : {}),
      });
      pages.push(page);
      if (!page.nextCursor) return pages;
      if (seenCursors.has(page.nextCursor)) {
        throw new Error("thread list cursor cycle");
      }
      seenCursors.add(page.nextCursor);
      cursor = page.nextCursor;
    }
  }

  async #dispatchTurn(input: {
    contextToken: string;
    messageId: string;
    turnInput: DurableTurnInput;
  }): Promise<number> {
    if (!this.#scheduler || !this.#mainThreadId) {
      throw new Error("Bridge Codex dispatch is not configured");
    }

    const nowMs = this.#now();
    const serializedInput = serializeDurableTurnInput(input.turnInput);
    const currentBinding = this.#state.getBinding(nowMs);
    const route = routeInboundText({
      binding: currentBinding
        ? {
            expiresAtMs: currentBinding.expiresAtMs,
            threadId: currentBinding.threadId,
            updatedAtMs: currentBinding.updatedAtMs,
          }
        : null,
      bindingIdleTimeoutMs: this.#bindingIdleTimeoutMs(),
      mainThreadId: this.#mainThreadId,
      notificationWindows: this.#state
        .listLiveNotificationRoutes(nowMs)
        .map(({ deliveredAtMs, expiresAtMs, threadId }) => ({
          deliveredAtMs,
          expiresAtMs,
          threadId,
        })),
      nowMs,
      text: input.turnInput.text,
    });
    if (route.kind === "ambiguousNotificationRoute") {
      if (!this.#inbox.claim(input.messageId)) return 0;
      try {
        return await this.#replyToCommand(
          input.contextToken,
          input.messageId,
          "有多个可回复任务，请先用 p 选择项目，再用 s<n> 进入目标会话。",
        );
      } finally {
        await this.#inbox.cleanupMedia(this.#inbox.dedupeKey(input.messageId));
      }
    }
    const applyRouteBinding = (): void => {
      if (!route.binding) return;
      this.#state.setBinding({
        expiresAtMs: route.binding.expiresAtMs,
        projectPath:
          route.route === "binding" ? currentBinding?.projectPath ?? null : null,
        threadId: route.binding.threadId,
        updatedAtMs: nowMs,
      });
    };

    return this.#scheduler.dispatch({
      applyBinding: applyRouteBinding,
      body: serializedInput,
      contextToken: input.contextToken,
      dedupeKey: this.#inbox.dedupeKey(input.messageId),
      kind: "inbound",
      messageId: input.messageId,
      threadId: route.threadId,
    });
  }

  /** Called by both the exact Desktop Stop and periodic read-only recovery. */
  async finishDesktopQueueTurn(
    threadId: string,
    turn: Record<string, unknown>,
  ): Promise<boolean> {
    const operationId = desktopQueueOperationId(turn);
    const turnId = stringField(turn, "id");
    if (!operationId || !turnId) return false;
    const dispatch = this.#state.getDispatchIntent(operationId);
    if (!dispatch || dispatch.threadId !== threadId) return false;
    if (!isDesktopQueueDispatch(dispatch)) {
      return dispatch.turnId === turnId && dispatch.completedAtMs !== null;
    }
    // Another process sees a running turn as interrupted with no completion
    // timestamp. A read alone is insufficient evidence of interruption.
    if (!isTerminalTurnStatus(turn.status) ||
        (turn.status === "interrupted" && typeof turn.completedAt !== "number")) {
      return false;
    }
    const text = formatCodexTurnFailure(stringField(turn, "status"), objectField(turn, "error"), undefined)
      ?? finalAgentText({ turns: [turn] }, turnId) ?? CODEX_EMPTY_REPLY_TEXT;
    const { outbox } = this.#state.completeDispatchWithOutbox({
      completedAtMs: this.#now(),
      desktopQueueThreadId: threadId,
      operationId,
      outbox: this.#finalReplyInput(dispatch.contextToken, text, turnId, []),
      turnId,
    });
    await this.#inbox.cleanupMedia(dispatch.dedupeKey);
    await this.#sendFinalOutbox(outbox);
    return true;
  }

  async #reconcileDesktopQueue(dispatch: DispatchIntent): Promise<boolean> {
    if (!this.#codex?.readThread) return false;
    const { threadId, operationId } = dispatch;
    const { thread } = await this.#codex.readThread({ includeTurns: true, threadId });
    if (thread.id !== threadId || !Array.isArray(thread.turns)) return false;
    const turn = thread.turns.map(asObject)
      .find((item) => item && desktopQueueOperationId(item) === operationId);
    if (turn) return this.finishDesktopQueueTurn(threadId, turn);
    return await this.#scheduler?.expireDesktopQueue(dispatch) ?? false;
  }

  async #reconcileDispatchLeases(): Promise<void> {
    if (!this.#codex?.readThread || !this.#leases) return;
    let releasedWork = false;
    const leasedOperations = new Set<string>();

    for (const lease of this.#leases.listLeases()) {
      if (lease.owner === "desktop") {
        if (!lease.turnId) continue;
        let thread: Record<string, unknown> | undefined;
        try {
          thread = (await this.#codex.readThread({ includeTurns: true, threadId: lease.threadId })).thread;
        } catch {
          // The interrupted turn can be absent from the current branch.
        }
        if (thread?.id !== undefined && thread.id !== lease.threadId) continue;
        const turn = thread && findThreadTurn(thread, lease.turnId);
        if (turn && !isTerminalTurnStatus(turn.status)) continue;
        const stopped = turn && this.#leases.releaseStoppedDesktop({
          threadId: lease.threadId,
          turnId: lease.turnId,
        });
        const path = stringField(thread, "path") ?? null;
        if (stopped || this.#leases.releaseFromDesktopTranscript(lease, path)) {
          releasedWork = true;
        }
        continue;
      }
      leasedOperations.add(lease.operationId);
      if (this.#scheduler?.isSubmitting(lease.operationId)) continue;
      const dispatch = this.#state.getDispatchIntent(lease.operationId);
      if (!dispatch) {
        if (this.#activeControlOperationId(lease.threadId) === lease.operationId) {
          continue;
        }
        const compactOperation = this.#compactOperation(lease.threadId);
        let thread: Record<string, unknown>;
        try {
          thread = await this.#readThreadForReconciliation(lease.threadId);
        } catch {
          continue;
        }
        const leasedTurn = lease.turnId
          ? findThreadTurn(thread, lease.turnId)
          : null;
        const safeToRelease = lease.turnId
          ? isTerminalTurnStatus(leasedTurn?.status)
          : isExplicitlyIdleThread(thread);
        if (safeToRelease && this.#leases.release(lease)) {
          if (compactOperation?.operationId === lease.operationId) {
            this.#compactOperations.delete(lease.threadId);
            if (lease.turnId) {
              try {
                await this.#notifyCompactCompletion(
                  compactOperation.contextToken,
                  lease.turnId,
                  typeof leasedTurn?.status === "string"
                    ? leasedTurn.status
                    : null,
                );
              } catch {
                // The durable outbox retains the terminal notification.
              }
            }
          }
          releasedWork = true;
        }
        continue;
      }
      if (dispatch.threadId !== lease.threadId) continue;

      let thread: Record<string, unknown>;
      try {
        thread = await this.#readThreadForReconciliation(lease.threadId);
      } catch {
        if (dispatch.status === "accepted") {
          await this.#notifySlowDispatch(dispatch);
        }
        continue;
      }

      if (dispatch.status === "accepted") {
        if (dispatch.turnId === null || dispatch.turnId !== lease.turnId) continue;
        const turn = findThreadTurn(thread, dispatch.turnId);
        if (!turn || !isTerminalTurnStatus(turn.status)) {
          await this.#notifySlowDispatch(dispatch);
          continue;
        }
        if (dispatch.completedAtMs !== null && !this.#leases.release(lease)) {
          continue;
        }
        try {
          await this.ingestCodexEvent({
            method: "turn/completed",
            params: {
              threadId: lease.threadId,
              turn,
            },
          });
        } catch {
          // Completion state and the durable final-reply outbox are reconciled
          // independently on the next poll.
        }
        continue;
      }

      if (dispatch.status !== "unknown" || dispatch.completedAtMs !== null) {
        continue;
      }
      if (dispatch.turnId && lease.turnId && dispatch.turnId !== lease.turnId) {
        continue;
      }
      const turnId = dispatch.turnId ?? lease.turnId;
      if (turnId) {
        const turn = findThreadTurn(thread, turnId);
        if (!isTerminalTurnStatus(turn?.status)) continue;
        this.#state.markDispatchUnknown(dispatch.operationId, this.#now(), turnId);
      } else if (!isExplicitlyIdleThread(thread)) {
        continue;
      }
      if (!this.#leases.release(lease)) continue;
      this.#state.resolveUnknownDispatch(dispatch.operationId, this.#now());
      await this.#inbox.cleanupMedia(dispatch.dedupeKey);
      releasedWork = true;
    }

    for (const dispatch of this.#state.listUnresolvedDispatchIntents()) {
      if (isDesktopQueueDispatch(dispatch)) {
        if (!this.#scheduler?.isSubmitting(dispatch.operationId)) {
          try {
            if (await this.#reconcileDesktopQueue(dispatch)) releasedWork = true;
          } catch {
            // Keep the observation and outbox durable across temporary read failures.
          }
        }
        continue;
      }
      const threadLease = this.#leases.getLease(dispatch.threadId);
      if (
        leasedOperations.has(dispatch.operationId) ||
        this.#scheduler?.isSubmitting(dispatch.operationId) ||
        (threadLease !== null && dispatch.status !== "accepted") ||
        (dispatch.status !== "accepted" && dispatch.status !== "unknown")
      ) {
        continue;
      }
      let thread: Record<string, unknown>;
      try {
        thread = await this.#readThreadForReconciliation(dispatch.threadId);
      } catch {
        if (dispatch.status === "accepted") {
          await this.#notifySlowDispatch(dispatch);
        }
        continue;
      }
      if (!isExplicitlyIdleThread(thread)) continue;

      if (dispatch.status === "accepted") {
        if (dispatch.turnId === null) continue;
        const turn = findThreadTurn(thread, dispatch.turnId);
        if (!turn || !isTerminalTurnStatus(turn.status)) {
          await this.#notifySlowDispatch(dispatch);
          continue;
        }
        try {
          await this.ingestCodexEvent({
            method: "turn/completed",
            params: {
              threadId: dispatch.threadId,
              turn,
            },
          });
        } catch {
          // Completion state and the durable final-reply outbox are reconciled
          // independently on the next poll.
        }
        continue;
      }

      if (dispatch.turnId) {
        const turn = findThreadTurn(thread, dispatch.turnId);
        if (!isTerminalTurnStatus(turn?.status)) continue;
      }
      this.#state.resolveUnknownDispatch(dispatch.operationId, this.#now());
      await this.#inbox.cleanupMedia(dispatch.dedupeKey);
      releasedWork = true;
    }

    for (const observation of this.#state.listStoppedDesktopTurnObservations()) {
      let thread: Record<string, unknown>;
      try {
        thread = (await this.#codex.readThread({ includeTurns: true, threadId: observation.threadId })).thread;
      } catch {
        continue;
      }
      if (
        isTerminalTurnStatus(findThreadTurn(thread, observation.turnId)?.status) &&
        this.#state.releaseStoppedDesktopTurnObservation(observation)
      ) {
        releasedWork = true;
      }
    }

    if (releasedWork) await this.scheduleQueuedTurns();
  }

  #beginTyping(turnId: string, contextToken: string): void {
    if (this.#closing || !this.#ilink.sendTyping) return;
    const wasIdle = this.#typingTurns.size === 0;
    this.#typingTurns.add(turnId);
    this.#typingContextToken = contextToken;
    if (!wasIdle) return;

    this.#typingKeepalive = setInterval(() => {
      if (this.#typingTurns.size > 0) this.#queueTyping("typing");
    }, TYPING_KEEPALIVE_INTERVAL_MS);
    this.#typingKeepalive.unref();
    this.#queueTyping("typing");
  }

  #finishTyping(turnId: string): void {
    if (!this.#typingTurns.delete(turnId) || this.#typingTurns.size > 0) return;
    this.#clearTypingKeepalive();
    this.#queueTyping("cancel");
  }

  #finishAllTyping(): void {
    if (this.#typingTurns.size === 0) {
      this.#clearTypingKeepalive();
      return;
    }
    this.#typingTurns.clear();
    this.#clearTypingKeepalive();
    this.#queueTyping("cancel");
  }

  #restoreTyping(): void {
    for (const dispatch of this.#state.listUnresolvedDispatchIntents()) {
      if (
        dispatch.status === "accepted" &&
        dispatch.completedAtMs === null &&
        dispatch.turnId &&
        dispatch.contextToken
      ) {
        this.#beginTyping(dispatch.turnId, dispatch.contextToken);
      }
    }
  }

  #clearTypingKeepalive(): void {
    if (this.#typingKeepalive === undefined) return;
    clearInterval(this.#typingKeepalive);
    this.#typingKeepalive = undefined;
  }

  #queueTyping(status: "cancel" | "typing"): void {
    const contextToken = this.#typingContextToken;
    const sendTyping = this.#ilink.sendTyping;
    if (!contextToken || !sendTyping) return;

    this.#pendingTyping = { contextToken, status };
    if (this.#typingPumpRunning) return;
    this.#typingPumpRunning = true;
    void this.#pumpTyping(sendTyping);
  }

  async #pumpTyping(
    sendTyping: NonNullable<ILinkSender["sendTyping"]>,
  ): Promise<void> {
    try {
      while (this.#pendingTyping) {
        const pending = this.#pendingTyping;
        this.#pendingTyping = undefined;
        if (pending.status === "typing" && this.#typingTurns.size === 0) continue;
        try {
          await sendTyping.call(this.#ilink, {
            contextToken: pending.contextToken,
            session: this.#session,
            status: pending.status,
          });
        } catch {
          // Typing is best-effort UI state and must never affect turn delivery.
        }
      }
    } finally {
      this.#typingPumpRunning = false;
      if (this.#pendingTyping) {
        this.#typingPumpRunning = true;
        void this.#pumpTyping(sendTyping);
      }
    }
  }

  async #notifySlowDispatch(dispatch: DispatchIntent): Promise<void> {
    const current = this.#state.getDispatchIntent(dispatch.operationId);
    if (
      current?.status !== "accepted" ||
      current.completedAtMs !== null ||
      current.turnId === null ||
      current.turnId !== dispatch.turnId ||
      this.#now() - current.updatedAtMs < this.#slowTurnNoticeAfterMs
    ) {
      return;
    }
    const contextToken =
      current.contextToken ||
      this.#state.getILinkState(this.#session.botId)?.contextToken;
    if (!contextToken) return;
    try {
      await this.#send(
        contextToken,
        CODEX_SLOW_TURN_TEXT,
        `codex-ilink:${current.turnId}:slow`,
      );
    } catch {
      // The durable outbox retries the same one-time progress notice.
    }
  }

  async #ensureThread(threadId: string): Promise<void> {
    if (this.#codex?.ensureThread) {
      await this.#codex.ensureThread(threadId);
      return;
    }
    if (!this.#codex?.resumeThread) {
      throw new Error("Codex thread resume is not configured");
    }
    await this.#codex.resumeThread(threadId);
  }

  async #resumeThreadForControl(
    threadId: string,
  ): Promise<Record<string, unknown>> {
    if (!this.#codex?.resumeThread) {
      throw new Error("Codex thread resume is not configured");
    }
    return this.#codex.resumeThread(threadId);
  }

  async #readThreadForReconciliation(
    threadId: string,
  ): Promise<Record<string, unknown>> {
    if (!this.#codex?.readThread) {
      throw new Error("Codex thread reading is not configured");
    }
    if (this.#codex.ensureThread) await this.#codex.ensureThread(threadId);
    return (
      await this.#codex.readThread({ includeTurns: true, threadId })
    ).thread;
  }
}

function outboundMediaFailureText(error: unknown): string {
  if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
    return "路径不存在或不是文件";
  }
  const message = error instanceof Error ? error.message : String(error);
  if (message === "E_OUTBOUND_MEDIA_TOO_LARGE") return "文件超过 100 MB";
  if (message === "E_OUTBOUND_MEDIA_NOT_FILE") return "路径不存在或不是文件";
  if (message === "E_OUTBOUND_MEDIA_OUTSIDE_WORKSPACE") {
    return "文件不在当前任务工作区";
  }
  if (message === "E_OUTBOUND_MEDIA_LINK") return "不允许发送链接或硬链接";
  if (message === "E_OUTBOUND_MEDIA_CHANGED") return "文件在读取时发生变化";
  if (message === "E_OUTBOUND_MEDIA_PATH") return "本地路径格式不安全";
  return "本地路径无效或不可访问";
}

function finalAgentText(
  thread: Record<string, unknown>,
  turnId: string,
): string | null {
  const turns = Array.isArray(thread.turns) ? thread.turns : [];
  const turn = turns
    .map(asObject)
    .find((candidate) => stringField(candidate, "id") === turnId);
  const items = turn && Array.isArray(turn.items) ? turn.items : [];
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = asObject(items[index]);
    if (item?.type === "agentMessage" && item.phase === "final_answer") {
      const text = stringField(item, "text");
      if (text) return text;
    }
  }
  return null;
}

function formatCodexTurnFailure(
  status: unknown,
  completionError: Record<string, unknown> | undefined,
  remembered: CodexTurnFailure | undefined,
): string | null {
  const failure = completionError
    ? sanitizeCodexTurnFailure(completionError)
    : remembered;
  if (failure?.category === "network") {
    if (failure.httpStatusCode === 403) {
      return "❌ Codex 网络请求失败：上游服务拒绝访问（HTTP 403）。请稍后重试。";
    }
    return failure.httpStatusCode === undefined
      ? "❌ Codex 网络连接失败。请检查网络后重试。"
      : `❌ Codex 网络请求失败（HTTP ${String(failure.httpStatusCode)}）。请稍后重试。`;
  }
  if (status === "interrupted") {
    return "❌ Codex 任务已中断，未生成最终结果。请重试；详情请在 Codex Desktop 查看。";
  }
  if (status === "failed" || failure) {
    return "❌ Codex 执行失败。请稍后重试；详情请在 Codex Desktop 查看。";
  }
  return null;
}

function sanitizeCodexTurnFailure(
  error: Record<string, unknown>,
): CodexTurnFailure {
  const info = objectField(error, "codexErrorInfo");
  const httpStatusCode = codexHttpStatusCode(error);
  const networkVariants = new Set([
    "httpConnectionFailed",
    "responseStreamConnectionFailed",
    "responseStreamDisconnected",
    "responseTooManyFailedAttempts",
  ]);
  return {
    category:
      httpStatusCode !== undefined ||
      (info && Object.keys(info).some((key) => networkVariants.has(key)))
        ? "network"
        : "other",
    httpStatusCode,
  };
}

function codexHttpStatusCode(
  error: Record<string, unknown>,
): number | undefined {
  const info = objectField(error, "codexErrorInfo");
  const value = info
    ? Object.values(info)
        .map(asObject)
        .find((value) => typeof value?.httpStatusCode === "number")
        ?.httpStatusCode
    : undefined;
  return typeof value === "number" ? value : undefined;
}

function turnFailureKey(threadId: string, turnId: string): string {
  return JSON.stringify([threadId, turnId]);
}

function findThreadTurn(
  thread: Record<string, unknown>,
  turnId: string,
): Record<string, unknown> | undefined {
  const turns = Array.isArray(thread.turns) ? thread.turns : [];
  return turns
    .map(asObject)
    .find((candidate) => stringField(candidate, "id") === turnId);
}

function isTerminalTurnStatus(value: unknown): boolean {
  return value === "completed" || value === "failed" || value === "interrupted";
}

function isExplicitlyIdleThread(thread: Record<string, unknown>): boolean {
  if (thread.status === "idle") return true;
  const status = asObject(thread.status);
  return status?.type === "idle";
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function objectField(
  value: Record<string, unknown>,
  name: string,
): Record<string, unknown> | undefined {
  return asObject(value[name]);
}

function stringField(
  value: Record<string, unknown> | undefined,
  name: string,
): string | undefined {
  const field = value?.[name];
  return typeof field === "string" ? field : undefined;
}

function isModelCatalogEntry(value: unknown): value is ModelCatalogEntry {
  const model = asObject(value);
  return (
    typeof model?.defaultReasoningEffort === "string" &&
    typeof model.displayName === "string" &&
    typeof model.hidden === "boolean" &&
    typeof model.id === "string" &&
    model.id.length > 0 &&
    typeof model.model === "string" &&
    model.model.length > 0 &&
    Array.isArray(model.supportedReasoningEfforts) &&
    model.supportedReasoningEfforts.every((option) => {
      const effort = asObject(option);
      return (
        typeof effort?.description === "string" &&
        typeof effort.reasoningEffort === "string" &&
        effort.reasoningEffort.length > 0
      );
    })
  );
}

function formatModel(model: ModelCatalogEntry): string {
  return compactModelName(model.displayName, "-");
}

function formatModelAndEffort(
  model: string | undefined,
  effort: string | undefined,
): string {
  const name = model ? compactModelName(model, " ") : "未知";
  return effort ? `${name}-${effort}` : name;
}

function compactModelName(value: string, separator: " " | "-"): string {
  const withoutPrefix = value.trim().replace(/^gpt[-\s]+/iu, "");
  const match = /^(\d+(?:\.\d+)*)(?:[-_\s]+(.+))?$/u.exec(withoutPrefix);
  if (!match) return value;
  const family = match[2]
    ?.split(/[-_\s]+/u)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(separator);
  return family ? `${match[1]}${separator}${family}` : (match[1] as string);
}

function findModelByReference(
  models: readonly ModelCatalogEntry[],
  reference: string,
): ModelCatalogEntry | undefined {
  const normalized = reference.trim().toLowerCase();
  const exact = models.find(
    (model) =>
      model.id.toLowerCase() === normalized ||
      model.model.toLowerCase() === normalized ||
      model.displayName.toLowerCase() === normalized,
  );
  if (exact) return exact;

  const aliases = models.filter((model) => {
    const values = [model.id, model.model, model.displayName]
      .map((value) => value.toLowerCase())
      .flatMap((value) => [value, ...value.split(/[-_\s]+/u)]);
    return values.includes(normalized);
  });
  return aliases.length === 1 ? aliases[0] : undefined;
}

function controlFailureReply(
  error: unknown,
  fallback: string,
): ControlReplyResult {
  const writerBusy =
    "电脑上的 Codex 正在使用这条聊天，暂时无法执行这个命令。";
  return {
    ok: false,
    reply: error instanceof ControlCommandRejected
      ? error.reply
      : isThreadWriterConflict(error) ? writerBusy : fallback,
  };
}

function formatAmbiguousApprovals(
  approvals: readonly PendingApproval[],
): string {
  return [
    "当前有多个待审批：",
    ...approvals.map((approval) => `${approval.code}：${approval.summary}`),
    "逐条：y<code> / n<code>；批量：ya / na（需确认）。",
  ].join("\n");
}

function formatBatchApprovalConfirmation(
  approvals: readonly PendingApproval[],
  approved: boolean,
  confirmationCode: string,
): string {
  const command = approved ? "ya" : "na";
  const action = approved ? "批准" : "拒绝";
  return [
    `将${action}以下 ${String(approvals.length)} 个审批：`,
    ...approvals.map((approval) => `${approval.code}：${approval.summary}`),
    `两分钟内回复 ${command}#${confirmationCode} 确认；之后新增的审批不包含在内。`,
  ].join("\n");
}

function approvalsReviewerValue(
  metadata: Record<string, unknown>,
): string | null {
  const reviewer = metadata.approvalsReviewer;
  return typeof reviewer === "string" && reviewer.length > 0 ? reviewer : null;
}

function approvalsReviewerText(metadata: Record<string, unknown>): string {
  return approvalsReviewerValue(metadata) ?? "未知";
}

function projectDisplayName(projectPath: string | null): string {
  if (projectPath === null) return "无项目";
  const normalized = win32.normalize(projectPath);
  return win32.basename(normalized) || normalized;
}

function sameWindowsPath(left: string, right: string): boolean {
  return windowsPathKey(left) === windowsPathKey(right);
}

function windowsPathKey(path: string): string {
  const normalized = win32.normalize(path);
  const root = win32.parse(normalized).root;
  const withoutTrailing =
    normalized === root ? normalized : normalized.replace(/[\\/]+$/u, "");
  return withoutTrailing.toLocaleLowerCase("en-US");
}
