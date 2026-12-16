import { createHash } from "node:crypto";

import { AppServerRpcError, CodexOutcomeUnknownError, isThreadWriterConflict } from "../codex/protocol.ts";
import type { SqliteTurnLeaseStore, TurnLease } from "../coordination/turn-lease.ts";
import type { ILinkSession } from "../ilink/protocol.ts";
import type { CodexTurnStarter } from "./bridge.ts";
import { canQueueOnDesktop, desktopQueueClientId } from "./desktop-queue.ts";
import { inboundReplyClientId } from "./inbox.ts";
import type { DispatchIntent, OutboxItem, SqliteState } from "./sqlite-state.ts";
import {
  type DurableTurnInput,
  inboundFailureText,
  parseDurableTurnInput,
  serializeDurableTurnInput,
} from "./turn-input.ts";

const MAX_ACTIVE_BRIDGE_TURNS = 3;
const WRITER_WAIT_MS = 90_000;
export const CODEX_OUTCOME_UNKNOWN_TEXT =
  "E_CODEX_OUTCOME_UNKNOWN：提交结果未知，请在 Desktop 查看后决定是否重发。";
const CODEX_SUBMISSION_REJECTED_TEXT =
  "❌ Codex 提交失败：本次输入已被明确拒绝，未创建任务。请检查附件或输入后重试；详情请在 Codex Desktop 查看。";
const HOOK_GUARD_UNKNOWN_TEXT =
  "E_HOOK_GUARD：并发门禁未确认，结果状态未知，请在 Desktop 查看。";
const MISSING_THREAD_TEXT =
  "原会话尚未写入 Codex 历史，已失效；请使用 new 重新创建并发送。";
const CODEX_THREAD_RESUME_FAILED_TEXT =
  "❌ Codex 无法恢复目标任务，本条消息未执行。请在 Codex Desktop 确认任务可打开后重发。";
const WRITER_WAIT_TEXT =
  "原会话正在被另一个 Codex 进程占用。这条消息已排队，90 秒内释放会自动接续，请等后续回复。";
const WRITER_CONFLICT_TEXT =
  "❌ 等待原会话释放超时，本条消息未执行。当前未能使用 Codex 的消息队列，请稍后重发。";

type SchedulerOptions = {
  beginTyping(turnId: string, contextToken: string): void;
  bridgeInstanceId: string;
  cleanupMedia(dedupeKey: string): Promise<void>;
  codex: CodexTurnStarter;
  ensureThread(threadId: string): Promise<void>;
  isClosing(): boolean;
  leases: SqliteTurnLeaseStore;
  newId(): string;
  now(): number;
  persistUnknownDiagnostic(token: string, operationId: string, text: string): Promise<void>;
  send(contextToken: string, text: string, clientId?: string): Promise<boolean>;
  session: ILinkSession;
  state: SqliteState;
};

type Candidate = {
  body: string;
  contextToken: string;
  dedupeKey: string;
  threadId: string;
} & (
  | { kind: "inbound"; messageId: string; applyBinding(): void }
  | { kind: "queued"; id: number; createdAtMs: number; writerWaitUntilMs?: number }
);

type Outcome =
  | "submitted" | "unknown" | "rejected" | "stale" | "blocked" | "queued"
  | "waiting-for-writer";

/** Immediate and queued work share lease acquisition, thread setup, submission
 * and outcome handling. SQLite rechecks ownership and per-thread FIFO at commit. */
export class TurnScheduler {
  readonly #options: SchedulerOptions;
  readonly #inFlight = new Set<string>();

  constructor(options: SchedulerOptions) {
    this.#options = options;
  }

  isSubmitting(operationId: string): boolean {
    return this.#inFlight.has(operationId);
  }

  async dispatch(input: Extract<Candidate, { kind: "inbound" }>): Promise<number> {
    const { state, session, now, send } = this.#options;
    let outcome: Outcome;
    try {
      outcome = this.#busy(input.threadId) || state.peekQueuedTurn(input.threadId)
        ? "blocked"
        : await this.#tryStart(input);
      if ((outcome === "blocked" || outcome === "waiting-for-writer") && !this.#options.isClosing()) {
        const createdAtMs = now();
        const waiting = outcome === "waiting-for-writer";
        const outbox = waiting ? {
          body: WRITER_WAIT_TEXT,
          clientId: inboundReplyClientId(session.botId, input.messageId),
          contextToken: input.contextToken,
          createdAtMs,
          targetUserId: session.controllerUserId,
        } : undefined;
        const queued = state.enqueueInboundTurn({
          accountId: session.botId,
          body: waiting
            ? serializeDurableTurnInput({
                ...parseDurableTurnInput(input.body),
                writerWaitUntilMs: createdAtMs + WRITER_WAIT_MS,
              })
            : input.body,
          contextToken: input.contextToken,
          controllerUserId: session.controllerUserId,
          createdAtMs,
          dedupeKey: input.dedupeKey,
          messageId: input.messageId,
          ...(outbox ? { outbox } : {}),
          threadId: input.threadId,
        });
        if (!queued) return 0;
        input.applyBinding();
        if (outbox) {
          try {
            await send(outbox.contextToken, outbox.body, outbox.clientId);
          } catch {
            // The outbox owns retries for the committed waiting notice.
          }
          return 1;
        }
        await send(input.contextToken, `Queued #${queued.id}`);
        outcome = "queued";
      }
    } catch (error) {
      await this.drain();
      throw error;
    }
    if (outcome === "submitted" || outcome === "blocked" || outcome === "waiting-for-writer") return 0;
    if (outcome !== "unknown") await this.drain();
    return outcome === "stale" ? 0 : 1;
  }

