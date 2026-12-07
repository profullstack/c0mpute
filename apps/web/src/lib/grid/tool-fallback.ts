// Paid fallback for TOOL CALLS (DIP 0054): a Grid key with fallback "paid"
// (or a body with c0mpute_fallback: "paid") that sends OpenAI `tools` (Claude
// Code through /v1/messages, Codex, any agent) gets c0mpute first, with the
// short c0mpute wait the house rule asks for, then OpenAI or Claude with the
// same tools when the network fails or is too slow. The paid providers take
// turns call by call (OpenAI, Anthropic, OpenAI...), skipping one with no key.
//
// Billing is the plain-text fallback's (lib/ai/text.ts): c0mpute's own
// tokens are billed by the network; a paid answer is charged MARKUP (1.25x)
// its list price to the person's balance BEFORE it is handed over, as usage
// kind "ai.fallback". Nobody whose balance cannot pay the worst case of one
// call gets a fallback (c0mpute only, with its long waits).
//
// Pure apart from the deps passed in (tests pass fakes).

import { randomBytes } from "node:crypto";
import type { AiTextDeps } from "../ai/text";
import { FALLBACK_KIND, MARKUP } from "../ai/text";
import { PAID_OUTPUT_ALLOWANCE, fallbackLine, paidCostUsd, paidPrice, type PerMillion } from "../ai/fallback";
import type { ChatRequest } from "../chat/completions";
import type { ParsedReply, ToolCall, Usage } from "../chat/tools";
import { estimateUsage, toolCompletionJson, toolStreamChunks } from "../chat/tools";
import type { ToolRun } from "../chat/tools-http";
import { ToolChatError } from "../chat/tools-http";

export const DEFAULT_OPENAI_TOOL_MODEL = "gpt-5-mini";
export const DEFAULT_ANTHROPIC_TOOL_MODEL = "claude-haiku-5-5";
const round6 = (n: number) => Math.round(n * 1e6) / 1e6;
const MIN_CHARGE_USD = 0.000001;

/** One paid tool-call answer, in OpenAI terms. */
export type PaidToolAnswer = {
  provider: "openai" | "anthropic";
  model: string;
  content: string | null;
  calls: ToolCall[];
  finish_reason: string;
  prompt_tokens: number;
  completion_tokens: number;
};

export type PaidToolProvider = {
  name: "openai" | "anthropic";
  model: string;
  call: (raw: Record<string, unknown>, maxTokens: number, signal: AbortSignal) => Promise<PaidToolAnswer>;
};

export type ToolFallbackDeps = {
  text: Pick<AiTextDeps, "balance" | "charge" | "topUpUrl">;
  /** The paid providers with a key, in rotation order (none: c0mpute only). */
  providers: PaidToolProvider[];
  /** The c0mpute leg: the normal tool path (lib/chat/tools-http runTools), given the wait it must respect. */
  c0mpute: (signal: AbortSignal, budgetMs: number) => Promise<ToolRun>;
  /** How long c0mpute gets before a paid provider takes over (C0MPUTE_AI_BUDGET_MS, default 40 s). */
  budgetMs: number;
  /** Provider timeout. */
  paidTimeoutMs?: number;
  table?: Record<string, PerMillion>;
};

let turn = 0;
/** Tests: reset the rotation. */
export function resetToolRotation() {
  turn = 0;
}

/** The most one paid tool call could cost us, at the dearest provider configured. */
export function worstToolCallUsd(providers: PaidToolProvider[], raw: Record<string, unknown>, maxTokens: number, table?: Record<string, PerMillion>): number {
  if (!providers.length) return 0;
  const input = Math.ceil(JSON.stringify({ m: raw.messages ?? [], t: raw.tools ?? [] }).length / 3);
  let worst = 0;
  for (const p of providers) {
    const { price } = paidPrice(p.model, input, table);
    worst = Math.max(worst, (input * price.input_per_m_usd + (maxTokens + PAID_OUTPUT_ALLOWANCE) * price.output_per_m_usd) / 1e6);
  }
  return worst;
}

// ── OpenAI ──────────────────────────────────────────────────────────────────

/** The OpenAI body for a paid tool call: the client's own messages and tools, our model. */
export function openAiToolBody(raw: Record<string, unknown>, model: string, maxTokens: number): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model,
    messages: raw.messages,
    tools: raw.tools,
    max_completion_tokens: maxTokens + PAID_OUTPUT_ALLOWANCE,
  };
  if (raw.tool_choice !== undefined) body.tool_choice = raw.tool_choice;
  if (raw.parallel_tool_calls !== undefined) body.parallel_tool_calls = raw.parallel_tool_calls;
  return body;
}

