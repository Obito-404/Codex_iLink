import type { DeliveryStatus } from "./outbox-worker.ts";

const MINUTE = 60_000;
const messages = {
  login: "微信登录已失效。请在电脑上运行 ilink status 查看恢复步骤。",
  refused: "微信接口拒收，有消息仍在等待发送。可在微信发送 st 唤醒重试。",
  delivery: "有消息未能及时发往微信。后台会继续尝试，请检查网络和微信登录状态。",
  polling: "微信消息接收已连续失败两分钟。请检查网络和微信登录状态。",
  intake: "有微信输入已等待处理五分钟。请查看原会话，暂时不要重发。",
  queue: "有微信任务排队或等待确认已达五分钟。请查看电脑上的原会话，暂时不要重发。",
  verification: "收到结束信号后，通知仍未能核验。请在电脑上查看任务状态。",
};
export type HealthIssue = keyof typeof messages;
export function healthMessage(issue: HealthIssue): string {
  return messages[issue];
}

export function healthIssue(status: {
  delivery?: DeliveryStatus;
  ilinkAuthPausedUntilMs?: number;
  pollFailedSinceMs?: number;
}, nowMs: number): HealthIssue | undefined {
  const overdue = (at: number | null | undefined, minutes: number) =>
    at != null && nowMs - at >= minutes * MINUTE;
  if ((status.ilinkAuthPausedUntilMs ?? 0) > nowMs) return "login";
  if (overdue(status.pollFailedSinceMs, 2)) return "polling";
  const delivery = status.delivery;
  if (!delivery) return;
  if (delivery.pending && overdue(delivery.oldestPendingAtMs, delivery.failure ? 2 : 5)) {
    return delivery.failure?.kind === "send-refused" ? "refused" : "delivery";
  }
  const stages = delivery.stages;
  if (!stages) return;
  if (overdue(stages.intake.oldestAtMs, 5)) return "intake";
  const work = stages.work;
  if (work && [work.queued, work.awaitingDesktop, work.submitting, work.unknown]
    .some((stage) => overdue(stage.oldestAtMs, 5))) return "queue";
  // A long task, a candidate waiting for the user to leave the PC, and
  // an old orphan on the slow retry schedule are not delivery failures.
  if (stages.terminalFailure && stages.terminalFailure.attempts >= 3 &&
      overdue(stages.terminalFailure.capturedAtMs, 15)) return "verification";
}
