import assert from "node:assert/strict";
import test from "node:test";
import { QuoteProbeClient } from "../scripts/quote-poc.ts";
import { exactServerMessageId } from "../src/ilink/message-id.ts";

const session = { baseUrl: "https://example.invalid", botId: "test", controllerUserId: "owner", botToken: "test" };
const a = "9223372036854775806", b = "9223372036854775807";
function reply(id: number, ref: string, text = "st", from = "owner", group = "") {
  return `{"message_id":${id},"context_token":"test","from_user_id":"${from}","group_id":"${group}","item_list":[{"type":1,"text_item":{"text":"${text}"}${ref ? ',"ref_msg":' + ref : ""}}]}`;
}
function harness(messages: string[], receipts = [`{"message_id":${a}}`, `{"message_id":${b}}`]) {
  const events: string[] = [];
  const sent: unknown[] = [];
  const probe = new QuoteProbeClient({ fetch: async (url, options) => {
    if (String(url).endsWith("/getupdates")) {
      return new Response('{"get_updates_buf":"cursor","msgs":[' + messages.splice(0).join(",") + ']}');
    }
    assert.ok(String(url).endsWith("/sendmessage"));
    const { msg } = JSON.parse(String(options?.body));
    assert.equal(msg.to_user_id, "owner");
    sent.push(msg.client_id);
    return new Response(receipts.shift());
  } }, () => "context", (event) => events.push(event));
  const poll = async () => {
    const updates = await probe.getUpdates({ session, cursor: "" });
    assert.equal(updates.kind, "updates");
    assert.equal(updates.cursor, "cursor");
    return updates.messages.map(m => m.message_id);
  };
  return { probe, poll, events, sent };
}

test("quoted st replies in reverse order match two distinct adjacent uint64 server IDs", async () => {
  assert.equal(Number(a), Number(b));
  const { poll, events, sent } = harness([
    reply(1, `{"svr_id":${b}}`), reply(1, `{"svr_id":${b}}`),
    reply(2, `{"message_item":{"msg_id":${a},"type":0}}`),
  ]);
  assert.deepEqual(await poll(), []);
  assert.deepEqual(await poll(), []);
  assert.equal(new Set(sent).size, 2);
  assert.deepEqual(events, ["receipt-A","receipt-B","matched-B-svr_id","matched-A-msg_id","both-matched"]);
});

test("only replies to the probe are consumed, ambiguous and unrelated messages pass unmodified", async () => {
  const ref = `{"svr_id":"${b}"}`;
  const { poll, events } = harness([
    reply(1, ref, "st", "stranger"), reply(2, ref, "st", "owner", "group"), reply(3, ref, "hello"),
    reply(4, ""), reply(5, '{"svr_id":1}'), reply(6, '{"title":"A"}'),
    reply(7, `{"svr_id":"${b}","message_item":{"msg_id":"${a}"}}`),
  ]);
  assert.deepEqual(await poll(), [1,2,3,4,5,6,7]);
  assert.deepEqual(events.slice(2), ["plain-st","unknown-reference","no-reference-id","conflicting-reference"]);
});

test("missing or duplicate receipts never trigger a guessed match", async () => {
  for (const receipts of [['{"ret":0}'], ['{"message_id":"1"}','{"message_id":1}']]) {
    const { poll, events } = harness([reply(1,'{"svr_id":"1"}')], receipts);
    assert.deepEqual(await poll(), [1]);
    assert.ok(!events.some(e => e.startsWith("matched")));
  }
  for (const invalid of [undefined, null, 0, Number(a), "0", "-1", "18446744073709551616"]) {
    assert.equal(exactServerMessageId(invalid), undefined);
  }
});

test("a refusal can retry after a genuine st, with no background retry loop", async () => {
  const { poll, events, sent } = harness([reply(3,"")], ['{"ret":-2}', '{"message_id":7}', '{"message_id":8}']);
  assert.deepEqual(await poll(), [3]);
  assert.deepEqual(await poll(), []);
  assert.deepEqual(events, ["needs-input", "input-seen", "receipt-A", "receipt-B"]);
  assert.equal(sent.length, 3);
});
