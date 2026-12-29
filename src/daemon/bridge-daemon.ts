import { mkdirSync } from "node:fs";

import {
  BridgeEngine,
  type CodexEvent,
  type CodexTurnStarter,
  type BridgeEngineOptions,
  type InboundMediaPort,
  type ILinkSender,
} from "../bridge/bridge.ts";
import {
  SqliteState,
  type TerminalNotificationJob,
} from "../bridge/sqlite-state.ts";
import { OutboxWorker, type DeliveryStatus } from "../bridge/outbox-worker.ts";
import { SqliteTurnLeaseStore } from "../coordination/turn-lease.ts";
import { desktopQueueOperationId } from "../bridge/desktop-queue.ts";
import {
  DesktopNotifier,
  desktopNotificationRoute,
  terminalNotificationOrigin,
  type DesktopTerminalStatus,
} from "./desktop-notifier.ts";
import { BackgroundWorker } from "./background-worker.ts";
import { heartbeatTerminalDecision } from "./heartbeat-notification.ts";
import {
  isFinalDesktopNotificationPart,
  parseDesktopNotificationClientId,
  type TerminalNotificationOrigin,
} from "../bridge/desktop-notification-identity.ts";
import type { HookDecision, HookDelivery, HookEvent } from "../hooks/hook-receiver.ts";
import type { ThreadPermissionSettings } from "../codex/protocol.ts";
import {
  ILinkError,
  type GetUpdatesResult,
  type ILinkSession,
} from "../ilink/protocol.ts";
import type {
  PresenceObservation,
  PresenceState,
} from "../windows/presence.ts";
import {
  outboundMediaDirectory,
  outboundMediaPathKey,
  parseOutboundPayload,
  OUTBOUND_PAYLOAD_PREFIX,
  pruneOutboundMediaSnapshots,
} from "../media/outbound-media.ts";

export type DaemonCodexPort = CodexTurnStarter & {
  close(): void;
  onEvent(listener: (event: CodexEvent) => void): () => void;
  readThread(input: {
    includeTurns: boolean;
    threadId: string;
  }): Promise<{ thread: Record<string, unknown> }>;
  resumeThread(
    threadId: string,
  ): Promise<Record<string, unknown> & { thread: { id: string } }>;
  setThreadName(input: { name: string; threadId: string }): Promise<unknown>;
  startThread(
    cwd: string,
    permissions?: ThreadPermissionSettings,
  ): Promise<{ thread: { id: string } }>;
};

