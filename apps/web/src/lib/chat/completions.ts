// OpenAI-shaped chat on the c0mpute network. Every request runs on an Infernet
// provider node (p2p_only: never the paid hosted fallback) under c0mpute's
// trusted client key; c0mpute users are rate-limited per account here.

import { parseAutoModel } from "@/lib/router";
import { parseTooling, renderMessages, type Tooling } from "./tools";
import { expandCommands, usedCommand } from "./command-registry";
import { contextTokensFromEnv, fitContext, promptBudget } from "./context-budget";
import { captureWorker, conversationKey, preferredWorker } from "./affinity";

export type ChatMessage = { role: "system" | "user" | "assistant"; content: string };
export type ChatRequest = {
  model?: string;
  messages: ChatMessage[];
  stream?: boolean;
  temperature?: number;
  max_tokens?: number;
  /** OpenAI tools / tool_choice / parallel_tool_calls (lib/chat/tools.ts). Never forwarded as-is. */
  tooling?: Tooling;
  /** stream_options.include_usage */
  include_usage?: boolean;
  /** The prompt command (`/analyze`, commands/*.md) this conversation used last. Never forwarded. */
  command?: string;
};

const MAX_CHARS = 200_000;
const MAX_MESSAGES = 200;

/**
 * Validate a client body and strip it down to what we forward. Prompt
 * commands in user turns are expanded (lib/chat/command-registry.ts). Messages come
 * back as plain system/user/assistant strings: content-part arrays are
 * flattened to their text, and tool history (assistant tool_calls, role
 * "tool") is rendered into the `<tool_call>` / `<tool_response>` format the
 * models were trained on (lib/chat/tools.ts).
 */
export function parseChatRequest(body: unknown): ChatRequest | string {
  if (!body || typeof body !== "object") return "body must be a JSON object";
  const b = body as Record<string, unknown>;
  if (!Array.isArray(b.messages) || b.messages.length === 0) return "messages[] is required";
  if (b.messages.length > MAX_MESSAGES) return `at most ${MAX_MESSAGES} messages`;
  const rendered = renderMessages(b.messages);
  if (typeof rendered === "string") return rendered;
  // Prompt commands (`/analyze <question>`, commands/*.md): the command's
  // instructions join the system turn and the user turn keeps the question.
  const messages = expandCommands(rendered, C0_SYSTEM_PROMPT);
  const chars = messages.reduce((n, m) => n + m.content.length, 0);
  if (chars > MAX_CHARS) return `messages total more than ${MAX_CHARS} characters`;
  const tooling = parseTooling(b);
  if (typeof tooling === "string") return tooling;
  const jsonNote = responseFormatNote(b.response_format);
  if (jsonNote && typeof jsonNote === "object") return jsonNote.error;
  if (jsonNote) {
    // Into the caller's system prompt, or after the house prompt it would have had.
    const i = messages.findIndex((m) => m.role === "system");
    if (i >= 0) messages[i] = { role: "system", content: `${messages[i].content}\n\n${jsonNote}` };
    else messages.unshift({ role: "system", content: `${C0_SYSTEM_PROMPT}\n\n${jsonNote}` });
  }
  const out: ChatRequest = { messages, stream: b.stream === true };
  const cmd = usedCommand(rendered);
  if (cmd) out.command = cmd.name;
  // Prompt commands do arithmetic: sample tighter unless the caller chose a temperature.
  if (cmd && typeof b.temperature !== "number") out.temperature = 0.2;
  if (tooling && tooling.choice !== "none") out.tooling = tooling;
  const so = b.stream_options as Record<string, unknown> | undefined;
  if (so && typeof so === "object" && so.include_usage === true) out.include_usage = true;
  // "auto" and the router aliases ("auto:high", ...) are not model ids.
  if (typeof b.model === "string" && b.model && !parseAutoModel(b.model)) out.model = b.model.slice(0, 200);
  if (typeof b.temperature === "number" && Number.isFinite(b.temperature)) {
    out.temperature = Math.min(2, Math.max(0, b.temperature));
  }
  const maxTokens = typeof b.max_completion_tokens === "number" ? b.max_completion_tokens : b.max_tokens;
  if (typeof maxTokens === "number" && Number.isFinite(maxTokens)) {
    out.max_tokens = Math.min(8192, Math.max(1, Math.floor(maxTokens)));
  }
  return out;
}

