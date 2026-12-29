import {
  SqliteState,
  type NotificationRoute,
  type OutboxItem,
  type OutboxStats,
} from "./sqlite-state.ts";
import type { ILinkSender } from "./bridge.ts";
import { ILinkError, type ILinkSession } from "../ilink/protocol.ts";
import type { DeliveryFailure, PipelineStats } from "./recovery-store.ts";
import { parseDesktopNotificationClientId } from "./desktop-notification-identity.ts";
import { dispatchOutboxItem } from "./outbox-delivery.ts";
import { deliveryPriority, planDesktopSummary } from "./notification-backlog.ts";
import { WECHAT_FINAL_MAX_MESSAGES } from "./wechat-output.ts";

export type OutboxDrainResult = {
  confirmed: number;
  deferred: number;
  failed: number;
};

export type DeliveryStatus = OutboxStats & { failure?: DeliveryFailure; stages?: PipelineStats };

const MAX_RETRY_DELAY_MS = 15 * 60_000;
function nextDelay(previous: DeliveryFailure | undefined): number {
  return previous
    ? Math.min((previous.retryAtMs - previous.atMs) * 2, MAX_RETRY_DELAY_MS)
    : 30_000;
}

// The control pipe must never receive a raw error, client ID or server text.
function deliveryFailure(error: unknown, atMs: number, delay: number): DeliveryFailure {
  const timing = { atMs, retryAtMs: atMs + delay };
  if (!(error instanceof ILinkError)) return { ...timing, kind: "other" };
  return {
    ...timing,
    kind: error.kind,
    ...(Number.isSafeInteger(error.ret) ? { ret: error.ret! } : {}),
    ...(Number.isSafeInteger(error.errcode) ? { errcode: error.errcode! } : {}),
    ...(Number.isSafeInteger(error.httpStatus) ? { httpStatus: error.httpStatus! } : {}),
  };
}

export type OutboxWorkerOptions = {
  deferNotifications?: () => boolean;
  ilink: ILinkSender;
  maxAttempts?: number;
  now: () => number;
  outboundDirectory?: string;
  onDeliveryHealth?: (healthy: boolean) => void;
  onConfirmed?: (
    item: Pick<
      OutboxItem,
      "body" | "clientId" | "contextToken" | "targetUserId"
    >,
    confirmedAtMs: number,
  ) => void;
  routeOnConfirmed?: (
    item: Pick<OutboxItem, "clientId">,
    confirmedAtMs: number,
  ) => NotificationRoute | null;
  session: ILinkSession;
  sleep?: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
  state: SqliteState;
};

/** Replays durable pending sends with one stable iLink client_id. */
export class OutboxWorker {
  readonly #deferred: Map<string, DeliveryFailure>;
  readonly #deferNotifications: OutboxWorkerOptions["deferNotifications"];
  #channelBackoff: DeliveryFailure | undefined;
  #inputVersion = 0;
  #checkBacklog = true;
  readonly #ilink: ILinkSender;
  readonly #maxAttempts: number;
  readonly #now: () => number;
  readonly #outboundDirectory: string | undefined;
  readonly #onConfirmed: OutboxWorkerOptions["onConfirmed"];
  readonly #onDeliveryHealth: OutboxWorkerOptions["onDeliveryHealth"];
  readonly #routeOnConfirmed: OutboxWorkerOptions["routeOnConfirmed"];
  readonly #session: ILinkSession;
  readonly #sleep: NonNullable<OutboxWorkerOptions["sleep"]>;
  readonly #state: SqliteState;
  #draining: Promise<OutboxDrainResult> | undefined;
  #rescan = false;

