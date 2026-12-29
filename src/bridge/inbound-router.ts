import { win32 } from "node:path";
import { routeInboundText } from "../domain/route-inbound.ts";
import type { BridgeEngineOptions } from "./bridge.ts";
import { COMMAND_HELP, type InboundIntent } from "./commands.ts";
import type { BridgeInbox } from "./inbox.ts";
import { sameWindowsPath } from "./session-navigation.ts";
import { projectDisplayName } from "./status-query.ts";
import { serializeDurableTurnInput, type DurableTurnInput } from "./turn-input.ts";
import type { TurnScheduler } from "./turn-scheduler.ts";

type RouterOptions = Pick<BridgeEngineOptions, "state" | "session" | "codex" | "inboxDirectory" | "now"> & {
  inbox: BridgeInbox;
  scheduler: Pick<TurnScheduler, "dispatch"> | undefined;
  mainThreadId: () => string | undefined;
  reply: (token: string, id: string, text: string, independent?: boolean) => Promise<number>;
};

/** Resolves a reply target without owning a lease or starting Codex.
 * The scheduler applies the binding only after it admits the input. */
export class InboundRouter {
  readonly #options: RouterOptions;
  constructor(options: RouterOptions) {
    this.#options = options;
  }

  async processQuote(
    input: { contextToken: string; messageId: string; turnInput: DurableTurnInput },
    kind: InboundIntent["kind"],
  ): Promise<number> {
    const { state, session, inbox, now, codex, inboxDirectory } = this.#options;
    const mainThreadId = this.#options.mainThreadId();
    const { messageId, contextToken, turnInput } = input;
    const reply = async (text: string) => {
      if (!state.recovery.claimControl(session, messageId, "check")) return 0;
      try {
        return await this.#options.reply(contextToken, messageId, text, kind === "status" || kind === "help");
      } finally {
        await inbox.cleanupMedia(inbox.dedupeKey(messageId));
      }
    };
    const id = turnInput.quotedMessageId;
    const threadId = id && state.resolveQuotedThread(session, id, now());
    state.metrics.quote(session, messageId, Boolean(threadId), now());
    if (!threadId) {
      return reply("没有识别出引用的任务，未提交。请引用最近 30 天内的新任务结果，或用 p、s 选择会话后重发。");
    }
    if (kind === "help") return reply(COMMAND_HELP);
    if (kind !== "message" && kind !== "status") {
      return reply("引用仅用于回复任务。为避免操作错会话，这条命令没有执行。请单独发送命令，或引用后发 st 核对目标。");
    }

    // A title or project directory is for display only. Only a stored receipt
    // can nominate a thread. Never use a heuristic fallback for an explicit quote.
    let projectPath: string | null = null;
    let title = threadId;
    if (codex?.readThread) {
      try {
        const { thread } = await codex.readThread({ includeTurns: false, threadId });
        if (thread.id !== undefined && thread.id !== threadId) {
          return reply("引用的会话与电脑返回的会话不一致，未提交。请重新选择会话。");
        }
        const cwd = stringField(thread, "cwd");
        if (thread.id === threadId && threadId !== mainThreadId &&
            cwd && win32.isAbsolute(cwd) &&
            (!inboxDirectory || !sameWindowsPath(cwd, inboxDirectory))) {
          projectPath = cwd;
        }
        title = stringField(thread, "name") || stringField(thread, "title") || threadId;
      } catch {
        // The normal scheduler handles resume, writer conflicts and missing threads.
      }
    }
    if (kind === "status") {
      const name = projectPath ? projectDisplayName(projectPath) + " · " + title : title;
      return reply(`引用目标：${name}\n仅核对，未切换会话。引用原消息发送正文即可继续。`);
    }
    return this.dispatchTurn(input, { threadId, projectPath });
  }

  async dispatchTurn(input: {
    contextToken: string;
    messageId: string;
    turnInput: DurableTurnInput;
  }, quoted?: { threadId: string; projectPath: string | null }): Promise<number> {
    const { state, session, inbox, now, scheduler } = this.#options;
    const mainThreadId = this.#options.mainThreadId();
    if (!scheduler || !mainThreadId) {
      throw new Error("Bridge Codex dispatch is not configured");
    }

    const nowMs = now();
    const serializedInput = serializeDurableTurnInput(input.turnInput);
    const currentBinding = state.getBinding(nowMs);
    const route = routeInboundText({
      ...(quoted ? { quotedThreadId: quoted.threadId } : {}),
      binding: currentBinding
        ? {
            ...(currentBinding.viaQuote ? { viaQuote: true as const } : {}),
            expiresAtMs: currentBinding.expiresAtMs,
            threadId: currentBinding.threadId,
            updatedAtMs: currentBinding.updatedAtMs,
          }
        : null,
      bindingIdleTimeoutMs: state.getBridgeSettings().sessionTimeoutMinutes * 60_000,
      mainThreadId: mainThreadId,
      notificationWindows: state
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
      if (!state.recovery.claimControl(session, input.messageId, "check")) return 0;
      try {
        return await this.#options.reply(
          input.contextToken,
          input.messageId,
          "有多个可回复任务，请长按目标消息选「引用」后重发，或用 p 选择项目，再用 s<n> 进入目标会话。",
        );
      } finally {
        await inbox.cleanupMedia(inbox.dedupeKey(input.messageId));
      }
    }
    const applyRouteBinding = (): void => {
      if (!route.binding) return;
      if (route.route === "quote" && quoted) {
        state.setBindingForNavigation({
          viaQuote: true, threadId: quoted.threadId, projectPath: quoted.projectPath,
          expiresAtMs: route.binding.expiresAtMs, updatedAtMs: nowMs,
        });
        return;
      }
      state.setBinding({
        ...(route.binding.viaQuote ? { viaQuote: true as const } : {}),
        expiresAtMs: route.binding.expiresAtMs,
        projectPath:
          route.route === "binding" ? currentBinding?.projectPath ?? null : null,
        threadId: route.binding.threadId,
        updatedAtMs: nowMs,
      });
    };

    return scheduler.dispatch({
      applyBinding: applyRouteBinding,
      body: serializedInput,
      contextToken: input.contextToken,
      dedupeKey: inbox.dedupeKey(input.messageId),
      kind: "inbound",
      messageId: input.messageId,
      threadId: route.threadId,
    });
  }
}

function stringField(
  value: Record<string, unknown> | undefined,
  name: string,
): string | undefined {
  const field = value?.[name];
  return typeof field === "string" ? field : undefined;
}