/**
 * `response_format`: Infernet carries no format field to the node, so JSON
 * mode is an instruction appended as a system turn (the router also checks
 * the reply parses when it routes). "text" or absent: nothing.
 */
export function responseFormatNote(rf: unknown): string | null | { error: string } {
  if (rf === undefined || rf === null) return null;
  if (typeof rf !== "object") return { error: "response_format must be an object" };
  const r = rf as Record<string, unknown>;
  if (r.type === "text") return null;
  const base = "Respond with one valid JSON object only: no prose, no code fences.";
  if (r.type === "json_object") return base;
  if (r.type === "json_schema") {
    const js = r.json_schema as Record<string, unknown> | undefined;
    const schema = js && typeof js === "object" ? js.schema : undefined;
    return schema ? `${base} It must match this JSON Schema:\n${JSON.stringify(schema).slice(0, 8000)}` : base;
  }
  return { error: 'response_format.type must be "text", "json_object" or "json_schema"' };
}

/** The request as Infernet takes it: only the fields it reads. */
function wireBody(req: ChatRequest) {
  const { tooling: _t, include_usage: _u, command: _c, ...rest } = req;
  return rest;
}

export type Upstream = (path: string, init?: RequestInit) => Promise<Response>;

/**
 * Who is answering. Without it an open-weight model introduces itself from
 * its training data ("I'm Qwen, created by Alibaba Cloud, on servers in
 * Shanghai"), which is false here: the answer comes from a peer node.
 */
export const C0_SYSTEM_PROMPT =
  "You are c0, the assistant in c0mpute chat (c0mpute.com). Your replies are generated by an open-weight model " +
  "running on a peer node of the c0mpute / Infernet peer-to-peer compute network, not on any company's cloud. " +
  "If asked who you are, say you are c0 on the c0mpute network running an open-weight model; do not claim to be " +
  "a product of the model's original publisher or to run on their servers. You do not know which node or machine " +
  "is serving you. If asked about cost, say chats are billed to the user's c0mpute.com balance when they have one, " +
  "otherwise they use the free daily allowance, and the details are on c0mpute.com. Be concise and helpful.";

/**
 * Assistant turns that were never answers: the provider daemon's stub engine
 * and raw engine errors. Clients (the TUI, the PWA) keep them in history and
 * resend them, and a small model then copies the pattern word for word: after
 * a dozen stub turns qwen2.5:0.5b answered "we on?" with the stub text itself
 * (2026-11-11), long after the stub node was gone.
 */
const POISON_RE =
  /This is a stub response from the provider daemon|^ollama HTTP \d{3}:|^the c0mpute network is restarting or busy|^no (live node|Infernet node)/;

export function isPoisonedTurn(m: ChatMessage): boolean {
  return m.role === "assistant" && POISON_RE.test(m.content.trim());
}

/** Drop poisoned assistant turns, then prepend the c0 system prompt unless the caller sent its own. */
export function withHousePrompt(messages: ChatMessage[]): ChatMessage[] {
  const clean = messages.filter((m) => !isPoisonedTurn(m));
  if (clean.some((m) => m.role === "system")) return clean;
  return [{ role: "system", content: C0_SYSTEM_PROMPT }, ...clean];
}

/**
 * The messages a node receives: house prompt, then fitted to the node's
 * context window (lib/chat/context-budget.ts). Unchanged while they fit.
 */
export function wireMessages(req: ChatRequest, contextTokens = contextTokensFromEnv()): ChatMessage[] {
  const { messages, report } = fitContext(withHousePrompt(req.messages), promptBudget(contextTokens, req.max_tokens));
  if (report.compacted) {
    console.info(
      `chat context: compacted ${report.before} -> ${report.after} tokens (budget ${report.budget}, ` +
        `clipped ${report.clippedResults} tool results, dropped ${report.droppedMessages} messages)`,
    );
  }
  return messages;
}

