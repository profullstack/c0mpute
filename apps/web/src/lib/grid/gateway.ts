// Grid gateway in the chat path (DIP 0054): find the API key's policy, refuse
// a call it does not allow (403 model, 429 cap), meter the answer per model,
// and, for a key with fallback "paid", answer plain chats c0mpute first and
// OpenAI or Claude after (lib/ai/text.ts -> lib/ai/fallback.ts).
//
// The deps are injected (tests pass fakes); server.ts wires the real ones.

import { createHash, randomBytes } from "node:crypto";
import type { AiTextDeps, TextBody } from "../ai/text";
import { aiText } from "../ai/text";
import type { AiMessage } from "../ai/fallback";
import type { GridStore } from "./store";
import { DEFAULT_NETWORK_PRICE, gate, networkCostUsd, promptChars, requestedModel, sseMeter, usageFromJson, type KeyPolicy, type Metered, type Org } from "./policy";

export type GridCtx = { keyId: string; policy: KeyPolicy; org: Org | null };
export type Price = { input_per_m_usd: number; output_per_m_usd: number };

export type GridDeps = {
  store: GridStore;
  /** The model's posted network price, or null (DEFAULT_NETWORK_PRICE is used). */
  price: (model: string) => Promise<Price | null>;
  now?: () => number;
};

export const keyIdOf = (token: string) => createHash("sha256").update(token).digest("hex").slice(0, 16);

function envelope(status: number, code: string, message: string, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error: { message, type: "c0mpute_error", code, status } }), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });
}

/**
 * The gate for one chat call. Returns null (no policy on this key: nothing to
 * enforce or meter), a context to meter with, or a refusal Response.
 */
export async function gridGate(d: GridDeps, input: { token: string | null; tokenKind: string; raw: unknown }): Promise<GridCtx | Response | null> {
  if (!input.token || (input.tokenKind !== "key" && input.tokenKind !== "oauth")) return null;
  const keyId = keyIdOf(input.token);
  let policy: KeyPolicy | null;
  try {
    policy = await d.store.policy(keyId);
  } catch (e) {
    // A policy we cannot read must not become "no limits": fail closed.
    console.error("grid: policy lookup failed", e);
    return envelope(503, "policy_unavailable", "this API key's spend policy could not be read; try again in a minute", { "retry-after": "30" });
  }
  if (!policy) return null;
  const org = policy.org_id ? await d.store.org(policy.org_id) : null;
  const model = requestedModel(input.raw);
  const [keySpentUsd, orgSpentUsd] = await Promise.all([d.store.spent(`key:${keyId}`), org ? d.store.spent(`org:${org.id}`) : Promise.resolve(0)]);
  const refusal = gate({ policy, org, model, keySpentUsd, orgSpentUsd, now: d.now?.() });
  if (refusal) return envelope(refusal.status, refusal.code, refusal.message, refusal.headers);
  return { keyId, policy, org };
}

/**
 * The whole Grid path for one call that is answered outside the normal chat
 * handler (a fine-tuned `ft:` model, DIP 0056): the key's allowed models
 * (403) and caps (429) first, then `answer`, metered by what it cost. A key
 * with no policy (or a session) goes straight to `answer`.
 */
export async function gatedChat(d: GridDeps, input: { token: string | null; tokenKind: string; raw: unknown }, answer: () => Promise<Response>): Promise<Response> {
  const grid = await gridGate(d, input);
  if (grid instanceof Response) return grid;
  const res = await answer();
  return grid ? gridMeter(d, grid, input.raw, res) : res;
}

async function record(d: GridDeps, ctx: GridCtx, m: Metered) {
  try {
    const cost = m.charged_usd != null ? m.charged_usd : networkCostUsd((await d.price(m.model).catch(() => null)) ?? DEFAULT_NETWORK_PRICE, m.prompt_tokens, m.completion_tokens);
    await d.store.record(ctx.keyId, ctx.org?.id ?? null, { model: m.model, provider: m.provider, prompt_tokens: m.prompt_tokens, completion_tokens: m.completion_tokens, cost_usd: cost });
  } catch (e) {
    console.error("grid: usage record failed", e);
  }
}

/**
 * Meter an answer on its way out: JSON is read from a clone; a stream is read
 * as it passes (nothing is held back from the client). Errors are not billed.
 */
export function gridMeter(d: GridDeps, ctx: GridCtx, raw: unknown, res: Response): Response {
  const model = requestedModel(raw);
  const headers = new Headers(res.headers);
  if (ctx.policy.monthly_cap_usd != null) headers.set("x-c0mpute-key-cap-usd", String(ctx.policy.monthly_cap_usd));
  if (!res.ok || !res.body) return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  const type = res.headers.get("content-type") ?? "";
  if (type.includes("event-stream")) {
    const meter = sseMeter(model);
    const chars = promptChars(raw);
    const body = res.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, ctl) {
          meter.push(chunk);
          ctl.enqueue(chunk);
        },
        flush() {
          void record(d, ctx, meter.result(chars));
        },
      }),
    );
    return new Response(body, { status: res.status, headers });
  }
  if (type.includes("json")) {
    // tee, not clone(): re-wrapping the original body after clone() came out empty on some runtimes.
    const [out, copy] = res.body.tee();
    void new Response(copy)
      .json()
      .then((j) => {
        const m = usageFromJson(j, model);
        if (m) return record(d, ctx, m.prompt_tokens ? m : { ...m, prompt_tokens: Math.ceil(promptChars(raw) / 4) });
      })
      .catch(() => {});
    return new Response(out, { status: res.status, headers });
  }
  return new Response(res.body, { status: res.status, headers });
}

