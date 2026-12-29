import { win32 } from "node:path";
import { isThreadWriterConflict } from "../codex/protocol.ts";
import type { SqliteTurnLeaseStore } from "../coordination/turn-lease.ts";
import type { ApprovalCoordinator } from "./approval-coordinator.ts";
import { isDesktopQueueDispatch, type SqliteState } from "./sqlite-state.ts";
import { findThreadTitle, listActiveThreads } from "./thread-catalog.ts";

type StatusQuery = {
  now: () => number;
  state: SqliteState;
  approvals: ApprovalCoordinator | undefined;
  leases: SqliteTurnLeaseStore | undefined;
  mainThreadId: string | undefined;
  listThreadPages: () => Promise<unknown[]>;
  resume: ((threadId: string) => Promise<Record<string, unknown>>) | undefined;
  ilinkHealthy: () => boolean;
};

export async function statusReply(query: StatusQuery): Promise<string> {
  const nowMs = query.now();
  const projectPath = query.state.getBridgeSettings().selectedProjectPath;
  const binding = query.state.getBinding(nowMs);
  const notificationCount = query.state.listLiveNotificationRoutes(nowMs).length;
  const arbitrationHealthy =
    query.state.getBridgeRuntime()?.arbitrationEnabled === true;
  let codexHealthy = true;
  let threadPages: unknown[] = [];
  let active: ReturnType<typeof listActiveThreads> = [];
  try {
    threadPages = await query.listThreadPages();
    active = listActiveThreads(threadPages);
  } catch {
    codexHealthy = false;
  }
  let permissionMetadata: Record<string, unknown> | null = null;
  const permissionThreadId = binding?.threadId ?? query.mainThreadId;
  if (permissionThreadId && query.resume) {
    try {
      permissionMetadata = await query.resume(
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
  const guardedThreadIds = new Set(query.state.listGuardedThreadIds(nowMs));
  const work = query.state.recovery.workStats();
  const queueCount = work.queued.count;
  const { pending: pendingSends, isolated } = query.state.outboxStats();
  for (const dispatch of query.state.listUnresolvedDispatchIntents()) {
    if (!isDesktopQueueDispatch(dispatch)) continue;
    const name = knownActive.get(dispatch.threadId)?.title ?? findThreadTitle(threadPages, dispatch.threadId);
    const progress = query.state.recovery.hasDesktopTurn(dispatch.operationId)
      ? "电脑已开始，等待结果"
      : `待电脑确认，已等 ${waitMinutes(dispatch.createdAtMs, nowMs)}，请勿重发`;
    knownActive.set(dispatch.threadId, {
      id: dispatch.threadId,
      title: name ? `${name} · ${progress}` : progress,
    });
  }
  for (const lease of query.leases?.listLeases() ?? []) {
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
  const pendingApprovals = query.approvals?.list() ?? [];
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
    Object.values(work).some((stage) => stage.count > 0) ||
    pendingApprovals.length > 0;
  const connectionsHealthy =
    codexHealthy && arbitrationHealthy && query.ilinkHealthy();
  return [
    `项目：${projectDisplayName(projectPath)}`,
    `会话：${session}`,
    `模型：${formatModelAndEffort(
      typeof permissionMetadata?.model === "string" ? permissionMetadata.model : undefined,
      typeof permissionMetadata?.reasoningEffort === "string"
        ? permissionMetadata.reasoningEffort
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
    ...(queueCount > 0 ? [`本机队列：${queueCount}，最早已等 ${waitMinutes(work.queued.oldestAtMs!, nowMs)}`] : []),
    ...(work.submitting.count ? [`提交中：${work.submitting.count}`] : []),
    ...(work.unknown.count ? [`提交结果待核对：${work.unknown.count}，请先查看电脑上的原会话。`] : []),
    ...(pendingSends > 0 ? [`生成本条回复时还有 ${pendingSends} 条微信消息待发。`] : []),
    ...(isolated ? [`已隔离 ${isolated} 条反复拒收的命令回执，可在电脑运行 ilink retry-replies 恢复投递。`] : []),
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
      : `连接：Codex ${codexHealthy ? "正常" : "异常"}；仲裁${arbitrationHealthy ? "正常" : "关闭"}；微信${query.ilinkHealthy() ? "正常" : "异常"}`,
  ].join("\n");
}

function waitMinutes(since: number, now: number): string {
  const minutes = Math.floor((now - since) / 60_000);
  return minutes < 1 ? "不到 1 分钟" : `${minutes} 分钟`;
}

function formatModelAndEffort(
  model: string | undefined,
  effort: string | undefined,
): string {
  const name = model ? compactModelName(model, " ") : "未知";
  return effort ? `${name}-${effort}` : name;
}

export function compactModelName(value: string, separator: " " | "-"): string {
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

function approvalsReviewerValue(
  metadata: Record<string, unknown>,
): string | null {
  const reviewer = metadata.approvalsReviewer;
  return typeof reviewer === "string" && reviewer.length > 0 ? reviewer : null;
}

export function approvalsReviewerText(metadata: Record<string, unknown>): string {
  return approvalsReviewerValue(metadata) ?? "未知";
}

export function projectDisplayName(projectPath: string | null): string {
  if (projectPath === null) return "无项目";
  const normalized = win32.normalize(projectPath);
  return win32.basename(normalized) || normalized;
}