export function openAiToolProvider(apiKey: string, model = DEFAULT_OPENAI_TOOL_MODEL, f: typeof fetch = fetch): PaidToolProvider {
  return {
    name: "openai",
    model,
    async call(raw, maxTokens, signal) {
      const r = await f("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        body: JSON.stringify(openAiToolBody(raw, model, maxTokens)),
        signal,
      });
      const j = (await r.json().catch(() => ({}))) as Record<string, unknown>;
      if (!r.ok) throw new Error(`openai ${r.status}: ${String((j.error as { message?: string } | undefined)?.message ?? "").slice(0, 300)}`);
      const choice = ((j.choices as unknown[]) ?? [])[0] as { message?: { content?: unknown; tool_calls?: ToolCall[] }; finish_reason?: string } | undefined;
      const u = (j.usage ?? {}) as Record<string, number>;
      const calls = (choice?.message?.tool_calls ?? []).filter((c) => c?.function?.name).map((c) => ({ id: c.id, type: "function" as const, function: { name: c.function.name, arguments: c.function.arguments ?? "{}" } }));
      const content = typeof choice?.message?.content === "string" && choice.message.content ? choice.message.content : null;
      if (!content && !calls.length) throw new Error("openai: empty answer");
      return { provider: "openai", model: typeof j.model === "string" ? j.model : model, content, calls, finish_reason: calls.length ? "tool_calls" : choice?.finish_reason || "stop", prompt_tokens: Number(u.prompt_tokens) || 0, completion_tokens: Number(u.completion_tokens) || 0 };
    },
  };
}

// ── Anthropic ───────────────────────────────────────────────────────────────

type Block = Record<string, unknown>;

function textOf(c: unknown): string {
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return (c as Array<Record<string, unknown>>).map((p) => (p?.type === "text" && typeof p.text === "string" ? p.text : "")).join("\n");
  return c == null ? "" : JSON.stringify(c);
}

function parseArgs(a: unknown): unknown {
  if (typeof a !== "string") return a ?? {};
  try {
    const v = JSON.parse(a);
    return v && typeof v === "object" ? v : { value: v };
  } catch {
    return { raw: a };
  }
}

/**
 * An OpenAI chat body (messages with tool_calls and role "tool", `tools`,
 * `tool_choice`) as an Anthropic Messages body.
 */
export function anthropicToolBody(raw: Record<string, unknown>, model: string, maxTokens: number): Record<string, unknown> {
  const system: string[] = [];
  const out: Array<{ role: "user" | "assistant"; content: Block[] }> = [];
  const push = (role: "user" | "assistant", blocks: Block[]) => {
    if (!blocks.length) return;
    const last = out[out.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else out.push({ role, content: blocks });
  };
  for (const m of (Array.isArray(raw.messages) ? raw.messages : []) as Array<Record<string, unknown>>) {
    const role = String(m?.role);
    if (role === "system" || role === "developer") {
      const t = textOf(m.content);
      if (t.trim()) system.push(t);
    } else if (role === "user") {
      const t = textOf(m.content);
      if (t) push("user", [{ type: "text", text: t }]);
    } else if (role === "assistant") {
      const blocks: Block[] = [];
      const t = textOf(m.content);
      if (t.trim()) blocks.push({ type: "text", text: t });
      for (const c of (Array.isArray(m.tool_calls) ? m.tool_calls : []) as ToolCall[]) {
        if (c?.function?.name) blocks.push({ type: "tool_use", id: c.id || `call_${randomBytes(6).toString("hex")}`, name: c.function.name, input: parseArgs(c.function.arguments) });
      }
      push("assistant", blocks);
    } else if (role === "tool") {
      push("user", [{ type: "tool_result", tool_use_id: String(m.tool_call_id ?? ""), content: textOf(m.content) }]);
    }
  }
  if (!out.length || out[0]!.role !== "user") out.unshift({ role: "user", content: [{ type: "text", text: "(conversation start)" }] });
  const tools = ((Array.isArray(raw.tools) ? raw.tools : []) as Array<{ function?: { name?: string; description?: string; parameters?: unknown } }>)
    .filter((t) => t?.function?.name)
    .map((t) => ({ name: t.function!.name!, ...(t.function!.description ? { description: t.function!.description } : {}), input_schema: (t.function!.parameters as object) ?? { type: "object", properties: {} } }));
  const body: Record<string, unknown> = { model, max_tokens: maxTokens + PAID_OUTPUT_ALLOWANCE, messages: out };
  if (system.length) body.system = system.join("\n\n");
  const choice = raw.tool_choice;
  if (choice === "none") return body; // no tools offered at all
  if (tools.length) body.tools = tools;
  if (choice === "required") body.tool_choice = { type: "any" };
  else if (choice && typeof choice === "object") {
    const name = (choice as { function?: { name?: string } }).function?.name;
    if (name) body.tool_choice = { type: "tool", name };
  }
  if (raw.parallel_tool_calls === false && body.tool_choice) (body.tool_choice as Record<string, unknown>).disable_parallel_tool_use = true;
  return body;
}

/** An Anthropic Messages response as an OpenAI answer. */
export function fromAnthropic(j: Record<string, unknown>, model: string): PaidToolAnswer {
  const blocks = (Array.isArray(j.content) ? j.content : []) as Array<Record<string, unknown>>;
  const text = blocks.filter((b) => b.type === "text").map((b) => String(b.text ?? "")).join("");
  const calls: ToolCall[] = blocks.filter((b) => b.type === "tool_use").map((b) => ({ id: String(b.id), type: "function", function: { name: String(b.name), arguments: JSON.stringify(b.input ?? {}) } }));
  const u = (j.usage ?? {}) as Record<string, number>;
  const stop = String(j.stop_reason ?? "");
  return {
    provider: "anthropic",
    model: typeof j.model === "string" ? j.model : model,
    content: text || null,
    calls,
    finish_reason: calls.length ? "tool_calls" : stop === "max_tokens" ? "length" : "stop",
    prompt_tokens: (Number(u.input_tokens) || 0) + (Number(u.cache_read_input_tokens) || 0) + (Number(u.cache_creation_input_tokens) || 0),
    completion_tokens: Number(u.output_tokens) || 0,
  };
}

export function anthropicToolProvider(apiKey: string, model = DEFAULT_ANTHROPIC_TOOL_MODEL, f: typeof fetch = fetch): PaidToolProvider {
  return {
    name: "anthropic",
    model,
    async call(raw, maxTokens, signal) {
      const r = await f("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01", "content-type": "application/json" },
        body: JSON.stringify(anthropicToolBody(raw, model, maxTokens)),
        signal,
      });
      const j = (await r.json().catch(() => ({}))) as Record<string, unknown>;
      if (!r.ok) throw new Error(`anthropic ${r.status}: ${String((j.error as { message?: string } | undefined)?.message ?? "").slice(0, 300)}`);
      const a = fromAnthropic(j, model);
      if (!a.content && !a.calls.length) throw new Error("anthropic: empty answer");
      return a;
    },
  };
}

