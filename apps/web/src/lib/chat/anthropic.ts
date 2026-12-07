// The Anthropic Messages wire format on c0mpute (POST /v1/messages): a
// request in that shape becomes an OpenAI-shaped /v1/chat/completions
// request, and the answer (JSON or SSE) goes back in Messages shape. So any
// client built for that API (coding agents with a base-URL setting, SDKs)
// runs on c0mpute's open models and model router with nothing but a base URL
// and a c0mpute key. Claude model names route through the model router by
// tier; any c0mpute model id goes straight to that model.

import { randomBytes } from "node:crypto";

type Json = Record<string, unknown>;
type Block = Json & { type?: string };

export class MessagesError extends Error {
  constructor(
    public status: number,
    public kind: string,
    message: string,
  ) {
    super(message);
  }
}

/** Anthropic's error envelope. */
export function messagesError(status: number, message: string, kind?: string): Response {
  const type =
    kind ??
    (status === 400 || status === 404 || status === 413 ? "invalid_request_error" : status === 401 ? "authentication_error" : status === 402 ? "billing_error" : status === 403 ? "permission_error" : status === 429 ? "rate_limit_error" : status === 503 || status === 529 ? "overloaded_error" : "api_error");
  return new Response(JSON.stringify({ type: "error", error: { type, message } }), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

/**
 * A requested model as a c0mpute model: Claude names go to the router at a
 * matching effort (haiku fast, sonnet standard, opus high); anything else
 * (a c0mpute model id, "auto:<effort>", "expert:<slug>") is passed through.
 */
export function mapModel(model: unknown): string {
  if (typeof model !== "string" || !model.trim()) return "auto";
  const m = model.trim().toLowerCase();
  if (!m.startsWith("claude")) return model.trim();
  if (m.includes("haiku")) return "auto:fast";
  if (m.includes("opus")) return "auto:high";
  return "auto:standard";
}

const IMAGE_NOTE = "[an image was attached here; the models on c0mpute read text only]";

function blocks(content: unknown): Block[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (Array.isArray(content)) return content.filter((b): b is Block => !!b && typeof b === "object");
  return [];
}

function textOf(content: unknown): string {
  return blocks(content)
    .map((b) => (b.type === "text" ? String(b.text ?? "") : b.type === "image" || b.type === "document" ? IMAGE_NOTE : ""))
    .filter(Boolean)
    .join("\n");
}

/** A Messages request body as an OpenAI chat completions body. */
export function toChatCompletions(body: unknown): Json {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new MessagesError(400, "invalid_request_error", "the request body must be a JSON object");
  const b = body as Json;
  if (!Array.isArray(b.messages) || !b.messages.length) throw new MessagesError(400, "invalid_request_error", "messages: at least one message is required");
  const out: Json[] = [];
  const system = typeof b.system === "string" ? b.system : textOf(b.system);
  if (system) out.push({ role: "system", content: system });
  for (const [i, raw] of (b.messages as unknown[]).entries()) {
    const m = (raw && typeof raw === "object" ? raw : {}) as Json;
    if (m.role !== "user" && m.role !== "assistant") throw new MessagesError(400, "invalid_request_error", `messages.${i}.role: "user" or "assistant"`);
    const bs = blocks(m.content);
    if (m.role === "assistant") {
      const text = bs.filter((x) => x.type === "text").map((x) => String(x.text ?? "")).join("");
      const calls = bs
        .filter((x) => x.type === "tool_use" || x.type === "server_tool_use")
        .map((x) => ({ id: String(x.id ?? `toolu_${randomBytes(9).toString("base64url")}`), type: "function", function: { name: String(x.name ?? ""), arguments: JSON.stringify(x.input ?? {}) } }));
      // thinking / redacted_thinking blocks stay out: other models cannot use them.
      out.push(calls.length ? { role: "assistant", content: text || null, tool_calls: calls } : { role: "assistant", content: text });
      continue;
    }
    // A user turn: tool results become role "tool" messages (in order), the rest one user message.
    const rest: string[] = [];
    for (const x of bs) {
      if (x.type === "tool_result") {
        const t = typeof x.content === "string" ? x.content : textOf(x.content);
        out.push({ role: "tool", tool_call_id: String(x.tool_use_id ?? ""), content: x.is_error === true ? `ERROR: ${t}` : t || "(no output)" });
      } else if (x.type === "text") rest.push(String(x.text ?? ""));
      else if (x.type === "image" || x.type === "document") rest.push(IMAGE_NOTE);
    }
    if (rest.length) out.push({ role: "user", content: rest.join("\n") });
  }
  const req: Json = { model: mapModel(b.model), messages: out, stream: b.stream === true, plugins: false, mosh: false };
  if (b.stream === true) req.stream_options = { include_usage: true };
  const maxTokens = Number(b.max_tokens);
  if (Number.isFinite(maxTokens) && maxTokens > 0) req.max_tokens = Math.floor(maxTokens);
  if (typeof b.temperature === "number") req.temperature = b.temperature;
  if (typeof b.top_p === "number") req.top_p = b.top_p;
  if (Array.isArray(b.stop_sequences) && b.stop_sequences.length) req.stop = b.stop_sequences.slice(0, 4).map(String);
  if (Array.isArray(b.tools) && b.tools.length) {
    // Client tools only; Anthropic-hosted tools (web_search_..., bash_..., with a `type`) have no c0mpute equivalent here.
    const tools = (b.tools as Json[])
      .filter((t) => t && typeof t === "object" && typeof t.name === "string" && (t.type === undefined || t.type === "custom"))
      .map((t) => ({ type: "function", function: { name: t.name, description: typeof t.description === "string" ? t.description : "", parameters: t.input_schema && typeof t.input_schema === "object" ? t.input_schema : { type: "object", properties: {} } } }));
    if (tools.length) {
      req.tools = tools;
      const tc = (b.tool_choice ?? null) as Json | null;
      if (tc?.type === "any") req.tool_choice = "required";
      else if (tc?.type === "none") req.tool_choice = "none";
      else if (tc?.type === "tool" && typeof tc.name === "string") req.tool_choice = { type: "function", function: { name: tc.name } };
      else req.tool_choice = "auto";
      if (tc?.disable_parallel_tool_use === true) req.parallel_tool_calls = false;
    }
  }
  return req;
}

const STOP: Record<string, string> = { stop: "end_turn", length: "max_tokens", tool_calls: "tool_use", function_call: "tool_use", content_filter: "refusal" };
export const stopReason = (finish: unknown) => STOP[String(finish)] ?? "end_turn";

function parseArgs(s: unknown): unknown {
  if (s && typeof s === "object") return s;
  try {
    const v = JSON.parse(String(s ?? "") || "{}");
    return v && typeof v === "object" ? v : { value: v };
  } catch {
    return { _raw: String(s ?? "") };
  }
}

const msgId = () => `msg_${randomBytes(12).toString("base64url")}`;

/** An OpenAI chat completion as a Messages response. */
export function fromChatCompletion(c: Json, requestedModel: string): Json {
  const choice = ((c.choices as Json[] | undefined)?.[0] ?? {}) as Json;
  const msg = (choice.message ?? {}) as Json;
  const content: Json[] = [];
  if (typeof msg.content === "string" && msg.content) content.push({ type: "text", text: msg.content });
  for (const tc of (msg.tool_calls as Json[] | undefined) ?? []) {
    const fn = (tc.function ?? {}) as Json;
    content.push({ type: "tool_use", id: String(tc.id ?? `toolu_${randomBytes(9).toString("base64url")}`), name: String(fn.name ?? ""), input: parseArgs(fn.arguments) });
  }
  const usage = (c.usage ?? {}) as Json;
  return {
    id: msgId(),
    type: "message",
    role: "assistant",
    model: String(c.model ?? requestedModel),
    content,
    stop_reason: content.some((x) => x.type === "tool_use") ? "tool_use" : stopReason(choice.finish_reason),
    stop_sequence: null,
    usage: { input_tokens: Number(usage.prompt_tokens) || 0, output_tokens: Number(usage.completion_tokens) || 0 },
    ...(c.x_c0mpute_route ? { x_c0mpute_route: c.x_c0mpute_route } : {}),
  };
}

const sse = (event: string, data: Json) => `event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`;

/**
 * OpenAI chat completion SSE chunks -> Messages SSE events (message_start,
 * content_block_start/delta/stop for text and tool_use, message_delta,
 * message_stop). SSE comments and c0mpute's own objects are dropped, except
 * that comments become `ping` events so long waits keep the client alive.
 */
export function chatStreamToMessages(upstream: ReadableStream<Uint8Array>, requestedModel: string): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  let buf = "";
  let started = false;
  let model = requestedModel;
  let index = -1;
  let open: { kind: "text" } | { kind: "tool"; key: number } | null = null;
  const toolIndex = new Map<number, number>();
  let finish: unknown = null;
  let sawTool = false;
  let usage = { input_tokens: 0, output_tokens: 0 };
  let ended = false;
  const reader = upstream.getReader();

  return new ReadableStream<Uint8Array>({
    cancel() {
      reader.cancel().catch(() => {});
    },
    async start(ctrl) {
      const emit = (s: string) => ctrl.enqueue(enc.encode(s));
      const start = () => {
        if (started) return;
        started = true;
        emit(sse("message_start", { message: { id: msgId(), type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } }));
      };
      const close = () => {
        if (open) emit(sse("content_block_stop", { index }));
        open = null;
      };
      const end = (errMsg?: string) => {
        if (ended) return;
        ended = true;
        start();
        close();
        if (errMsg) {
          emit(sse("error", { error: { type: "api_error", message: errMsg } }));
          return;
        }
        emit(sse("message_delta", { delta: { stop_reason: sawTool ? "tool_use" : stopReason(finish), stop_sequence: null }, usage: { output_tokens: usage.output_tokens } }));
        emit(sse("message_stop", {}));
      };
      const onData = (data: string) => {
        if (data === "[DONE]") return end();
        let c: Json;
        try {
          c = JSON.parse(data) as Json;
        } catch {
          return;
        }
        if (c.error) {
          const e = c.error as Json;
          return end(String(e.message ?? "the c0mpute network returned an error"));
        }
        if (!Array.isArray(c.choices)) {
          if (c.usage) usage = { input_tokens: Number((c.usage as Json).prompt_tokens) || 0, output_tokens: Number((c.usage as Json).completion_tokens) || 0 };
          return;
        }
        if (typeof c.model === "string" && !started) model = c.model;
        start();
        if (c.usage) usage = { input_tokens: Number((c.usage as Json).prompt_tokens) || 0, output_tokens: Number((c.usage as Json).completion_tokens) || 0 };
        const ch = ((c.choices as Json[])[0] ?? {}) as Json;
        const d = (ch.delta ?? {}) as Json;
        if (typeof d.content === "string" && d.content) {
          if (open?.kind !== "text") {
            close();
            index++;
            open = { kind: "text" };
            emit(sse("content_block_start", { index, content_block: { type: "text", text: "" } }));
          }
          emit(sse("content_block_delta", { index, delta: { type: "text_delta", text: d.content } }));
        }
        for (const tc of (d.tool_calls as Json[] | undefined) ?? []) {
          const key = Number(tc.index ?? 0);
          const fn = (tc.function ?? {}) as Json;
          if (!toolIndex.has(key)) {
            close();
            index++;
            toolIndex.set(key, index);
            open = { kind: "tool", key };
            sawTool = true;
            emit(sse("content_block_start", { index, content_block: { type: "tool_use", id: String(tc.id ?? `toolu_${randomBytes(9).toString("base64url")}`), name: String(fn.name ?? ""), input: {} } }));
          }
          // Arguments for an earlier tool after another block opened cannot be
          // re-opened in this format; OpenAI streams one call at a time in practice.
          if (typeof fn.arguments === "string" && fn.arguments && open?.kind === "tool" && open.key === key) {
            emit(sse("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: fn.arguments } }));
          }
        }
        if (ch.finish_reason) finish = ch.finish_reason;
      };
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let nl: number;
          while ((nl = buf.indexOf("\n")) !== -1) {
            const line = buf.slice(0, nl).replace(/\r$/, "");
            buf = buf.slice(nl + 1);
            if (line.startsWith("data:")) onData(line.slice(5).trim());
            else if (line.startsWith(":") && !ended) emit(sse("ping", {}));
          }
        }
        if (buf.startsWith("data:")) onData(buf.slice(5).trim());
        end();
      } catch (e) {
        end(e instanceof Error ? e.message : String(e));
      } finally {
        ctrl.close();
      }
    },
  });
}

/** A rough token count (about 4 characters a token) for /v1/messages/count_tokens. */
export function countTokens(body: unknown): number {
  try {
    const req = toChatCompletions(body);
    const chars = JSON.stringify(req.messages).length + (req.tools ? JSON.stringify(req.tools).length : 0);
    return Math.max(1, Math.ceil(chars / 4));
  } catch {
    return 1;
  }
}

/** The OpenAI error envelope (or any failed body) as a Messages error. */
export async function errorFromChat(r: Response): Promise<Response> {
  const text = await r.text().catch(() => "");
  let message = text.slice(0, 2000) || `HTTP ${r.status}`;
  try {
    const j = JSON.parse(text) as Json;
    const e = (j.error ?? {}) as Json;
    if (typeof e.message === "string") message = e.message;
    else if (typeof j.error === "string") message = j.error;
  } catch {
    /* not JSON */
  }
  return messagesError(r.status, message);
}

/** A whole Messages response as the SSE events a streaming client expects (for a JSON answer to a streamed request). */
export function messageToSse(m: Json): string {
  const content = (m.content as Json[]) ?? [];
  let out = sse("message_start", { message: { ...m, content: [], stop_reason: null, usage: { input_tokens: (m.usage as Json)?.input_tokens ?? 0, output_tokens: 0 } } });
  content.forEach((b, index) => {
    if (b.type === "text") {
      out += sse("content_block_start", { index, content_block: { type: "text", text: "" } });
      out += sse("content_block_delta", { index, delta: { type: "text_delta", text: b.text } });
    } else {
      out += sse("content_block_start", { index, content_block: { ...b, input: {} } });
      out += sse("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(b.input ?? {}) } });
    }
    out += sse("content_block_stop", { index });
  });
  out += sse("message_delta", { delta: { stop_reason: m.stop_reason, stop_sequence: null }, usage: { output_tokens: (m.usage as Json)?.output_tokens ?? 0 } });
  return out + sse("message_stop", {});
}
