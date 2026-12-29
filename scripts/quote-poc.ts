import { randomUUID } from "node:crypto";
import {
  ILinkClient, type ILinkClientOptions,
} from "../src/ilink/ilink-client.ts";
import { exactServerMessageId } from "../src/ilink/message-id.ts";
import {
  ILinkError, type GetUpdatesResult, type WireWeixinMessage,
} from "../src/ilink/protocol.ts";

type Label = "A" | "B";
type Report = (event: string) => void;
const prompts = {
  A: "【iLink 引用测试 A】请等测试 B 到达后再操作。这是临时测试，不会执行项目任务。",
  B: "【iLink 引用测试 B】请先长按 B 选「引用」，回复 st。再长按 A 选「引用」，也回复 st。两次都用同样的文字即可。",
};

type Poll = Parameters<ILinkClient["getUpdates"]>[0];

// Only the test runner constructs this client. No global hooks, second poller,
// production thread IDs or persisted quote cache are involved in this test.
export class QuoteProbeClient extends ILinkClient {
  readonly #report: Report;
  readonly #getContext: (accountId: string) => string | undefined;
  readonly #targets = new Map<string, Label>();
  readonly #seen = new Set<string>();
  readonly #matched = new Set<Label>();
  readonly #sent = new Set<Label>();
  readonly #startedAt = Date.now();
  #armed = true;
  #waitingForInput = false;
  #retried = false;

  constructor(options: ILinkClientOptions, getContext: (accountId: string) => string | undefined, report: Report) {
    super(options);
    this.#getContext = getContext;
    this.#report = report;
  }

  finish(): void {
    this.#armed = false;
    this.#targets.clear();
    this.#seen.clear();
  }

  async #sendExamples(input: Poll): Promise<void> {
    const contextToken = this.#getContext(input.session.botId);
    if (!contextToken) {
      this.#waitingForInput = true;
      this.#report("needs-input");
      return;
    }
    for (const label of ["A", "B"] as const) {
      if (this.#sent.has(label) || !this.#armed || input.signal?.aborted) continue;
      this.#sent.add(label);
      try {
        const receipt = await this.sendText({
          session: input.session,
          text: prompts[label],
          contextToken,
          clientId: "codex-ilink:quote-probe:" + randomUUID(),
          ...(input.signal ? { signal: input.signal } : {}),
        });
        const id = receipt.serverMessageId;
        if (!id || this.#targets.has(id)) {
          this.#report(id ? "duplicate-id" : "missing-id");
          this.finish();
          return;
        }
        this.#targets.set(id, label);
        this.#report("receipt-" + label);
      } catch (error) {
        if (error instanceof ILinkError && error.kind === "send-refused" && !this.#retried) {
          this.#waitingForInput = true;
          this.#sent.delete(label);
          this.#report("needs-input");
          return;
        }
        this.#report("failed-" + (error instanceof ILinkError ? error.kind : "unknown"));
        this.finish();
        return;
      }
    }
  }

  #consume(message: WireWeixinMessage, owner: string): boolean {
    if (!this.#armed || message.from_user_id !== owner || message.group_id ||
        !message.context_token || message.item_list?.length !== 1) return false;
    const item = message.item_list[0];
    const messageId = exactServerMessageId(message.message_id);
    if (!item || item.type !== 1 || !messageId || item.text_item?.text?.trim().toLowerCase() !== "st") return false;
    if (message.create_time_ms && message.create_time_ms < this.#startedAt - 5_000) return false;
    if (this.#waitingForInput && !item.ref_msg) {
      this.#waitingForInput = false;
      this.#retried = true;
      this.#report("input-seen");
      return false;
    }
    const ref = item.ref_msg;
    if (!ref) {
      this.#report("plain-st");
      return false;
    }
    const top = exactServerMessageId(ref.svr_id);
    const nested = exactServerMessageId(ref.message_item?.msg_id);
    if (top && nested && top !== nested) {
      this.#report("conflicting-reference");
      return false;
    }
    const id = top ?? nested;
    const label = id && this.#targets.get(id);
    if (!label) {
      this.#report(id ? "unknown-reference" : "no-reference-id");
      return false;
    }
    if (this.#seen.has(messageId)) return true;
    this.#seen.add(messageId);
    this.#matched.add(label);
    this.#report("matched-" + label + (top ? "-svr_id" : "-msg_id"));
    if (this.#matched.size === 2) this.#report("both-matched");
    return true;
  }

  override async getUpdates(input: Poll): Promise<GetUpdatesResult> {
    if (this.#armed && !this.#waitingForInput && this.#sent.size < 2) await this.#sendExamples(input);
    const updates = await super.getUpdates(input);
    if (!this.#armed || updates.kind !== "updates") return updates;
    const messages = updates.messages.filter((m) => !this.#consume(m, input.session.controllerUserId));
    return { ...updates, messages };
  }
}