/** The paid tool providers the environment has keys for (none when AI_PAID_FALLBACK is off). */
export function toolProvidersFromEnv(env: Record<string, string | undefined>, f: typeof fetch = fetch): PaidToolProvider[] {
  if (/^(0|off|false|no|none|disabled?)$/i.test(env.AI_PAID_FALLBACK ?? "")) return [];
  const out: PaidToolProvider[] = [];
  if (env.OPENAI_API_KEY) out.push(openAiToolProvider(env.OPENAI_API_KEY, env.AI_OPENAI_MODEL || DEFAULT_OPENAI_TOOL_MODEL, f));
  if (env.ANTHROPIC_API_KEY) out.push(anthropicToolProvider(env.ANTHROPIC_API_KEY, env.AI_ANTHROPIC_MODEL || DEFAULT_ANTHROPIC_TOOL_MODEL, f));
  return out;
}

// ── the route ───────────────────────────────────────────────────────────────

const enc = new TextEncoder();
const errJson = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) =>
  new Response(JSON.stringify({ error: { message, type: "c0mpute_error", code, status, ...extra } }), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...(status === 503 ? { "retry-after": "30" } : {}) },
  });

function respond(reply: ParsedReply, model: string, usage: Usage, billed: Record<string, unknown>, provider: string, stream: boolean, includeUsage: boolean): Response {
  const id = `chatcmpl-grid-${randomBytes(8).toString("hex")}`;
  const headers = { "cache-control": "no-store", "x-accel-buffering": "no", "x-c0mpute-provider": provider };
  if (!stream) return new Response(JSON.stringify({ ...toolCompletionJson(reply, model, usage, id), x_c0mpute_billed: billed }), { headers: { ...headers, "content-type": "application/json" } });
  const chunks = toolStreamChunks(reply, model, includeUsage ? usage : null, id) as Array<Record<string, unknown>>;
  // The finish chunk carries who billed what (gridMeter's sseMeter reads it).
  const finish = includeUsage ? chunks.length - 2 : chunks.length - 1;
  chunks[finish] = { ...chunks[finish], usage, x_c0mpute_billed: billed };
  const body = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(enc.encode(body), { headers: { ...headers, "content-type": "text/event-stream; charset=utf-8" } });
}

/**
 * Answer a tool-call request c0mpute first, then a paid provider. Returns
 * the HTTP response (JSON or OpenAI SSE with tool_calls deltas).
 */
