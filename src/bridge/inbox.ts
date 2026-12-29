import type { ILinkSession, WireWeixinMessage } from "../ilink/protocol.ts";
import {
  InboundMediaError,
  type InboundMediaCandidate,
  type InboundMediaResolution,
} from "../media/inbound-media.ts";
import { parseInboundText } from "./commands.ts";
import {
  parseControllerMessage,
  type ParsedControllerMessage,
} from "./inbound-message.ts";
import {
  parseDurableInboundFailure,
  parseDurableTurnInput,
  serializeDurableInboundFailure,
  serializeDurableTurnInput,
  type DurableInboundFailureCode,
  type DurableTurnAttachment,
  type DurableTurnInput,
} from "./turn-input.ts";
import type { InboundMessage, InboundMessageInput, SqliteState } from "./sqlite-state.ts";

export type InboundMediaPort = {
  cleanup(dedupeKey: string): Promise<void>;
  resolve(input: {
    candidate: InboundMediaCandidate;
    dedupeKey: string;
    signal?: AbortSignal;
  }): Promise<InboundMediaResolution>;
};

type InboxOptions = {
  media?: InboundMediaPort;
  now: () => number;
  session: ILinkSession;
  state: SqliteState;
};

export function inboundReplyClientId(botId: string, messageId: string): string {
  return `codex-ilink:inbound:${botId}:${messageId}:reply`;
}

/** Owns durable intake and media preparation. No Codex calls or WeChat sends. */
export class BridgeInbox {
  readonly #media: InboundMediaPort | undefined;
  readonly #now: () => number;
  readonly #session: ILinkSession;
  readonly #state: SqliteState;

  constructor(options: InboxOptions) {
    this.#media = options.media;
    this.#now = options.now;
    this.#session = options.session;
    this.#state = options.state;
  }