  constructor(options: OutboxWorkerOptions) {
    this.#deferNotifications = options.deferNotifications;
    this.#ilink = options.ilink;
    this.#maxAttempts = options.maxAttempts ?? 3;
    this.#now = options.now;
    this.#outboundDirectory = options.outboundDirectory;
    this.#onConfirmed = options.onConfirmed;
    this.#onDeliveryHealth = options.onDeliveryHealth;
    this.#routeOnConfirmed = options.routeOnConfirmed;
    this.#session = options.session;
    this.#sleep = options.sleep ?? abortableSleep;
    this.#state = options.state;
    const saved = this.#state.recovery.deliveryFailures();
    this.#deferred = saved.deferred;
    this.#channelBackoff = saved.channelBackoff;
    if (this.#deferred.size) this.#onDeliveryHealth?.(false);
    if (!Number.isSafeInteger(this.#maxAttempts) || this.#maxAttempts < 1) {
      throw new Error("E_OUTBOX_ATTEMPTS");
    }
  }

  drain(signal?: AbortSignal): Promise<OutboxDrainResult> {
    if (this.#draining) return this.#draining;
    const draining = this.#drain(signal).finally(() => {
      if (this.#draining === draining) this.#draining = undefined;
    });
    this.#draining = draining;
    return draining;
  }

  async settled(): Promise<void> {
    await this.#draining?.catch(() => undefined);
  }

  status(): DeliveryStatus {
    const stages = this.#state.recovery.pipelineStats(this.#now());
    if (this.#channelBackoff && this.#channelBackoff.retryAtMs > this.#now()) {
      return { ...this.#state.outboxStats(), stages, failure: this.#channelBackoff };
    }
    let failure: DeliveryFailure | undefined;
    for (const item of this.#deferred.values()) {
      if (!failure || item.atMs > failure.atMs) failure = item;
    }
    return { ...this.#state.outboxStats(), stages, ...(failure ? { failure } : {}) };
  }

  /** A message may have been committed after the current snapshot was read. */
  wake(signal?: AbortSignal): void {
    if (this.#draining) {
      this.#rescan = true;
      return;
    }
    void this.drain(signal).catch(() => undefined);
  }

  /** Allows one new bounded retry cycle after genuine controller activity. */
  resetDeferred(): number {
    const count = this.#deferred.size;
    if (count) this.#state.recovery.resetDelivery();
    this.#inputVersion++;
    this.#checkBacklog = true;
    this.#channelBackoff = undefined;
    this.#deferred.clear();
    return count;
  }

  async #drain(signal?: AbortSignal): Promise<OutboxDrainResult> {
    const result: OutboxDrainResult = { confirmed: 0, deferred: 0, failed: 0 };
    do {
      this.#rescan = false;
      await this.#sendSnapshot(result, signal);
    } while (this.#rescan && !signal?.aborted);
    return result;
  }

  #snapshot(holdNotifications: boolean) {
    let items = this.#state.listPendingOutboxHeaders();
    if (this.#checkBacklog && !holdNotifications) {
      const { lastInboundAtMs } = this.#state.outboxStats();
      const context = this.#state.getILinkState(this.#session.botId)?.contextToken;
      if (lastInboundAtMs !== null && context && items.length > 1) {
        const plan = planDesktopSummary(
          items, lastInboundAtMs, this.#session.controllerUserId, context, this.#now(),
        );
        if (plan) {
          this.#state.replacePendingWithSummary(plan.clientIds, plan.summary);
          for (const id of plan.clientIds) this.#deferred.delete(id);
          items = this.#state.listPendingOutboxHeaders();
        }
      }
      this.#checkBacklog = false;
    }
    // Only jump the queue when a command has actually been refused. Keep
    // independent task results in their normal order during network recovery.
    const hasRefusals = items.some(item => item.refusals > 0);
    const pending = items.map((item) => ({
      item, priority: hasRefusals && item.queryGroup && !item.refusals ? -1 : deliveryPriority(item.clientId),
    }));
    // Stable sort preserves creation order and multipart order within a class.
    return pending.sort((a, b) => a.priority - b.priority);
  }

  async #sendSnapshot(result: OutboxDrainResult, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const inputVersion = this.#inputVersion;
    if (this.#channelBackoff && this.#channelBackoff.retryAtMs > this.#now()) {
      result.deferred += this.#state.outboxStats().pending;
      return;
    }
    // A reply can be in flight when dispatch finishes. A held snapshot
    // must never continue into the still-uncompacted notification backlog.
    const holdNotifications = this.#deferNotifications?.() ?? false;
    const pending = this.#snapshot(holdNotifications);
    const blockedGroups = new Set<string>();
    let refused = false;
    messages: for (const [index, { item, priority }] of pending.entries()) {
      if (signal?.aborted) throw signal.reason;
      if (inputVersion !== this.#inputVersion ||
          (holdNotifications && (priority > 0 || item.refusals > 0))) {
        result.deferred += pending.length - index;
        return;
      }
      // Transient errors preserve order within one batch of identical queries.
      // A refused payload must never hold a later diagnostic hostage.
      const group = item.queryGroup ? (item.refusals ? null : item.queryGroup) : orderedDeliveryGroup(item.clientId);
      if (
        (this.#deferred.get(item.clientId)?.retryAtMs ?? 0) > this.#now() ||
        (group !== null && blockedGroups.has(group))
      ) {
        if (group !== null) blockedGroups.add(group);
        result.deferred += 1;
        continue;
      }

      let lastError: unknown;
      for (let attempt = 1; attempt <= this.#maxAttempts; attempt += 1) {
        if (inputVersion !== this.#inputVersion) {
          result.deferred += pending.length - index;
          return;
        }
        try {
          const current = this.#state.getOutbox(item.clientId);
          if (!current || current.status === "confirmed") {
            this.#deferred.delete(item.clientId);
            continue messages;
          }
          const contextToken = current.contextToken ||
            this.#state.getILinkState(this.#session.botId)?.contextToken;
          if (!contextToken || current.body === null) {
            if (group !== null) blockedGroups.add(group);
            result.deferred += 1;
            continue messages;
          }
          const dispatched = await dispatchOutboxItem({
            contextToken,
            ilink: this.#ilink,
            item: current,
            ...(this.#outboundDirectory
              ? { outboundDirectory: this.#outboundDirectory }
              : {}),
            session: this.#session,
            ...(signal ? { signal } : {}),
            state: this.#state,
          }).catch(error => {
            if (!signal?.aborted) this.#state.metrics.failed(item.clientId, this.#now());
            throw error;
          });
          const confirmedAtMs = this.#now();
          const route =
            this.#routeOnConfirmed?.(dispatched, confirmedAtMs) ?? undefined;
          this.#state.confirmOutbox(item.clientId, confirmedAtMs, route, dispatched.serverMessageId);
          this.#channelBackoff = undefined;
          refused = false;
          this.#deferred.delete(item.clientId);
          try {
            this.#onConfirmed?.(dispatched, confirmedAtMs);
            this.#onDeliveryHealth?.(this.#deferred.size === 0);
          } catch {
            // Delivery is already accepted and must never be retried merely
            // because an optional local post-confirmation hook failed.
          }
          result.confirmed += 1;
          continue messages;
        } catch (error) {
          if (signal?.aborted) throw error;
          lastError = error;
          if (error instanceof ILinkError && error.kind === "auth-expired") {
            throw error;
          }
          if (error instanceof ILinkError && error.kind === "send-refused") break;
          if (attempt < this.#maxAttempts) {
            await this.#sleep(250 * 2 ** (attempt - 1), signal);
          }
        }
      }
      if (inputVersion !== this.#inputVersion) {
        result.deferred += pending.length - index;
        return;
      }
      const previous = this.#deferred.get(item.clientId);
      const failure = deliveryFailure(lastError, this.#now(), nextDelay(previous));
      const channel = refused && failure.kind === "send-refused"
        ? deliveryFailure(lastError, failure.atMs, nextDelay(this.#channelBackoff))
        : undefined;
      const disposition = this.#state.recovery.recordFailure(item.clientId, failure, channel);
      if (disposition === "gone") continue;
      if (disposition === "isolated") {
        result.failed++;
        this.#deferred.delete(item.clientId);
        this.#channelBackoff = undefined;
        this.#onDeliveryHealth?.(this.#deferred.size === 0);
        refused = false;
        continue;
      }
      this.#deferred.set(item.clientId, failure);
      if (group !== null && !(item.queryGroup && failure.kind === "send-refused")) blockedGroups.add(group);
      result.failed += 1;
      // One refusal may be specific to the payload. Two independent
      // refusals in a row are enough to back off the shared channel.
      if (channel) {
        this.#channelBackoff = channel;
        result.deferred += pending.length - index - 1;
        this.#onDeliveryHealth?.(false);
        return;
      }
      refused = failure.kind === "send-refused";
      this.#onDeliveryHealth?.(this.#deferred.size === 0);
    }
  }
}

function orderedDeliveryGroup(clientId: string): string | null {
  // One controller. Preserve command order across retry cycles without
  // delaying independent task results and notifications.
  if (clientId.startsWith("codex-ilink:inbound:") && clientId.endsWith(":reply")) {
    return "inbound";
  }
  const bridge = /^(codex-ilink:[^:]+:final)(?::part:(\d+))?$/u.exec(clientId);
  const baseClientId = bridge?.[1];
  const part = bridge?.[2];
  const partNumber = part === undefined ? null : Number(part);
  if (
    baseClientId &&
    (partNumber === null ||
      (Number.isSafeInteger(partNumber) &&
        partNumber >= 1 &&
        partNumber <= WECHAT_FINAL_MAX_MESSAGES))
  ) {
    return baseClientId;
  }
  return parseDesktopNotificationClientId(clientId)?.baseClientId ?? null;
}

function abortableSleep(
  milliseconds: number,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const finish = (): void => {
      signal?.removeEventListener("abort", abort);
      resolve();
    };
    const timer = setTimeout(finish, milliseconds);
    const abort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", abort, { once: true });
    // A later caller can join drain(), so the retry must keep the process alive
    // until the shared promise settles on every supported Node version.
  });
}