export async function toolChatWithPaidFallback(
  d: ToolFallbackDeps,
  user: { id: string; coinpay_sub: string | null },
  raw: Record<string, unknown>,
  req: ChatRequest,
  signal?: AbortSignal,
): Promise<Response> {
  const maxTokens = Math.min(8192, Math.max(1, Number(raw.max_tokens ?? raw.max_completion_tokens) || 4096));
  const stream = !!req.stream;
  const includeUsage = req.include_usage === true;

  let canFallback = false;
  if (d.providers.length && user.coinpay_sub) {
    const bal = await d.text.balance(user.coinpay_sub).catch(() => null);
    canFallback = bal != null && bal >= MARKUP * worstToolCallUsd(d.providers, raw, maxTokens, d.table);
  }

  // 1) c0mpute, with the short wait when a fallback can take over.
  let c0Error = "";
  {
    const budget = canFallback ? d.budgetMs : 230_000;
    const sig = signal ? AbortSignal.any([signal, AbortSignal.timeout(budget)]) : AbortSignal.timeout(budget);
    try {
      const r = await d.c0mpute(sig, budget);
      const usage = estimateUsage(r.prompt, r.raw);
      return respond(r.reply, r.model, usage, { by: "network", provider: "c0mpute", cost_usd: 0, charged_usd: 0, line: null, fallback_reason: null }, "c0mpute", stream, includeUsage);
    } catch (e) {
      if (signal?.aborted) return errJson(499, "client_closed", "the request was cancelled");
      const status = e instanceof ToolChatError ? e.status : 0;
      // A 4xx from the network (402 balance, 400 bad request) is final: never paid over.
      if (status >= 400 && status < 500 && status !== 408) return errJson(status, status === 402 ? "insufficient_balance" : "invalid_request", e instanceof Error ? e.message : String(e), status === 402 ? { top_up_url: d.text.topUpUrl } : {});
      c0Error = e instanceof Error ? (e.name === "TimeoutError" || /abort|timed out/i.test(e.message) ? `c0mpute did not answer within ${Math.round(budget / 1000)} s` : e.message) : String(e);
      if (!canFallback) return errJson(status >= 500 ? status : 503, "unavailable", `no tool-capable model answered: ${c0Error}`.slice(0, 500));
    }
  }

  // 2) the paid providers, taking turns call by call.
  const start = turn++ % d.providers.length;
  const order = d.providers.map((_, i) => d.providers[(start + i) % d.providers.length]!);
  let last = c0Error;
  for (const p of order) {
    let a: PaidToolAnswer;
    try {
      const sig = signal ? AbortSignal.any([signal, AbortSignal.timeout(d.paidTimeoutMs ?? 120_000)]) : AbortSignal.timeout(d.paidTimeoutMs ?? 120_000);
      a = await p.call(raw, maxTokens, sig);
    } catch (e) {
      if (signal?.aborted) return errJson(499, "client_closed", "the request was cancelled");
      last = e instanceof Error ? e.message : String(e);
      console.warn(`grid tool fallback: ${p.name} failed: ${last}`);
      continue;
    }
    const cost = paidCostUsd(a.model, a.prompt_tokens, a.completion_tokens, d.table);
    const charge = Math.max(MIN_CHARGE_USD, round6(MARKUP * cost));
    const idem = `ai:${user.id}:gridtool-${Date.now().toString(36)}-${randomBytes(6).toString("hex")}`.slice(0, 200);
    const c = await d.text.charge(user.coinpay_sub!, {
      idem_key: idem,
      kind: FALLBACK_KIND,
      cost_usd: charge,
      meta: { provider: a.provider, model: a.model, prompt_tokens: a.prompt_tokens, completion_tokens: a.completion_tokens, cost_usd: cost, app: "grid.tools", c0mpute_user: user.id },
    });
    if ("error" in c) return errJson(503, "charge_failed", `the fallback answer could not be charged (${c.error}); retry`);
    if (!c.charged) return errJson(402, c.reason || "insufficient_balance", "your c0mpute balance cannot pay for this fallback answer; top it up", { top_up_url: d.text.topUpUrl });
    const { known } = paidPrice(a.model, a.prompt_tokens, d.table);
    const billed = { by: "fallback", provider: a.provider, cost_usd: cost, charged_usd: charge, line: fallbackLine(a.provider, a.model, a.prompt_tokens, a.completion_tokens, cost, known), fallback_reason: c0Error };
    const usage = { prompt_tokens: a.prompt_tokens, completion_tokens: a.completion_tokens, total_tokens: a.prompt_tokens + a.completion_tokens };
    return respond({ content: a.content, calls: a.calls, attempted: a.calls.length > 0 }, a.model, usage, billed, a.provider, stream, includeUsage);
  }
  return errJson(503, "unavailable", `no model answered: c0mpute: ${c0Error}; paid fallback: ${last}`.slice(0, 500));
}
