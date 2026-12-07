import { OPTIONS as chatOptions, POST as chatPost } from "@/app/api/v1/chat/completions/route";
import { chatStreamToMessages, errorFromChat, fromChatCompletion, MessagesError, messagesError, messageToSse, toChatCompletions } from "@/lib/chat/anthropic";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

const SSE = { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no" };

/**
 * The Anthropic Messages API on c0mpute: POST https://c0mpute.com/v1/messages
 * with a c0mpute key (`x-api-key: c0k_...` or `Authorization: Bearer c0k_...`).
 * Set a client's Anthropic base URL to https://c0mpute.com and it runs on the
 * c0mpute network: Claude model names go to the model router (haiku -> auto:fast,
 * sonnet -> auto:standard, opus -> auto:high), c0mpute model ids go straight
 * to that model. Tools, tool results, system prompts and streaming are
 * translated; images and thinking blocks are not (the models read text).
 * Billing, limits and routing are exactly /v1/chat/completions'.
 */
export async function POST(req: Request) {
  const body = await req.json().catch(() => undefined);
  if (body === undefined) return messagesError(400, "the request body is not valid JSON");
  let chat: Record<string, unknown>;
  try {
    chat = toChatCompletions(body);
  } catch (e) {
    if (e instanceof MessagesError) return messagesError(e.status, e.message, e.kind);
    throw e;
  }
  const requested = typeof (body as Record<string, unknown>).model === "string" ? String((body as Record<string, unknown>).model) : "auto";
  const headers = new Headers(req.headers);
  const xKey = req.headers.get("x-api-key");
  if (xKey && !headers.get("authorization")) headers.set("authorization", `Bearer ${xKey}`);
  headers.set("content-type", "application/json");
  headers.delete("content-length");
  const inner = new Request(new URL("/api/v1/chat/completions", req.url), { method: "POST", headers, body: JSON.stringify(chat), signal: req.signal });
  const r = await chatPost(inner);
  if (!r.ok) return errorFromChat(r);
  const pass: Record<string, string> = {};
  for (const h of ["x-c0mpute-route", "x-c0mpute-run", "access-control-allow-origin", "access-control-expose-headers"]) {
    const v = r.headers.get(h);
    if (v) pass[h] = v;
  }
  const type = r.headers.get("content-type") ?? "";
  if (type.includes("event-stream")) {
    if (!r.body) return messagesError(502, "the c0mpute network sent an empty stream");
    if (chat.stream) return new Response(chatStreamToMessages(r.body, requested), { headers: { ...SSE, ...pass } });
    await r.body.cancel().catch(() => {});
    return messagesError(502, "the c0mpute network streamed an answer to a non-streaming request");
  }
  const json = (await r.json().catch(() => null)) as Record<string, unknown> | null;
  if (!json) return messagesError(502, "the c0mpute network sent an unreadable answer");
  const msg = fromChatCompletion(json, requested);
  if (chat.stream) return new Response(messageToSse(msg), { headers: { ...SSE, ...pass } });
  return new Response(JSON.stringify(msg), { headers: { "content-type": "application/json", "cache-control": "no-store", ...pass } });
}

export const OPTIONS = chatOptions;