  /** Commit the cursor and unique inputs together, without awaiting delivery. */
  async acceptBatch(input: {
    cursor: string;
    messages: readonly WireWeixinMessage[];
  }, signal: AbortSignal, onQueriesReady?: () => void): Promise<number> {
    signal.throwIfAborted();
    const parsed = input.messages.map((message) =>
      parseControllerMessage(message, this.#session.controllerUserId),
    );
    const knownMessageIds = this.#state.findExistingInboundMessageIds({
      accountId: this.#session.botId,
      candidateMessageIds: parsed.flatMap((message) =>
        message.kind === "ignored" ? [] : [message.messageId],
      ),
      controllerUserId: this.#session.controllerUserId,
    });
    const fresh: Exclude<ParsedControllerMessage, { kind: "ignored" }>[] = [];
    for (const message of parsed) {
      if (message.kind === "ignored" || knownMessageIds.has(message.messageId)) continue;
      fresh.push(message);
      knownMessageIds.add(message.messageId);
    }
    // During slow downloads, only explicit diagnostic queries may pass plain media.
    // Never pass task text, routing, approvals or a sequence. Keep the old
    // cursor until the whole batch is durable so cancellation is replayable.
    const early: InboundMessageInput[] = [];
    let hasDownload = false;
    if (onQueriesReady && this.#media) {
      for (const message of fresh) {
        if (message.kind !== "text") break;
        const intent = parseInboundText(message.text);
        if (intent.kind === "status" || intent.kind === "help" || intent.kind === "stats") {
          early.push({
            body: serializeDurableTurnInput({
              version: 1, text: message.text, attachments: [], ...quoteFields(message),
            }),
            contextToken: message.contextToken, messageId: message.messageId,
            receivedAtMs: message.receivedAtMs,
          });
        } else if (intent.kind === "message" &&
            message.mediaCandidates?.some((item) => item.status === "downloadable")) {
          hasDownload = true;
        } else break;
      }
    }
    const preaccepted = new Map<string, InboundMessageInput>();
    if (hasDownload && early.length && onQueriesReady) {
      const result = this.#state.acceptInboundBatch({
        accountId: this.#session.botId, controllerUserId: this.#session.controllerUserId,
        messages: early, nextCursor: null, updatedAtMs: this.#now(),
      });
      const ids = new Set(result.acceptedMessageIds);
      for (const message of early) {
        if (ids.has(message.messageId)) preaccepted.set(message.messageId, message);
      }
      if (preaccepted.size) onQueriesReady();
    }

    // Limit simultaneous file buffers. Admission still uses wire order.
    const acceptedCandidates: InboundMessageInput[] = [];
    for (let start = 0; start < fresh.length; start += 2) {
      const pair = await Promise.all(fresh.slice(start, start + 2).map(async (message) =>
        preaccepted.get(message.messageId) ?? {
          body: await this.#prepareInboundMessage(message, signal),
          contextToken: message.contextToken,
          messageId: message.messageId,
          receivedAtMs: message.kind === "text" ? message.receivedAtMs : this.#now(),
        },
      ));
      signal.throwIfAborted();
      acceptedCandidates.push(...pair);
    }
    signal.throwIfAborted();
    const accepted = this.#state.acceptInboundBatch({
      accountId: this.#session.botId,
      controllerUserId: this.#session.controllerUserId,
      messages: acceptedCandidates,
      nextCursor: input.cursor,
      preaccepted: new Set(preaccepted.keys()),
      updatedAtMs: this.#now(),
    });
    return preaccepted.size + accepted.acceptedMessageIds.length;
  }

  pending(): InboundMessage[] {
    return this.#state.listInboundMessages(this.#session);
  }

  decode(inbound: InboundMessage):
    | { failure: DurableInboundFailureCode }
    | { turnInput: DurableTurnInput }
    | null {
    if (inbound.body === null) return null;
    const dedupeKey = this.dedupeKey(inbound.messageId);
    if (this.#state.hasScheduledDedupeKey(dedupeKey)) {
      const dispatch = this.#state.getDispatchIntentByDedupeKey(dedupeKey);
      // Preserve the last recoverable context until the unknown diagnostic exists.
      if (dispatch?.status !== "unknown" ||
          this.#state.getOutbox(`codex-ilink:${dispatch.operationId}:unknown`)) {
        this.claim(inbound.messageId);
      }
      return null;
    }
    const failure = parseDurableInboundFailure(inbound.body);
    if (failure) return { failure };
    try {
      return { turnInput: parseDurableTurnInput(inbound.body) };
    } catch {
      return { failure: "invalid-media" };
    }
  }

  dedupeKey(messageId: string): string {
    return `${this.#session.botId}/${this.#session.controllerUserId}/${messageId}`;
  }

  claim(messageId: string): boolean {
    return this.#state.clearInboundBody(
      this.#session.botId,
      this.#session.controllerUserId,
      messageId,
    );
  }

  async cleanupMedia(dedupeKey: string): Promise<void> {
    try {
      await this.#media?.cleanup(dedupeKey);
    } catch {
      // A later startup prune can retry orphan cleanup. Delivery state must
      // never be rolled back because a local media deletion failed.
    }
  }

  async #prepareInboundMessage(
    message: Exclude<ParsedControllerMessage, { kind: "ignored" }>,
    signal: AbortSignal,
  ): Promise<string> {
    const fail = serializeDurableInboundFailure;
    if (message.kind === "unsupportedMedia") {
      return fail(
        message.mediaCandidates?.some(
          (candidate) =>
            candidate.status === "unsupported" && candidate.kind === "voice",
        )
          ? "voice-transcript-missing"
          : "unsupported-media",
      );
    }

    const intent = parseInboundText(message.text);
    if (intent.kind !== "message") {
      const turnInput: DurableTurnInput = {
        attachments: [],
        ...quoteFields(message),
        text: message.text,
        version: 1,
      };
      return serializeDurableTurnInput(turnInput);
    }
    if (message.hasUnsupportedMedia) return fail("unsupported-media");

    const candidates = message.mediaCandidates ?? [];
    if (
      candidates.some(
        (candidate) =>
          candidate.status === "unsupported" && candidate.kind === "voice",
      )
    ) {
      return fail("voice-transcript-missing");
    }
    if (candidates.length > 0 && !this.#media) {
      return fail("unsupported-media");
    }

    const dedupeKey = this.dedupeKey(message.messageId);
    const attachments: DurableTurnAttachment[] = [];
    try {
      for (const candidate of candidates) {
        const resolved = await this.#media?.resolve({
          candidate,
          dedupeKey,
          signal,
        });
        if (!resolved || resolved.status !== "stored") {
          return fail("voice-transcript-missing");
        }
        attachments.push({
          kind: resolved.kind,
          name: resolved.displayName,
          path: resolved.path,
        });
      }
    } catch (error) {
      return fail(inboundMediaFailureCode(error));
    }

    const turnInput: DurableTurnInput = {
      attachments,
      ...quoteFields(message),
      text: message.text,
      version: 1,
    };
    try {
      return serializeDurableTurnInput(turnInput);
    } catch {
      return fail("invalid-media");
    }
  }
}

function quoteFields(message: Extract<ParsedControllerMessage, { kind: "text" }>) {
  return message.quotedMessageId === undefined ? {} : { quotedMessageId: message.quotedMessageId };
}

function inboundMediaFailureCode(error: unknown): DurableInboundFailureCode {
  if (!(error instanceof InboundMediaError)) return "download-failed";
  if (error.code === "TOO_LARGE") return "too-large";
  if (
    error.code === "CANCELLED" ||
    error.code === "DOWNLOAD_FAILED" ||
    error.code === "HTTP_ERROR" ||
    error.code === "REDIRECT_ERROR" ||
    error.code === "TIMEOUT"
  ) {
    return "download-failed";
  }
  return "invalid-media";
}
