import type { WireMessageItem } from "./protocol.ts";

export function exactServerMessageId(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value !== "string" || !/^[1-9]\d{0,19}$/u.test(value)) return undefined;
  return BigInt(value) <= 18_446_744_073_709_551_615n ? value : undefined;
}

// undefined = no task quote. null = a quote with no trustworthy unique ID.
// The text/title, context token and arrival order are never routing evidence.
export function quotedMessageId(items: readonly WireMessageItem[]): string | null | undefined {
  let id: string | undefined;
  for (const item of items) {
    const ref = item.ref_msg;
    if (!ref) continue;
    const nested = ref.message_item;
    const candidates = [ref.svr_id, nested?.msg_id]
      .filter(value => value !== undefined && value !== "" && value !== 0 && value !== "0");
    if (!candidates.length) {
      // Legacy inline files and transcribed audio remain ordinary attachments.
      if (nested?.image_item || nested?.video_item || nested?.voice_item || nested?.file_item) continue;
      return null;
    }
    for (const value of candidates) {
      const next = exactServerMessageId(value);
      if (!next || (id && next !== id)) return null;
      id = next;
    }
  }
  return id;
}