  #busy(threadId: string): boolean {
    const { state } = this.#options;
    return state.countActiveDispatches() >= MAX_ACTIVE_BRIDGE_TURNS ||
      state.hasActiveDispatchForThread(threadId) ||
      state.getDesktopTurnObservation(threadId) !== null;
  }

  async drain(): Promise<void> {
    const { codex, state, session, now, isClosing } = this.#options;
    if (isClosing() || (!codex.ensureThread && !codex.resumeThread)) return;
    let rescan = true;
    while (rescan && !isClosing()) {
      rescan = false;
      for (const queued of state.listQueuedTurns()) {
        if (isClosing()) return;
        const contextToken = queued.contextToken ||
          state.getILinkState(session.botId)?.contextToken;
        if (!contextToken) continue;
        const head = state.peekQueuedTurn(queued.threadId);
        if (head?.id !== queued.id || head.dedupeKey !== queued.dedupeKey) continue;
        const candidate = { ...queued, contextToken, kind: "queued" as const };
        let input: DurableTurnInput;
        try {
          input = parseDurableTurnInput(queued.body);
        } catch {
          const rejected = await this.#rejectQueued(
            candidate, "invalid-input", inboundFailureText("invalid-media"),
          );
          if (!rejected) {
            rescan = true;
          }
          continue;
        }
        const waitUntilMs = input.writerWaitUntilMs;
        if (waitUntilMs !== undefined && now() >= waitUntilMs) {
          const rejected = await this.#rejectQueued(candidate, "writer-conflict", WRITER_CONFLICT_TEXT);
          if (!rejected) {
            rescan = true;
          }
          continue;
        }
        if (this.#busy(queued.threadId)) continue;
        const result = await this.#tryStart({
          ...candidate,
          ...(waitUntilMs !== undefined ? { writerWaitUntilMs: waitUntilMs } : {}),
        });
        if (result === "stale") rescan = true;
      }
    }
  }

  async #tryStart(input: Candidate): Promise<Outcome> {
    const { leases, bridgeInstanceId, now, newId, isClosing, ensureThread, state, session } =
      this.#options;
    if (isClosing()) return "blocked";
    const operationId = newId();
    const acquired = leases.tryAcquire({
      createdAtMs: now(),
      instanceId: bridgeInstanceId,
      operationId,
      owner: "bridge",
      threadId: input.threadId,
      turnId: null,
    });
    if (!acquired.acquired) return "blocked";
    const { lease } = acquired;
    // A concurrently running reconciliation must never treat a live resume
    // as an orphan, even before the pending dispatch has been committed.
    this.#inFlight.add(operationId);
    try {
      let useDesktopQueue = false;
      try {
        await ensureThread(input.threadId);
      } catch (error) {
        if (!isClosing()) {
          const conflict = isThreadWriterConflict(error, input.threadId);
          useDesktopQueue = conflict &&
            await canQueueOnDesktop(this.#options.codex, input.threadId, operationId);
          if (!useDesktopQueue && conflict && (input.kind === "inbound" ||
              now() < (input.writerWaitUntilMs ?? input.createdAtMs + WRITER_WAIT_MS))) {
            return leases.release(lease) ? "waiting-for-writer" : "stale";
          }
          if (!useDesktopQueue) return await this.#rejectResume(
            input,
            lease,
            conflict ? "writer-conflict" : isMissingThreadError(error) ? "missing-thread" : "resume-failed",
          );
        }
      }
      if (isClosing()) {
        leases.release(lease);
        return "blocked";
      }
      if (input.kind === "queued" && input.writerWaitUntilMs !== undefined &&
          now() >= input.writerWaitUntilMs) {
        void this.#options.codex.unsubscribeThread?.(input.threadId).catch(() => undefined);
        return await this.#rejectResume(input, lease, "writer-conflict");
      }

      const common = {
        contextToken: input.contextToken,
        createdAtMs: now(),
        dedupeKey: input.dedupeKey,
        desktopQueue: useDesktopQueue,
        lease,
        maxActiveDispatches: MAX_ACTIVE_BRIDGE_TURNS,
        operationId,
        threadId: input.threadId,
      };
      let admission;
      try {
        admission = input.kind === "queued"
          ? state.promoteQueuedTurnWithLease({ ...common, queuedTurnId: input.id })
          : state.admitInboundDispatchWithLease({
              ...common,
              accountId: session.botId,
              body: input.body,
              controllerUserId: session.controllerUserId,
              messageId: input.messageId,
            });
      } catch (error) {
        leases.release(lease);
        throw error;
      }
      if (admission.kind === "blocked") return "blocked";
      if (admission.kind === "terminal" || admission.kind === "stale") return "stale";
      if (input.kind === "inbound") input.applyBinding();
      if (admission.kind === "queued") {
        await this.#options.send(input.contextToken, `Queued #${admission.queued.id}`);
        return "queued";
      }
      if (useDesktopQueue) return await this.#submitToDesktop(admission.dispatch);
      return await this.#submit(admission.dispatch, lease);
    } finally {
      this.#inFlight.delete(operationId);
    }
  }

  async #rejectResume(
    input: Candidate,
    lease: TurnLease,
    reason: "missing-thread" | "resume-failed" | "writer-conflict",
  ): Promise<Outcome> {
    const { leases, now, session, state } = this.#options;
    const outbox = {
      body: reason === "missing-thread" ? MISSING_THREAD_TEXT :
        reason === "writer-conflict" ? WRITER_CONFLICT_TEXT : CODEX_THREAD_RESUME_FAILED_TEXT,
      clientId: input.kind === "inbound"
        ? inboundReplyClientId(session.botId, input.messageId)
        : queuedFailureClientId(input.dedupeKey, reason),
      contextToken: input.contextToken,
      createdAtMs: now(),
      targetUserId: session.controllerUserId,
    };
    let item;
    try {
      item = input.kind === "inbound"
        ? state.rejectInboundMessageAndReleaseLeaseWithOutbox({
            accountId: session.botId,
            controllerUserId: session.controllerUserId,
            lease,
            messageId: input.messageId,
            outbox,
          })
        : state.rejectQueuedTurnAndReleaseLeaseWithOutbox({
            dedupeKey: input.dedupeKey,
            lease,
            queuedTurnId: input.id,
            threadId: input.threadId,
            outbox,
          });
    } catch (failure) {
      leases.release(lease);
      throw failure;
    }
    if (!item) return "stale";
    if (reason === "missing-thread" && state.getBinding(now())?.threadId === input.threadId) {
      state.clearNavigationRoutes();
    }
    await this.#finishRejection(input.dedupeKey, item);
    return "rejected";
  }

  async #rejectQueued(
    input: Extract<Candidate, { kind: "queued" }>,
    reason: "invalid-input" | "writer-conflict",
    text: string,
  ): Promise<boolean> {
    const { now, session, state } = this.#options;
    const item = state.rejectQueuedTurnWithOutbox({
      dedupeKey: input.dedupeKey,
      queuedTurnId: input.id,
      threadId: input.threadId,
      outbox: {
        body: text,
        clientId: queuedFailureClientId(input.dedupeKey, reason),
        contextToken: input.contextToken,
        createdAtMs: now(),
        targetUserId: session.controllerUserId,
      },
    });
    if (!item) return false;
    await this.#finishRejection(input.dedupeKey, item);
    return true;
  }

  async #submitToDesktop(dispatch: DispatchIntent): Promise<Outcome> {
    const { codex, state, send } = this.#options;
    const { threadId, operationId, contextToken } = dispatch;
    if (!codex.queueTurn || dispatch.body === null) throw new Error("E_DESKTOP_QUEUE_INPUT");
    const input = parseDurableTurnInput(dispatch.body);
    const clientUserMessageId = desktopQueueClientId(operationId);
    try {
      await codex.queueTurn({
        ...(input.attachments.length ? { attachments: input.attachments } : {}),
        clientUserMessageId,
        text: input.text,
        threadId,
      });
    } catch (error) {
      if (error instanceof AppServerRpcError &&
          (error.code === -32600 || error.code === -32601 || error.code === -32602)) {
        await this.#rejectDesktopQueue(dispatch, "❌ Codex 未接受这条消息，请检查版本或附件后重试。");
        return "rejected";
      }
      // The request may have reached Codex. Observe by client ID, never replay.
      if (state.getDispatchIntent(operationId)?.status === "pending") {
        await send(
          contextToken,
          "还没确认电脑是否收到这条消息，正在核对，请先别重发。",
          clientUserMessageId + ":notice",
        );
        return "unknown";
      }
    }
    return "submitted";
  }

  async expireDesktopQueue(dispatch: DispatchIntent): Promise<boolean> {
    const { codex, now, state } = this.#options;
    const { threadId, operationId } = dispatch;
    if (now() - dispatch.createdAtMs < WRITER_WAIT_MS ||
        !codex.findQueuedTurn || !codex.deleteQueuedTurn) return false;
    const id = await codex.findQueuedTurn(threadId, desktopQueueClientId(operationId));
    if (id !== null) {
      // Never report a cancellation when Desktop won the dequeue race.
      if (!await codex.deleteQueuedTurn(threadId, id)) return false;
    } else if (now() - dispatch.createdAtMs < 2 * WRITER_WAIT_MS) {
      // Allow time for the owning process to persist a just-dequeued message.
      return false;
    }
    if (state.getDispatchIntent(operationId)?.status !== "pending") return false;
    await this.#rejectDesktopQueue(dispatch, id === null
      ? "⚠️ 未能在原聊天里确认这条消息的执行结果。为避免重复，已停止自动提交，请先核对聊天记录。"
      : "❌ 电脑一直没接到这条消息，已从原聊天的队列撤回，未执行。可以重发。");
    return true;
  }

  async #rejectDesktopQueue(dispatch: DispatchIntent, body: string): Promise<void> {
    const { state, now, session } = this.#options;
    const item = state.rejectPendingDispatchWithOutbox({
      operationId: dispatch.operationId,
      outbox: {
        body,
        clientId: desktopQueueClientId(dispatch.operationId) + ":rejected",
        contextToken: dispatch.contextToken,
        createdAtMs: now(),
        targetUserId: session.controllerUserId,
      },
    });
    await this.#finishRejection(dispatch.dedupeKey, item);
  }

  async #submit(dispatch: DispatchIntent, lease: TurnLease): Promise<Outcome> {
    const { contextToken, operationId, dedupeKey, threadId } = dispatch;
    const { leases, now, state, session, codex, persistUnknownDiagnostic } = this.#options;
    let turnId: string;
    try {
      // Always use the committed body, including when a queued snapshot raced promotion.
      if (dispatch.body === null) throw new Error("Missing dispatch body");
      const input = parseDurableTurnInput(dispatch.body);
      const started = await codex.startTurn({
        ...(input.attachments.length ? { attachments: input.attachments } : {}),
        clientUserMessageId: dedupeKey,
        text: input.text,
        threadId,
      });
      turnId = started.turn.id;
    } catch (error) {
      if (error instanceof CodexOutcomeUnknownError) {
        state.markDispatchUnknown(operationId, now());
        await persistUnknownDiagnostic(contextToken, operationId, CODEX_OUTCOME_UNKNOWN_TEXT);
        return "unknown";
      }
      const item = state.rejectPendingDispatchWithOutbox({
        operationId,
        outbox: {
          body: CODEX_SUBMISSION_REJECTED_TEXT,
          clientId: `codex-ilink:${operationId}:rejected`,
          contextToken,
          createdAtMs: now(),
          targetUserId: session.controllerUserId,
        },
      });
      if (!leases.release(lease)) throw new Error("E_BRIDGE_REJECTED_LEASE_RELEASE");
      await this.#finishRejection(dedupeKey, item);
      return "rejected";
    }
    leases.claimBridgeTurn({ instanceId: lease.instanceId, threadId, turnId });
    if (!leases.isHeldBy({ ...lease, turnId })) {
      state.markDispatchUnknown(operationId, now(), turnId);
      await persistUnknownDiagnostic(contextToken, operationId, HOOK_GUARD_UNKNOWN_TEXT);
      return "unknown";
    }
    state.markDispatchAccepted(operationId, turnId, now());
    this.#options.beginTyping(turnId, contextToken);
    return "submitted";
  }

  async #finishRejection(dedupeKey: string, item: OutboxItem): Promise<void> {
    await this.#options.cleanupMedia(dedupeKey);
    if (item.status === "confirmed") return;
    if (item.body === null) throw new Error("pending rejected reply has no body");
    try {
      await this.#options.send(item.contextToken, item.body, item.clientId);
    } catch {
      // Rejection and reply were committed together. The outbox owns replay.
    }
  }
}

function isMissingThreadError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no rollout found for thread id/iu.test(message);
}

function queuedFailureClientId(
  dedupeKey: string,
  reason: "invalid-input" | "missing-thread" | "resume-failed" | "writer-conflict",
): string {
  const identity = createHash("sha256")
    .update(dedupeKey, "utf8")
    .digest("hex")
    .slice(0, 32);
  return `codex-ilink:queued:${identity}:${reason}`;
}