/** A chat's messages as plain text turns, or null when it has anything else (tool calls, images). */
export function plainMessages(messages: unknown): AiMessage[] | null {
  if (!Array.isArray(messages)) return null;
  const out: AiMessage[] = [];
  for (const m of messages as Array<Record<string, unknown>>) {
    if (!m || !["system", "user", "assistant"].includes(String(m.role)) || m.tool_calls) return null;
    let content: string;
    if (typeof m.content === "string") content = m.content;
    else if (Array.isArray(m.content) && (m.content as Array<Record<string, unknown>>).every((p) => p?.type === "text" && typeof p.text === "string"))
      content = (m.content as Array<{ text: string }>).map((p) => p.text).join("\n");
    else return null;
    out.push({ role: m.role as AiMessage["role"], content });
  }
  return out.length ? out : null;
}

/** Should this call take a paid-fallback route (plain chats: paidFallbackChat; tool calls: tool-fallback.ts)? Only on a key (or request) that asked for it. */
export function wantsPaidFallback(ctx: GridCtx | null, raw: Record<string, unknown> | null): boolean {
  const ask = raw?.c0mpute_fallback;
  if (ask === "off" || ask === false) return false;
  return ask === "paid" || ctx?.policy.fallback === "paid";
}

/**
 * Answer a plain chat c0mpute first, then OpenAI or Claude, billed to the
 * person (the network bills its own tokens; a paid answer costs MARKUP (1.25x)
 * its list price, charged before it is handed over). Returns null when the chat is
 * not plain text (the caller goes on down the normal path).
 */
export async function paidFallbackChat(
  deps: AiTextDeps,
  user: { id: string; coinpay_sub: string | null },
  raw: Record<string, unknown>,
  opts: { stream: boolean },
): Promise<Response | null> {
  const messages = plainMessages(raw.messages);
  if (!messages) return null;
  const maxTokens = Math.min(4000, Math.max(1, Number(raw.max_tokens ?? raw.max_completion_tokens) || 1024));
  const model = typeof raw.model === "string" && raw.model.trim() && !raw.model.startsWith("auto") ? raw.model.trim().slice(0, 120) : null;
  const body: TextBody = {
    messages,
    max_tokens: maxTokens,
    temperature: typeof raw.temperature === "number" ? raw.temperature : undefined,
    model,
    idem_key: `grid-${Date.now().toString(36)}-${randomBytes(6).toString("hex")}`,
    app: "grid",
  };
  const r = await aiText(deps, user, body);
  if (r.status !== 200 || !("text" in r.body)) {
    const e = (r.body as { error: { code: string; message: string; top_up_url?: string } }).error;
    return new Response(JSON.stringify({ error: { message: e.message, type: "c0mpute_error", code: e.code, status: r.status, ...(e.top_up_url ? { top_up_url: e.top_up_url } : {}) } }), {
      status: r.status,
      headers: { "content-type": "application/json", "cache-control": "no-store" },
    });
  }
  const a = r.body;
  const id = `chatcmpl-grid-${randomBytes(8).toString("hex")}`;
  const created = Math.floor(Date.now() / 1000);
  const usage = { prompt_tokens: a.usage.prompt_tokens, completion_tokens: a.usage.completion_tokens, total_tokens: a.usage.prompt_tokens + a.usage.completion_tokens };
  const billed = { by: a.billed.by, provider: a.provider, cost_usd: a.billed.cost_usd, charged_usd: a.billed.charged_usd, line: a.billed.line, fallback_reason: a.fallback_reason };
  const headers = { "x-c0mpute-provider": a.provider, "cache-control": "no-store" };
  if (!opts.stream) {
    return new Response(
      JSON.stringify({ id, object: "chat.completion", created, model: a.model, choices: [{ index: 0, message: { role: "assistant", content: a.text }, finish_reason: "stop" }], usage, x_c0mpute_billed: billed }),
      { headers: { "content-type": "application/json", ...headers } },
    );
  }
  const chunk = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;
  const sse =
    chunk({ id, object: "chat.completion.chunk", created, model: a.model, choices: [{ index: 0, delta: { role: "assistant", content: a.text }, finish_reason: null }] }) +
    chunk({ id, object: "chat.completion.chunk", created, model: a.model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage, x_c0mpute_billed: billed }) +
    "data: [DONE]\n\n";
  return new Response(sse, { headers: { "content-type": "text/event-stream; charset=utf-8", "x-accel-buffering": "no", ...headers } });
}