/** Forward to Infernet; the Response (JSON or SSE) is handed back as-is. */
export async function forwardChat(upstream: Upstream, req: ChatRequest, signal?: AbortSignal) {
  // Affinity (lib/chat/affinity.ts): ask for the node that served this
  // conversation's last turn (its prompt cache is warm) and remember who
  // answers this one.
  const key = conversationKey(req.model, req.messages);
  const prefer = preferredWorker(key);
  const res = await upstream("/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", accept: req.stream ? "text/event-stream" : "application/json" },
    body: JSON.stringify({ ...wireBody(req), messages: wireMessages(req), p2p_only: true, ...(prefer ? { prefer_worker: prefer } : {}) }),
    signal,
  });
  return res.ok ? captureWorker(res, key) : res;
}

/**
 * The answer text, for MCP and server callers. Streamed underneath
 * (streamChatText): no total ceiling, so a slow node that keeps writing
 * finishes; the caller's signal still ends it at once.
 */
export async function chatText(upstream: Upstream, req: ChatRequest, signal?: AbortSignal, onStatus?: (message: string) => void): Promise<{ text: string; model: string }> {
  const r = await streamChatText(upstream, req, { signal, onStatus });
  return { text: r.text, model: r.model };
}

/** An upstream failure that keeps its HTTP status (402 top up, 429, 503...). */
export class UpstreamError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/**
 * How long a streamed step may wait for its first token, all told: headers,
 * the network's queue and its retries. Status lines and keepalives do not
 * reset it (2026-11-28: they did, and a job still queued for a free slot
 * was failed as "the node stopped answering" 120 s after its last status).
 */
export const STEP_FIRST_BYTE_MS = 600_000;
/** How long a streamed step may go without a byte once the node is writing tokens. */
export const STEP_IDLE_MS = 120_000;

export type StreamedText = {
  text: string;
  model: string;
  finishReason?: string;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
  /** From the first token to the end, ms: the node's writing speed without the queue (streamed answers only). */
  genMs?: number;
  /** From sending the request to the first token, ms: queue, auction and model load. */
  firstTokenMs?: number;
};

/**
 * The answer text like chatText, but streamed from the node so the caller
 * hears progress (the network's own `: status` lines and a running token
 * count) and a slow node that keeps writing is never cut off: the only
 * timeouts are a first-byte wait and an idle gap, not a total ceiling.
 * chatText's 5-minute ceiling killed long plugin-chat answers from 9B nodes
 * at ~2 tok/s with "The operation timed out." after minutes of silence
 * (2026-11-28). A JSON (non-SSE) answer is accepted too.
 */