export type DaemonILinkPort = ILinkSender & {
  getUpdates(input: {
    cursor: string;
    session: ILinkSession;
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<GetUpdatesResult>;
  notifyStart?(input: { session: ILinkSession }): Promise<void>;
  notifyStop?(input: { session: ILinkSession }): Promise<void>;
};

export type HookReceiverPort = {
  close(): Promise<void>;
  drainSpool(): Promise<number>;
  start(): Promise<void>;
  stopAccepting?(): Promise<void> | void;
};

export type ActiveTaskCounterPort = {
  setActiveTaskCount(count: number): Promise<void>;
};

export type DaemonMediaPort = InboundMediaPort & {
  prune(activeDedupeKeys: ReadonlySet<string>): Promise<number>;
};

type WorkerName = "dispatch" | "maintenance" | "delivery";

export type BridgeDaemonOptions = {
  background?: {
    signal: AbortSignal;
    onError?: (worker: WorkerName, error: unknown) => void;
  };
  activeTaskCounter?: ActiveTaskCounterPort;
  bridgeInstanceId: string;
  codex: DaemonCodexPort;
  eventQuiesceTimeoutMs?: number;
  hookReceiver: HookReceiverPort;
  ilink: DaemonILinkPort;
  inboxDirectory: string;
  leases: SqliteTurnLeaseStore;
  listProjects?: BridgeEngineOptions["listProjects"];
  media?: DaemonMediaPort;
  newThreadPermissions?: () => ThreadPermissionSettings;
  newId: () => string;
  now: () => number;
  onLifecycleWarning?: (
    operation: "notifyStart" | "notifyStop",
    error: unknown,
  ) => void;
  presence?: () => Promise<PresenceState>;
  presenceObservation?: () => Promise<PresenceObservation>;
  session: ILinkSession;
  state: SqliteState;
};

const DEFAULT_EVENT_QUIESCE_TIMEOUT_MS = 10_000;
// Give command replies first access to the channel. A stalled Codex call
// must not indefinitely suppress independently scheduled notifications.
const REPLY_PRIORITY_WAIT_MS = 15_000;
const TRANSPORT_MAINTENANCE_INTERVAL_MS = 60 * 60 * 1_000;
const TERMINAL_NOTIFICATION_RECONCILE_BATCH_SIZE = 4;
const INTERRUPTED_CONFIRMATION_READS = 5;
type TerminalNotificationEvidence = TerminalNotificationJob["evidence"];

export class BridgeDaemon {
  readonly #options: BridgeDaemonOptions;
  #bridge: BridgeEngine | undefined;
  readonly #codexEventTasks = new Set<Promise<unknown>>();
  readonly #liveStops = new Map<string, Promise<void>>();
  #terminalNotifier: DesktopNotifier | undefined;
  #outbox: OutboxWorker | undefined;
  #deliveryAfterInbox: { untilMs: number } | undefined;
  #nextTransportMaintenanceAtMs = 0;
  #started = false;
  #finalDeliveryRequested = false;
  #workers: Record<WorkerName, BackgroundWorker> | undefined;
  #shutdown = new AbortController();
  #terminalNotificationJobOffset = 0;
  #unsubscribe: (() => void) | undefined;

  constructor(options: BridgeDaemonOptions) {
    this.#options = options;
  }

  deliveryStatus(): DeliveryStatus | undefined {
    return this.#outbox?.status();
  }

  async start(): Promise<void> {
    if (this.#started) return;
    this.#shutdown = new AbortController();
    this.#finalDeliveryRequested = false;
    mkdirSync(this.#options.inboxDirectory, { recursive: true });
    const outboundDirectory = outboundMediaDirectory(
      this.#options.inboxDirectory,
    );
    const startupNowMs = this.#options.now();
    this.#maintainTransportState(startupNowMs);

    try {
      const retainedPathKeys = new Set(
        this.#options.state.listOutboundAttachmentPathKeys(),
      );
      for (const body of this.#options.state.pendingPayloads(OUTBOUND_PAYLOAD_PREFIX)) {
        try {
          const payload = parseOutboundPayload(body);
          if (payload.type === "local-media" && payload.staged === true) {
            retainedPathKeys.add(outboundMediaPathKey(payload.path));
          }
        } catch {
          // A malformed outbox item is not a reference to a trusted snapshot.
        }
      }
      pruneOutboundMediaSnapshots({
        exportRoot: outboundDirectory,
        retainedPathKeys,
      });
    } catch {
      // Only trusted UUID snapshots are pruned; startup retries any cleanup.
    }

    let mainThreadId = this.#options.state.getBridgeSettings().mainThreadId;
    if (!mainThreadId) {
      if (!this.#options.newThreadPermissions) {
        throw new Error("Desktop permission source is not configured");
      }
      const started = await this.#options.codex.startThread(
        this.#options.inboxDirectory,
        this.#options.newThreadPermissions(),
      );
      mainThreadId = started.thread.id;
      await this.#options.codex.setThreadName({
        name: "微信主会话",
        threadId: mainThreadId,
      });
      this.#options.state.setMainThreadId(mainThreadId);
    }

    if (this.#options.media) {
      try {
        await this.#options.media.prune(
          new Set(this.#options.state.listActiveTurnDedupeKeys()),
        );
      } catch {
        // Media cleanup is retried on the next start and cannot block the
        // transport from recovering already durable work.
      }
    }

    this.#bridge = new BridgeEngine({
      bridgeInstanceId: this.#options.bridgeInstanceId,
      codex: this.#options.codex,
      ilink: this.#options.ilink,
      inboxDirectory: this.#options.inboxDirectory,
      leases: this.#options.leases,
      mainThreadId,
      wakeOutbox: () => this.#wakeDelivery(),
      newId: this.#options.newId,
      ...(this.#options.newThreadPermissions
        ? { newThreadPermissions: this.#options.newThreadPermissions }
        : {}),
      now: this.#options.now,
      ...(this.#options.listProjects
        ? { listProjects: this.#options.listProjects }
        : {}),
      ...(this.#options.media ? { media: this.#options.media } : {}),
      session: this.#options.session,
      state: this.#options.state,
    });
    this.#terminalNotifier = new DesktopNotifier({
      now: this.#options.now,
      ...(this.#options.presence ? { presence: this.#options.presence } : {}),
      readThread: (input) => this.#options.codex.readThread(input),
      session: this.#options.session,
      state: this.#options.state,
    });
    this.#outbox = new OutboxWorker({
      deferNotifications: () => this.#deliveryAfterInbox !== undefined &&
        this.#options.now() < this.#deliveryAfterInbox.untilMs,
      ilink: this.#options.ilink,
      onDeliveryHealth: (healthy) => this.#bridge?.recordDeliveryHealth(healthy),
      now: this.#options.now,
      outboundDirectory,
      routeOnConfirmed: (item, confirmedAtMs) => {
        const source = parseDesktopNotificationClientId(item.clientId);
        return source?.replyable &&
          isFinalDesktopNotificationPart(item.clientId, (clientId) =>
            Boolean(this.#options.state.getOutbox(clientId)),
          )
          ? desktopNotificationRoute(
              source.threadId,
              source.turnId,
              confirmedAtMs,
              source.origin,
            )
          : null;
      },
      session: this.#options.session,
      state: this.#options.state,
    });
    this.#unsubscribe = this.#options.codex.onEvent((event) => {
      const bridge = this.#bridge;
      if (!bridge) return;
      const task = bridge
        .ingestCodexEvent(event)
        .finally(() => this.#syncActiveTaskCount())
        .catch(() => undefined);
      this.#codexEventTasks.add(task);
      void task.then(() => {
        this.#codexEventTasks.delete(task);
      });
    });
    this.#options.state.enableArbitration(this.#options.bridgeInstanceId);
    this.#options.state.pruneExpiredDesktopObservationTombstones(
      startupNowMs,
    );
    this.#started = true;
    await this.#notifyILinkLifecycle("notifyStart");
    if (this.#options.background) {
      this.#deliveryAfterInbox = { untilMs: this.#options.now() + REPLY_PRIORITY_WAIT_MS };
      this.#createWorkers(this.#options.background);
      await this.#bridge.restorePendingWork();
    }
    await this.#options.hookReceiver.start();
    await this.#options.hookReceiver.drainSpool();
    if (this.#workers) {
      for (const worker of Object.values(this.#workers)) worker.wake();
      return;
    }
    await this.#reconcileTerminalNotificationJobs();
    await this.#allowStartupAuthPause(() => this.#outbox?.drain());
    await this.#reconcilePendingDesktopNotifications();
    await this.#allowStartupAuthPause(() => this.#outbox?.drain());
    try {
      await this.#allowStartupAuthPause(() => this.#bridge?.recoverPendingWork());
    } finally {
      await this.#syncActiveTaskCount();
    }
  }

  async #allowStartupAuthPause(
    operation: () => Promise<unknown> | undefined,
  ): Promise<void> {
    try {
      await operation();
    } catch (error) {
      if (!(error instanceof ILinkError) || error.kind !== "auth-expired") {
        throw error;
      }
    }
  }

  #createWorkers(background: NonNullable<BridgeDaemonOptions["background"]>): void {
    const signal = AbortSignal.any([background.signal, this.#shutdown.signal]);
    const worker = (
      name: WorkerName,
      intervalMs: number,
      run: (signal: AbortSignal) => Promise<unknown>,
    ) => new BackgroundWorker(signal, intervalMs, run, (error) => {
      if (error instanceof ILinkError && error.kind === "auth-expired") return;
      background.onError?.(name, error);
    });
    this.#workers = {
      dispatch: worker("dispatch", 5_000, async () => {
        try {
          await this.#processInbox();
          await this.#bridge?.scheduleQueuedTurns();
        } finally {
          await this.#syncActiveTaskCount();
        }
      }),
      maintenance: worker("maintenance", 15_000, (signal) => this.#maintain(signal)),
      delivery: worker("delivery", 5_000, async (signal) => this.#outbox?.drain(signal)),
    };
  }

  #wakeDelivery(): void {
    if (this.#shutdown.signal.aborted || this.#options.background?.signal.aborted) {
      this.#finalDeliveryRequested = true;
      return;
    }
    if (this.#workers) this.#workers.delivery.wake();
    else this.#outbox?.wake(this.#shutdown.signal);
  }

  async #maintain(signal?: AbortSignal): Promise<void> {
    const now = this.#options.now();
    this.#maintainTransportState(now);
    this.#options.state.pruneExpiredDesktopObservationTombstones(now);
    await this.#options.hookReceiver.drainSpool();
    await this.#reconcileTerminalNotificationJobs(signal);
    if (signal?.aborted) return;
    await this.#bridge?.reconcilePendingWork();
    await this.#reconcilePendingDesktopNotifications();
    await this.#syncActiveTaskCount();
  }

  async #processInbox(): Promise<number> {
    // A prompt can be spooled between the session selection and the next
    // message. Observe it before every admission, even during startup replay.
    const pending = this.#deliveryAfterInbox;
    try {
      return await this.#bridge?.drainInbox(async () => {
        await this.#options.hookReceiver.drainSpool();
      }) ?? 0;
    } finally {
      // A newer batch may have arrived while this pass was processing an
      // earlier snapshot. Only its own dispatch pass can lift the barrier.
      if (pending && pending === this.#deliveryAfterInbox) {
        this.#deliveryAfterInbox = undefined;
        this.#workers?.delivery.wake();
      }
    }
  }

  async pollOnce(signal?: AbortSignal): Promise<{ accepted: number; sent: number }> {
    if (!this.#started || !this.#bridge) {
      throw new Error("Bridge daemon is not started");
    }
    // Single-step callers run the same work inline. The Windows host runs
    // independent workers, leaving only durable intake on the long-poll path.
    if (!this.#workers) {
      await this.#maintain(signal);
      await this.#outbox?.drain(signal);
    }
    const cursor =
      this.#options.state.getILinkState(this.#options.session.botId)?.cursor ?? "";
    const updates = await this.#options.ilink.getUpdates({
      cursor,
      session: this.#options.session,
      ...(signal ? { signal } : {}),
    });
    if (!this.#workers) await this.#options.hookReceiver.drainSpool();
    const wakeInbox = () => {
      // Let a command such as st enqueue its reply before releasing old
      // notifications. Polling and direct replies remain independent.
      this.#deliveryAfterInbox = { untilMs: this.#options.now() + REPLY_PRIORITY_WAIT_MS };
      this.#outbox?.resetDeferred();
      this.#workers?.dispatch.wake();
    };
    const accepted = updates.kind === "timeout" ? 0
      : await this.#bridge.acceptBatch(updates, signal, this.#workers ? wakeInbox : undefined);
    if (accepted > 0) wakeInbox();
    if (this.#workers) {
      return { accepted, sent: 0 };
    }
    try {
      const sent = await this.#processInbox();
      if (sent || accepted) await this.#outbox?.drain(signal);
      return { accepted, sent };
    } finally {
      await this.#syncActiveTaskCount();
    }
  }

  async ingestHookEvent(
    event: HookEvent,
    signal = new AbortController().signal,
    delivery: HookDelivery = "spool",
  ): Promise<HookDecision | void> {
    const controller = this.#options.state.getController();
    if (controller && event.capturedAtMs <= controller.boundAtMs) {
      return event.eventName === "PermissionRequest"
        ? { behavior: "passthrough" }
        : undefined;
    }
    if (event.eventName === "UserPromptSubmit") {
      if (!event.turnId || event.source !== "codex-ilink-guard") return;
      const lease = this.#options.leases.getLease(event.sessionId);
      if (
        this.#options.state.getDispatchIntentByTurnId(event.turnId) ||
        lease?.owner === "bridge" ||
        (lease?.owner === "desktop" && lease.turnId !== event.turnId)
      ) {
        return;
      }
      this.#options.state.observeDesktopTurn({
        createdAtMs: event.capturedAtMs,
        threadId: event.sessionId,
        turnId: event.turnId,
      });
      return;
    }
    if (event.eventName === "PermissionRequest") {
      const bridge = this.#bridge;
      const lease = this.#options.leases.getLease(event.sessionId);
      if (
        event.turnId &&
        (this.#options.state.getDispatchIntentByTurnId(event.turnId) ||
          (lease?.owner === "bridge" && lease.turnId === event.turnId))
      ) {
        return { behavior: "passthrough" };
      }
      if (
        !event.turnId ||
        !event.requestId ||
        !event.requestFingerprint ||
        !event.requestSummary ||
        !bridge
      ) {
        return { behavior: "passthrough" };
      }
      if (
        !this.#options.state.getILinkState(this.#options.session.botId)
          ?.contextToken
      ) {
        return { behavior: "passthrough" };
      }
      let permissions: Record<string, unknown>;
      try {
        permissions = await this.#options.codex.resumeThread(event.sessionId);
      } catch {
        return { behavior: "passthrough" };
      }
      if (
        permissions.approvalsReviewer !== "user" ||
        permissions.approvalPolicy !== "on-request"
      ) {
        return { behavior: "passthrough" };
      }
      const behavior = await bridge.requestDesktopApproval({
        requestId: event.requestId,
        requestFingerprint: event.requestFingerprint,
        signal,
        summary: event.requestSummary,
        threadId: event.sessionId,
        toolName: event.toolName,
        turnId: event.turnId,
      });
      return { behavior };
    }
    if (event.eventName !== "Stop" || !event.turnId) return;
    if (signal.aborted) return;
    const existingLease = this.#options.leases.getLease(event.sessionId);
    const existingObservation =
      this.#options.state.getDesktopTurnObservation(event.sessionId);
    // A native queued turn can finish in the poller before its Stop arrives.
    // Still release the exact Desktop lease in that order of events.
    if (this.#options.state.getDispatchIntentByTurnId(event.turnId) &&
        !(existingLease?.owner === "desktop" && existingLease.turnId === event.turnId) &&
        existingObservation?.turnId !== event.turnId) return;
    let evidence: TerminalNotificationEvidence =
      (existingLease?.owner === "desktop" &&
        existingLease.turnId === event.turnId &&
        existingLease.operationId === event.turnId) ||
      existingObservation?.turnId === event.turnId
        ? "managed-desktop"
        : "unmatched";
    const jobInput = {
      capturedAtMs: event.capturedAtMs,
      cwd: event.cwd,
      threadId: event.sessionId,
      turnId: event.turnId,
    };
    // Persist before touching arbitration state; a second upsert below can
    // only promote evidence after the exact lease/observation Stop succeeds.
    this.#options.state.putTerminalNotificationJob({ ...jobInput, evidence });
    const leaseStopped = this.#options.leases.markDesktopStop({
      stoppedAtMs: event.capturedAtMs,
      threadId: event.sessionId,
      turnId: event.turnId,
    });
    const observationStopped =
      this.#options.state.markDesktopTurnObservationStopped({
      stoppedAtMs: event.capturedAtMs,
      threadId: event.sessionId,
      turnId: event.turnId,
    });
    if (evidence === "unmatched" && (leaseStopped || observationStopped)) {
      evidence = "managed-desktop";
      this.#options.state.putTerminalNotificationJob({ ...jobInput, evidence });
    }
    if (evidence === "unmatched") {
      this.#options.state.recordDesktopTurnStopTombstone({
        stoppedAtMs: event.capturedAtMs,
        threadId: event.sessionId,
        turnId: event.turnId,
      });
    }
    const key = JSON.stringify([event.sessionId, event.turnId]);
    if (this.#liveStops.has(key)) return;
    const stop = { ...event, turnId: event.turnId };
    if (delivery === "spool" && !this.#workers) {
      return this.#reconcileTerminalStop(stop, evidence, 0, signal);
    }

    // The Stop is durable. Acknowledge the pipe without making Desktop wait
    // for thread/read or Windows presence. Polling retries deferred jobs.
    if (this.#liveStops.size >= TERMINAL_NOTIFICATION_RECONCILE_BATCH_SIZE) return;
    const task = this.#reconcileTerminalStop(stop, evidence, 0, this.#shutdown.signal)
      .catch(() => undefined)
      .finally(() => { this.#liveStops.delete(key); });
    this.#liveStops.set(key, task);
  }

  async stop(): Promise<void> {
    if (!this.#started) return;
    const cleanupErrors: unknown[] = [];
    const attempt = async (cleanup: () => Promise<unknown> | unknown) => {
      try {
        await cleanup();
      } catch (error) {
        cleanupErrors.push(error);
      }
    };

    this.#shutdown.abort(new Error("E_DAEMON_CLOSING"));
    await attempt(() => this.#options.hookReceiver.stopAccepting?.());
    const unsubscribe = this.#unsubscribe;
    this.#unsubscribe = undefined;
    await attempt(() => unsubscribe?.());
    await attempt(() => this.#bridge?.beginShutdown());
    const quiesceTimeoutMs =
      this.#options.eventQuiesceTimeoutMs ?? DEFAULT_EVENT_QUIESCE_TIMEOUT_MS;
    let bridgeClosed = false;
    let codexClosed = false;
    const quiesced = await this.#waitForCodexEvents(quiesceTimeoutMs);
    if (!quiesced) {
      await attempt(() => this.#bridge?.close());
      bridgeClosed = true;
      await attempt(() => this.#options.codex.close());
      codexClosed = true;
      if (!(await this.#waitForCodexEvents(quiesceTimeoutMs))) {
        cleanupErrors.push(new Error("E_CODEX_EVENT_QUIESCE_TIMEOUT"));
      }
    }
    if (!bridgeClosed) await attempt(() => this.#bridge?.close());
    if (!codexClosed) await attempt(() => this.#options.codex.close());
    if (this.#workers) {
      await attempt(() => Promise.all(Object.values(this.#workers ?? {}).map((w) => w.settled())));
    }
    await attempt(() => this.#outbox?.settled());
    // A turn/completed already being read when shutdown began may commit a
    // final reply after the normal sender stopped. Give it one bounded flush.
    if (this.#finalDeliveryRequested) {
      const signal = AbortSignal.timeout(Math.min(2_000, Math.max(1, quiesceTimeoutMs)));
      await this.#outbox?.drain(signal).catch(() => undefined);
    }
    await attempt(() => this.#options.hookReceiver.close());
    await attempt(() => this.#notifyILinkLifecycle("notifyStop"));
    await attempt(() =>
      this.#options.state.disableArbitration(this.#options.bridgeInstanceId),
    );
    this.#bridge = undefined;
    this.#terminalNotifier = undefined;
    this.#outbox = undefined;
    this.#deliveryAfterInbox = undefined;
    this.#workers = undefined;
    this.#started = false;
    if (cleanupErrors.length > 0) {
      throw new AggregateError(cleanupErrors, "E_DAEMON_STOP");
    }
  }

  async #waitForCodexEvents(timeoutMs: number): Promise<boolean> {
    const tasks = [
      ...this.#codexEventTasks,
      ...this.#liveStops.values(),
      ...Object.values(this.#workers ?? {}).map((worker) => worker.settled()),
    ];
    if (tasks.length === 0) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        Promise.all(tasks).then(() => true),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), Math.max(0, timeoutMs));
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async #notifyILinkLifecycle(
    operation: "notifyStart" | "notifyStop",
  ): Promise<void> {
    const notify = this.#options.ilink[operation];
    if (!notify) return;
    try {
      await notify.call(this.#options.ilink, { session: this.#options.session });
    } catch (error) {
      try {
        this.#options.onLifecycleWarning?.(operation, error);
      } catch {
        // Lifecycle notifications and their warning sink are both best-effort.
      }
    }
  }

  async #reconcileTerminalStop(
    event: HookEvent & { turnId: string },
    evidence: TerminalNotificationEvidence,
    attempt: number,
    signal?: AbortSignal,
  ): Promise<void> {
    const threadId = event.sessionId;
    const turnId = event.turnId;
    let interruptedObservationCount = 0;
    let failure: "unavailable" | "unconfirmed" | "handoff" = "unavailable";
    let lastError: unknown;
    let originHint: TerminalNotificationOrigin | null | undefined;
    let threadEnsured = false;
    const ensureThread = async (): Promise<void> => {
      if (
        signal?.aborted ||
        evidence !== "managed-desktop" ||
        threadEnsured ||
        !this.#options.codex.ensureThread
      ) {
        return;
      }
      await this.#options.codex.ensureThread(threadId);
      threadEnsured = true;
    };
    for (let currentAttempt = attempt; currentAttempt <= 20; currentAttempt += 1) {
      if (!this.#started || signal?.aborted) return;
      let readSucceeded = false;
      try {
        const read = await this.#options.codex.readThread({
          includeTurns: true,
          threadId,
        });
        readSucceeded = true;
        failure = "unconfirmed";
        if (signal?.aborted) return;
        if (read.thread.id !== undefined && read.thread.id !== threadId) break;
        if (originHint === undefined) {
          const classifiedOrigin = terminalNotificationOrigin(
            read.thread.source,
            read.thread.threadSource,
          );
          originHint =
            classifiedOrigin ??
            (evidence === "managed-desktop" &&
            read.thread.source === "vscode" &&
            read.thread.threadSource === null
              ? "desktop"
              : null);
        }
        const turns = Array.isArray(read.thread.turns) ? read.thread.turns : [];
        const turn = turns
          .filter(
            (value): value is Record<string, unknown> =>
              Boolean(value) &&
              typeof value === "object" &&
              !Array.isArray(value),
          )
          .find((value) => value.id === turnId);
        const status = terminalNotificationStatus(turn?.status);
        interruptedObservationCount =
          status === "interrupted" ? interruptedObservationCount + 1 : 0;
        // A separate App Server can briefly report interrupted while the
        // Desktop automation is committing its completed terminal state.
        const confirmedStatus =
          status === "interrupted" &&
          (interruptedObservationCount < INTERRUPTED_CONFIRMATION_READS ||
            (turn && desktopQueueOperationId(turn) && typeof turn.completedAt !== "number"))
            ? null
            : status;
        if (confirmedStatus && (await this.#finishDesktopTurn(threadId, turnId))) {
          failure = "handoff";
          if (signal?.aborted) return;
          if (turn && read.thread.id === threadId &&
              await this.#bridge?.finishDesktopQueueTurn(threadId, turn)) {
            // This turn is a direct WeChat reply, even when the user is
            // present. Never send an additional proactive Desktop notice.
            this.#options.state.deleteTerminalNotificationJob(threadId, turnId);
            return;
          }
          const controller = this.#options.state.getController();
          const startedAtMs = terminalTurnStartedAtMs(turn?.startedAt);
          const heartbeat =
            read.thread.source === "vscode" &&
            read.thread.threadSource === "user"
              ? heartbeatTerminalDecision(turn, confirmedStatus)
              : null;
          if (heartbeat?.kind === "pending") {
            lastError = new Error("E_HEARTBEAT_DECISION_NOT_DURABLE");
            if (currentAttempt < 20) {
              await delay(250);
              if (signal?.aborted) return;
              continue;
            }
            break;
          }
          const notificationOrigin =
            heartbeat === null
              ? originHint
              : heartbeat.kind === "notify"
                ? "automation"
                : null;
          const origin =
            controller &&
            startedAtMs !== null &&
            startedAtMs > controller.boundAtMs
              ? notificationOrigin
              : null;
          if (origin) {
            await this.#notifyTerminalOnce(
              event,
              confirmedStatus,
              origin,
              read.thread,
              signal,
              heartbeat?.kind === "notify" ? heartbeat.message : undefined,
            );
          }
          if (signal?.aborted) return;
          this.#options.state.deleteTerminalNotificationJob(threadId, turnId);
          return;
        }
        if (!turn) await ensureThread();
      } catch (error) {
        interruptedObservationCount = 0;
        lastError = error;
        if (!readSucceeded && !signal?.aborted) {
          failure = "unavailable";
          try {
            await ensureThread();
          } catch (ensureError) {
            lastError = ensureError;
          }
        }
        if (attempt > 0) break;
      }
      if (currentAttempt < 20) {
        await delay(250);
        if (signal?.aborted) return;
      }
    }
    if (!signal?.aborted && this.#started) {
      this.#options.state.recovery.deferTerminal({ threadId, turnId }, failure, this.#options.now());
    }
    throw new Error("E_DESKTOP_STOP_NOT_DURABLE", { cause: lastError });
  }

  // Only called for a confirmed terminal turn. Both releases require its
  // exact Stop. Notification retries must never keep that turn locked.
  async #finishDesktopTurn(threadId: string, turnId: string): Promise<boolean> {
    const { leases, state } = this.#options;
    const expected = { threadId, turnId };
    const released = leases.releaseStoppedDesktop(expected);
    const cleared = state.releaseStoppedDesktopTurnObservation(expected);
    if (released || cleared) {
      try {
        if (this.#workers) this.#workers.dispatch.wake();
        else await this.#bridge?.scheduleQueuedTurns();
      } finally {
        await this.#syncActiveTaskCount();
      }
    }
    const lease = leases.getLease(threadId);
    return !(
      (lease?.owner === "desktop" &&
        lease.turnId === turnId &&
        lease.operationId === turnId) ||
      state.getDesktopTurnObservation(threadId)?.turnId === turnId
    );
  }

  async #notifyTerminalOnce(
    event: HookEvent & { turnId: string },
    status: DesktopTerminalStatus,
    origin: TerminalNotificationOrigin,
    thread: Record<string, unknown>,
    signal?: AbortSignal,
    messageOverride?: string,
  ): Promise<void> {
    if (signal?.aborted) return;
    const notifier = this.#terminalNotifier;
    if (!notifier) return;
    const observePresence =
      origin === "desktop" ? this.#options.presenceObservation : undefined;
    let confirmedAway = false;
    if (observePresence) {
      let observation: PresenceObservation;
      try {
        observation = await observePresence();
      } catch {
        if (signal?.aborted) return;
        this.#deferDesktopNotification(event, status);
        return;
      }
      if (signal?.aborted) return;
      const lastInputAtMs = this.#options.now() - observation.idleMilliseconds;
      if (lastInputAtMs > event.capturedAtMs) return;
      if (observation.state === "present") {
        this.#deferDesktopNotification(event, status);
        return;
      }
      confirmedAway = true;
    }
    const result = await notifier.notifyTerminal(event, status, {
      ...(confirmedAway ? { presence: "away" as const } : {}),
      ...(messageOverride ? { messageOverride } : {}),
      origin,
      ...(signal ? { signal } : {}),
      thread,
    });
    if (signal?.aborted) return;
    if (result !== "present" && result !== "cancelled") {
      this.#wakeDelivery();
    }
  }

  #deferDesktopNotification(
    event: HookEvent & { turnId: string },
    status: DesktopTerminalStatus,
  ): void {
    this.#options.state.putPendingDesktopNotification({
      completedAtMs: event.capturedAtMs,
      cwd: event.cwd,
      status,
      threadId: event.sessionId,
      turnId: event.turnId,
    });
  }

  async #reconcileTerminalNotificationJobs(signal?: AbortSignal): Promise<void> {
    const jobs = this.#options.state.listTerminalNotificationJobs(
      this.#options.now(), true,
    );
    if (jobs.length === 0) {
      this.#terminalNotificationJobOffset = 0;
      return;
    }
    const start = this.#terminalNotificationJobOffset % jobs.length;
    const batchSize = Math.min(
      TERMINAL_NOTIFICATION_RECONCILE_BATCH_SIZE,
      jobs.length,
    );
    const batch = Array.from(
      { length: batchSize },
      (_, index) => jobs[(start + index) % jobs.length],
    ).filter((job): job is TerminalNotificationJob => Boolean(job));
    this.#terminalNotificationJobOffset = (start + batchSize) % jobs.length;
    await Promise.all(
      batch.map((job) => this.#reconcileTerminalNotificationJob(job, signal)),
    );
  }

  async #reconcileTerminalNotificationJob(
    job: TerminalNotificationJob,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted) return;
    if (this.#liveStops.has(JSON.stringify([job.threadId, job.turnId]))) return;
    try {
      if (job.evidence === "managed-desktop") {
        this.#options.leases.markDesktopStop({
          stoppedAtMs: job.capturedAtMs,
          threadId: job.threadId,
          turnId: job.turnId,
        });
        this.#options.state.markDesktopTurnObservationStopped({
          stoppedAtMs: job.capturedAtMs,
          threadId: job.threadId,
          turnId: job.turnId,
        });
      } else {
        this.#options.state.recordDesktopTurnStopTombstone({
          stoppedAtMs: job.capturedAtMs,
          threadId: job.threadId,
          turnId: job.turnId,
        });
      }
      await this.#reconcileTerminalStop(
        {
          capturedAtMs: job.capturedAtMs,
          cwd: job.cwd,
          eventName: "Stop",
          model: null,
          permissionMode: null,
          schemaVersion: 1,
          sessionId: job.threadId,
          source: null,
          toolName: null,
          turnId: job.turnId,
        },
        job.evidence,
        16,
        signal,
      );
    } catch {
      // The durable job remains for the next startup or polling pass.
    }
  }

  async #reconcilePendingDesktopNotifications(): Promise<void> {
    const notifier = this.#terminalNotifier;
    const observePresence = this.#options.presenceObservation;
    const pending = this.#options.state.listPendingDesktopNotifications();
    if (!notifier || !observePresence || pending.length === 0) return;

    let observation: PresenceObservation;
    try {
      observation = await observePresence();
    } catch {
      return;
    }
    const lastInputAtMs = this.#options.now() - observation.idleMilliseconds;
    for (const candidate of pending) {
      if (lastInputAtMs > candidate.completedAtMs) {
        this.#options.state.deletePendingDesktopNotification(
          candidate.threadId,
          candidate.turnId,
        );
        continue;
      }
      if (observation.state !== "away") continue;
      try {
        await this.#options.codex.ensureThread?.(candidate.threadId);
        const read = await this.#options.codex.readThread({
          includeTurns: true,
          threadId: candidate.threadId,
        });
        const result = await notifier.notifyTerminal(
          {
            capturedAtMs: candidate.completedAtMs,
            cwd: candidate.cwd,
            eventName: "Stop",
            model: null,
            permissionMode: null,
            schemaVersion: 1,
            sessionId: candidate.threadId,
            source: null,
            toolName: null,
            turnId: candidate.turnId,
          },
          candidate.status,
          { presence: "away", thread: read.thread },
        );
        if (result !== "present") {
          this.#workers?.delivery.wake();
          this.#options.state.deletePendingDesktopNotification(
            candidate.threadId,
            candidate.turnId,
          );
        }
      } catch {
        // Keep the durable candidate for the next poll.
      }
    }
  }

  async #syncActiveTaskCount(): Promise<void> {
    const guardedThreadIds = new Set(
      this.#options.state.listGuardedThreadIds(this.#options.now()),
    );
    await this.#options.activeTaskCounter?.setActiveTaskCount(
      Math.max(
        this.#options.state.countActiveDispatches(),
        this.#options.leases
          .listLeases()
          .filter(
            ({ owner, threadId }) =>
              owner === "bridge" || guardedThreadIds.has(threadId),
          ).length,
      ),
    );
  }

  #maintainTransportState(nowMs: number): void {
    if (nowMs < this.#nextTransportMaintenanceAtMs) return;
    this.#nextTransportMaintenanceAtMs =
      nowMs + TRANSPORT_MAINTENANCE_INTERVAL_MS;
    try {
      this.#options.state.pruneExpiredTransportState(nowMs);
      this.#options.state.pruneExpiredTerminalNotificationJobs(nowMs);
    } catch {
      // Retention is retried on the next bounded maintenance interval and
      // cannot block durable transport recovery.
    }
  }
}

function terminalNotificationStatus(value: unknown): DesktopTerminalStatus | null {
  return value === "completed" || value === "failed" || value === "interrupted"
    ? value
    : null;
}

function terminalTurnStartedAtMs(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return null;
  }
  const milliseconds = value * 1_000;
  return Number.isSafeInteger(milliseconds) ? milliseconds : null;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}
