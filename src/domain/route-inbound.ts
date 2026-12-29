export type SessionBinding = {
  viaQuote?: true;
  expiresAtMs: number;
  threadId: string;
  updatedAtMs: number;
};

export type NotificationWindow = {
  deliveredAtMs: number;
  expiresAtMs: number;
  threadId: string;
};

export type RouteInboundTextInput = {
  quotedThreadId?: string;
  binding: SessionBinding | null;
  bindingIdleTimeoutMs?: number;
  mainThreadId: string;
  notificationWindows: readonly NotificationWindow[];
  nowMs: number;
  text: string;
};

export type TurnRouteDecision = {
  binding: Omit<SessionBinding, "updatedAtMs"> | null;
  kind: "turn";
  route: "binding" | "main" | "notification" | "quote";
  text: string;
  threadId: string;
};

export type AmbiguousNotificationRouteDecision = {
  kind: "ambiguousNotificationRoute";
  threadIds: string[];
};

const BINDING_IDLE_TIMEOUT_MS = 30 * 60 * 1_000;

export function routeInboundText(
  input: RouteInboundTextInput,
): AmbiguousNotificationRouteDecision | TurnRouteDecision {
  const bindingIdleTimeoutMs =
    input.bindingIdleTimeoutMs ?? BINDING_IDLE_TIMEOUT_MS;
  if (input.quotedThreadId) {
    return {
      binding: {
        viaQuote: true, threadId: input.quotedThreadId,
        expiresAtMs: input.nowMs + bindingIdleTimeoutMs,
      },
      kind: "turn", route: "quote", threadId: input.quotedThreadId, text: input.text,
    };
  }
  const activeBinding =
    input.binding && input.binding.expiresAtMs > input.nowMs
      ? input.binding
      : null;
  const liveNotificationWindows = input.notificationWindows.filter(
    (window) => window.expiresAtMs > input.nowMs,
  );
  const bindingSupersedesNotifications =
    activeBinding &&
    (activeBinding.viaQuote || liveNotificationWindows.every(
      (window) => window.deliveredAtMs <= activeBinding.updatedAtMs,
    ));
  if (bindingSupersedesNotifications) {
    return {
      binding: {
        ...(activeBinding.viaQuote ? { viaQuote: true as const } : {}),
        expiresAtMs: input.nowMs + bindingIdleTimeoutMs,
        threadId: activeBinding.threadId,
      },
      kind: "turn",
      route: "binding",
      text: input.text,
      threadId: activeBinding.threadId,
    };
  }
  if (liveNotificationWindows.length > 1) {
    return {
      kind: "ambiguousNotificationRoute",
      threadIds: liveNotificationWindows.map((window) => window.threadId),
    };
  }
  const [notificationWindow] = liveNotificationWindows;
  if (notificationWindow) {
    return {
      binding: {
        expiresAtMs: input.nowMs + bindingIdleTimeoutMs,
        threadId: notificationWindow.threadId,
      },
      kind: "turn",
      route: "notification",
      text: input.text,
      threadId: notificationWindow.threadId,
    };
  }

  return {
    binding: null,
    kind: "turn",
    route: "main",
    text: input.text,
    threadId: input.mainThreadId,
  };
}