export async function streamChatText(
  upstream: Upstream,
  req: ChatRequest,
  opts: {
    signal?: AbortSignal;
    onStatus?: (message: string) => void;
    /** Infernet's `: route {...}` lines (which node served it and why), as their JSON text. */
    onRoute?: (json: string) => void;
    firstByteMs?: number;
    idleMs?: number;
    /**
     * Give up on a node that writes slower than this many tokens a second,
     * measured from its first token and checked once slowAfterMs have passed.
     * Off when unset: a caller with no other model to try keeps the slow answer.
     */
    minTokensPerSec?: number;
    slowAfterMs?: number;
    /**
     * Give up before the first token when the network says the node needs
     * longer than this ("running on a node (about 64 s)"). Off when unset.
     */
    maxEtaSec?: number;
  } = {},
): Promise<StreamedText> {
  const idle = new AbortController();
  const signal = opts.signal ? AbortSignal.any([opts.signal, idle.signal]) : idle.signal;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let started = false;
  const arm = () => {
    clearTimeout(timer);
    const ms = started ? (opts.idleMs ?? STEP_IDLE_MS) : (opts.firstByteMs ?? STEP_FIRST_BYTE_MS);
    const why = started
      ? `the node stopped answering (nothing for ${Math.round(ms / 1000)} s); try again`
      : `no node started on this within ${ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`}; the network is busy, try again in a minute`;
    timer = setTimeout(() => idle.abort(new DOMException(why, "TimeoutError")), ms);
  };
  const reason = (e: unknown) => (idle.signal.aborted && idle.signal.reason instanceof Error ? idle.signal.reason : e);
  // Keepalives and status lines re-arm the idle timer, so a node writing a
  // token every 20 s held a turn for 12 minutes (2026-12-20, devstral on a
  // 16 GB laptop at 0.05 tokens a second). The pace is checked on its own.
  let slowTimer: ReturnType<typeof setInterval> | undefined;
  let firstTokenAt = 0;
  let written = 0; // tokens so far: SSE pieces, or a quarter of the characters when a node sends big pieces
  const watchPace = () => {
    const min = opts.minTokensPerSec;
    if (!min || slowTimer) return;
    const after = opts.slowAfterMs ?? SLOW_AFTER_MS;
    firstTokenAt = Date.now();
    slowTimer = setInterval(
      () => {
        const secs = (Date.now() - firstTokenAt) / 1000;
        if (secs * 1000 < after) return;
        const rate = written / secs;
        if (rate < min) idle.abort(new SlowNodeError(rate));
      },
      Math.max(10, Math.min(2000, after / 4)),
    );
  };
  arm();
  const sentAt = Date.now();
  try {
    const res = await forwardChat(upstream, { ...req, stream: true }, signal);
    const type = res.headers.get("content-type") ?? "";
    if (!type.includes("event-stream") || !res.body) {
      if (!type.includes("json")) {
        // An nginx/HTML page (Infernet restarting, a deploy).
        await res.body?.cancel().catch(() => {});
        if (!res.ok) throw new UpstreamError(503, `the c0mpute network is restarting or busy (upstream HTTP ${res.status}); try again in a minute`);
      }
      const body = (await res.json().catch(() => ({}))) as {
        model?: string;
        choices?: { message?: { content?: string }; finish_reason?: string }[];
        usage?: { prompt_tokens?: number; completion_tokens?: number };
        error?: { message?: string };
      };
      if (!res.ok || body.error) throw new UpstreamError(res.ok ? 502 : res.status, body.error?.message || `inference failed (HTTP ${res.status})`);
      return {
        text: body.choices?.[0]?.message?.content ?? "",
        model: body.model ?? req.model ?? "auto",
        finishReason: body.choices?.[0]?.finish_reason,
        usage: body.usage,
      };
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    let text = "";
    let model = req.model ?? "auto";
    let pieces = 0;
    let lastNote = 0;
    let finishReason: string | undefined;
    let usage: StreamedText["usage"];
    let firstPieceAt = 0;
    let tooLong: LongEtaError | null = null;
    const result = (): StreamedText => ({ text, model, finishReason, usage, ...(firstPieceAt ? { genMs: Date.now() - firstPieceAt, firstTokenMs: firstPieceAt - sentAt } : {}) });
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      // Before the first token only the fixed queue budget runs; after it,
      // any byte (token, status, keepalive) proves the node is alive.
      if (started) arm();
      buf += dec.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line.startsWith(": status")) {
          try {
            const s = JSON.parse(line.slice(8).trim()) as { message?: unknown };
            if (typeof s.message === "string" && s.message) {
              const eta = !started && opts.maxEtaSec ? quotedEtaSec(s.message) : null;
              if (eta !== null && eta > opts.maxEtaSec!) tooLong = new LongEtaError(eta);
              else opts.onStatus?.(s.message);
            }
          } catch {}
          if (tooLong) {
            idle.abort(tooLong);
            throw tooLong;
          }
          continue;
        }
        if (line.startsWith(": route ")) {
          const raw = routeJson(line.slice(8));
          if (raw) opts.onRoute?.(raw);
          continue;
        }
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (data === "[DONE]") {
          void reader.cancel().catch(() => {});
          return result();
        }
        let j: {
          model?: string;
          error?: { message?: string };
          choices?: { delta?: { content?: string }; finish_reason?: string | null }[];
          usage?: { prompt_tokens?: number; completion_tokens?: number };
        };
        try {
          j = JSON.parse(data);
        } catch {
          continue;
        }
        if (j.error) throw new UpstreamError(502, j.error.message || "inference failed");
        if (typeof j.model === "string" && j.model) model = j.model;
        if (j.choices?.[0]?.finish_reason) finishReason = j.choices[0].finish_reason;
        if (j.usage) usage = j.usage;
        const piece = j.choices?.[0]?.delta?.content;
        if (typeof piece === "string" && piece) {
          if (!started) {
            started = true;
            firstPieceAt = Date.now();
            arm();
            watchPace();
          }
          text += piece;
          pieces++;
          written = Math.max(pieces, Math.floor(text.length / 4));
          const t = Date.now();
          if (t - lastNote >= 1000) {
            lastNote = t;
            opts.onStatus?.(`a node is writing… ${pieces} tokens`);
          }
        }
      }
    }
    return result();
  } catch (e) {
    throw reason(e);
  } finally {
    clearTimeout(timer);
    clearInterval(slowTimer);
  }
}

/** A node that started answering but writes too slowly to wait for. */
export class SlowNodeError extends DOMException {
  constructor(readonly tokensPerSec: number) {
    super(`the node answering was too slow (${tokensPerSec.toFixed(2)} tokens a second)`, "TimeoutError");
  }
}

/** The node that took the job quoted a longer run than the caller will wait for. */
export class LongEtaError extends DOMException {
  constructor(readonly etaSec: number) {
    super(`the node that took this quoted about ${etaSec} s`, "TimeoutError");
  }
}

/** Seconds in the network's "running on a node (about 64 s)" / "(about 1:05 left)" status, or null. */
export function quotedEtaSec(message: string): number | null {
  if (!/running on a node/i.test(message)) return null;
  const clock = message.match(/about (\d+):(\d{2})/);
  if (clock) return Number(clock[1]) * 60 + Number(clock[2]);
  const secs = message.match(/about (\d+) ?s\b/);
  if (secs) return Number(secs[1]);
  const mins = message.match(/about (\d+) ?min/);
  return mins ? Number(mins[1]) * 60 : null;
}

/** A quoted run longer than this sends the turn to the next model at once, when there is one. */
export const CHAIN_MAX_ETA_SEC = 25;

/** How long a node may write before its pace is judged. */
export const SLOW_AFTER_MS = 20_000;
/** Slower than this (tokens a second) and another model is tried, when there is one. */
export const MIN_TOKENS_PER_SEC = 2;
/** How long a model with another behind it may take to write its first token. */
export const CHAIN_FIRST_TOKEN_MS = 40_000;

/** Worth trying another model: the network or the node failed, not the request. */
function retryable(e: unknown): boolean {
  // 402: this model needs a balance (GPU-class models are never free); a later one in the list may be free.
  if (e instanceof UpstreamError) return e.status >= 500 || e.status === 408 || e.status === 429 || e.status === 402;
  return e instanceof DOMException && e.name === "TimeoutError";
}

/**
 * streamChatText over a list of models: the first one that answers at a
 * usable pace wins. Every model but the last gets a short first-token wait
 * and the pace check; the last keeps the patient defaults, so a slow answer
 * still beats none. Nothing reaches the person until a model finishes (the
 * callers buffer the text), so dropping a half-written answer is safe.
 */
export async function streamChatTextChain(
  upstream: Upstream,
  req: ChatRequest,
  models: string[],
  opts: Parameters<typeof streamChatText>[2] & {
    /** A model was given up on (slow: it was answering, but under the pace floor). */
    onFailed?: (model: string, ms: number, slow: boolean) => void;
  } = {},
): Promise<StreamedText> {
  const chain = [...new Set(models.filter(Boolean))];
  if (chain.length < 2) return streamChatText(upstream, chain[0] ? { ...req, model: chain[0] } : req, opts);
  let lastError: unknown;
  for (let i = 0; i < chain.length; i++) {
    const model = chain[i];
    const last = i === chain.length - 1;
    const t0 = Date.now();
    try {
      return await streamChatText(
        upstream,
        { ...req, model },
        last
          ? opts
          : {
              ...opts,
              firstByteMs: Math.min(opts.firstByteMs ?? STEP_FIRST_BYTE_MS, CHAIN_FIRST_TOKEN_MS),
              minTokensPerSec: opts.minTokensPerSec ?? MIN_TOKENS_PER_SEC,
              maxEtaSec: opts.maxEtaSec ?? CHAIN_MAX_ETA_SEC,
            },
      );
    } catch (e) {
      if (opts.signal?.aborted || last || !retryable(e)) throw e;
      lastError = e;
      try {
        // A quoted run counts as that long a wait, not the second it took to hear it.
        opts.onFailed?.(model, e instanceof LongEtaError ? e.etaSec * 1000 : Date.now() - t0, e instanceof SlowNodeError);
      } catch {
        /* learning never breaks a reply */
      }
      opts.onStatus?.(
        e instanceof SlowNodeError
          ? "that node was too slow; asking a faster one…"
          : e instanceof LongEtaError
            ? `that node needs about ${e.etaSec} s; asking a faster one…`
            : "that model did not answer; asking another…",
      );
    }
  }
  throw lastError;
}

/** Most bytes of route info passed on (Infernet's own is far smaller). */
const MAX_ROUTE_BYTES = 16_384;

/**
 * The JSON text of an Infernet `: route {...}` line, re-serialised so it is one
 * line of plain JSON, or null when it is not a JSON object or too big.
 */
export function routeJson(text: string): string | null {
  const t = text.trim();
  if (!t.startsWith("{") || t.length > MAX_ROUTE_BYTES) return null;
  try {
    const v = JSON.parse(t) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? JSON.stringify(v) : null;
  } catch {
    return null;
  }
}

/**
 * Infernet's route headers (x-infernet-route, -provider, -model, -job,
 * -route-info, -worker, -source), to pass on to the caller unchanged.
 */
export function infernetRouteHeaders(h: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of ["x-infernet-route", "x-infernet-provider", "x-infernet-model", "x-infernet-job", "x-infernet-route-info", "x-infernet-worker", "x-infernet-source"]) {
    const v = h.get(name);
    if (v && v.length <= 2048) out[name] = v;
  }
  return out;
}

/**
 * Infernet's route headers as one `: route {...}` SSE comment, for a stream
 * whose headers do not reach the caller (a resumable run answers with its own
 * headers): the route-info JSON when Infernet sent it, else the plain
 * x-infernet-* values. Null when there is nothing to say.
 */
export function routeCommentFromHeaders(h: Headers): string | null {
  const info = h.get("x-infernet-route-info");
  const fromInfo = info ? routeJson(info) : null;
  if (fromInfo) return `: route ${fromInfo}\n\n`;
  const out: Record<string, string> = {};
  for (const [key, name] of [
    ["route", "x-infernet-route"],
    ["provider", "x-infernet-provider"],
    ["model", "x-infernet-model"],
    ["job", "x-infernet-job"],
    ["worker", "x-infernet-worker"],
    ["source", "x-infernet-source"],
  ] as const) {
    const v = h.get(name);
    if (v && v.length <= 2048) out[key] = v;
  }
  return Object.keys(out).length ? `: route ${JSON.stringify(out)}\n\n` : null;
}

/** `body` with a `: route` comment (from `h`) in front, or `body` itself when there is none. */
export function withRouteComment(body: ReadableStream<Uint8Array>, h: Headers): ReadableStream<Uint8Array> {
  const comment = routeCommentFromHeaders(h);
  if (!comment) return body;
  const reader = body.getReader();
  let sent = false;
  return new ReadableStream<Uint8Array>({
    async pull(ctrl) {
      if (!sent) {
        sent = true;
        ctrl.enqueue(new TextEncoder().encode(comment));
        return;
      }
      try {
        const { done, value } = await reader.read();
        if (done) ctrl.close();
        else if (value) ctrl.enqueue(value);
      } catch (e) {
        ctrl.error(e);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

export async function listModels(upstream: Upstream): Promise<string[]> {
  const res = await upstream("/v1/models", { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`models HTTP ${res.status}`);
  const body = (await res.json()) as { data?: { id: string }[] };
  return (body.data ?? []).map((m) => m.id);
}
