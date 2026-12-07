// Server wiring for rent-a-marketer (DIP 0039): SQLite Cloud, the Infernet
// house charge (kind rent.marketer), inference on the c0mpute network billed
// to the renter, the network's posted prices, sealed sign-ins and the ticker
// (startMarketers, from instrumentation.ts). No "server-only" import, so
// instrumentation.ts can load it.

import { billingSubject } from "../chat/billed-subject";
import { streamChatText, UpstreamError } from "../chat/completions";
import { pluginKey, seal, unseal } from "../chat/plugin-store";
import { checkPluginUrl } from "../chat/plugin-net";
import { balanceFor, cloudSql, env, infernet, infernetFor, json, siteUrl } from "../chat/server";
import { readPublicPage } from "../chat/web-grounding";
import { createMarketerService, DEFAULT_HOST_USD_PER_HOUR, MarketerError, OutOfBalance, type Charger, type LlmMessage, type LlmResult, type MarketerService, type Price } from "./service";
import { createMarketerStore } from "./store";
import { aiFallback, scaledWaits, type AiFallback } from "../ai/fallback";
import { autoModels } from "../ai/served";
import { HOUSE_GPU_MODEL } from "../router/registry";

const charge: Charger = async (subject, body) => {
  try {
    const r = await infernet(
      "/api/v1/billing/usage-charge",
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, provider: "house" }), signal: AbortSignal.timeout(15_000) },
      { subject },
    );
    const data = ((await r.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
    if (r.status >= 400) return { error: String(data.error ?? `billing answered ${r.status}`) };
    const dd = (data.data && typeof data.data === "object" ? data.data : data) as Record<string, unknown>;
    const bal = Number(dd.balance_usd);
    const balance_usd = Number.isFinite(bal) ? bal : null;
    return dd.charged === true ? { charged: true, balance_usd } : { charged: false, reason: String(dd.reason ?? "insufficient_balance"), balance_usd };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
};

/**
 * The models a rented agent writes with when nothing says otherwise, best
 * first: the house model the GPU nodes serve, then the small models most CPU
 * nodes hold, then the big one. This is only the fallback order: at call time
 * the list is re-ordered by what the network is serving right now
 * (lib/ai/served.ts), because a hardcoded list goes stale. The old default
 * (qwen3.8:27b, qwen3:4b, nemotron-3-nano:4b) named no model a GPU served, so
 * calls sat "waiting for a free inference slot" (2026-12-04, issue #719).
 */
export const DEFAULT_MODELS = [HOUSE_GPU_MODEL, "qwen3:4b", "nemotron-3-nano:4b", "qwen3.8:27b"];

/** `fromEnv` (a comma list an operator set) as written, else `defaults`: the static order, for price estimates. */
export function staticModels(fromEnv: string, defaults: string[] = DEFAULT_MODELS): string[] {
  const m = fromEnv
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return m.length ? m : defaults;
}

/** Models a marketer writes with, best first (C0MPUTE_MARKETER_MODELS, comma separated; else the default list ordered by what is served now). */
const models = () => autoModels(env("C0MPUTE_MARKETER_MODELS"), DEFAULT_MODELS);

const prices = new Map<string, { at: number; p: Price | null }>();
/** The network's posted price for a model (cached 5 minutes); rent-a-builder uses it too. */
export async function price(model: string): Promise<Price | null> {
  const hit = prices.get(model);
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit.p;
  let p: Price | null = null;
  try {
    const r = await infernet(`/api/v1/pricing?model=${encodeURIComponent(model)}`, { signal: AbortSignal.timeout(10_000) });
    const body = (await r.json()) as { models?: { input_per_m_usd?: unknown; output_per_m_usd?: unknown }[] };
    const row = body.models?.[0];
    const i = Number(row?.input_per_m_usd);
    const o = Number(row?.output_per_m_usd);
    if (Number.isFinite(i) && Number.isFinite(o) && i >= 0 && o >= 0) p = { input_per_m_usd: i, output_per_m_usd: o };
  } catch {}
  if (prices.size > 200) prices.clear();
  prices.set(model, { at: Date.now(), p });
  return p;
}

/**
 * The network's wait for one call of a background agent (marketer, dbadmin):
 * sized to the prompt and the answer asked for, because a node hands the
 * answer back whole and the shared 20 s wait only fits a few hundred tokens.
 */
export const agentWaits = (messages: LlmMessage[], maxTokens: number) => scaledWaits(messages.reduce((n, m) => n + m.content.length, 0), maxTokens);

/** A token estimate when the node does not report usage. */
const tokensOf = (s: string) => Math.ceil(s.length / 4);

/**
 * One chat completion: the c0mpute network first, billed to the renter's
 * balance by the network like any chat of theirs (`models()` in order), then
 * OpenAI or Anthropic (lib/ai/fallback.ts) when c0mpute fails or does not start
 * writing in time. A paid answer carries its provider, its list-price cost and
 * a cost line; the services put that cost into the 2x fee. A 402 from the
 * network means the balance cannot pay: OutOfBalance (stop, never fall back).
 */
export type Waits = { firstTokenMs?: number; budgetMs?: number };
export function renterLlm(
  models: () => string[] | Promise<string[]>,
  temperature: number,
  feature = "rent",
  ai: AiFallback = aiFallback(),
  /** This caller's own c0mpute waits: fixed, or worked out per call from the prompt and the answer asked for. */
  waits: Waits | ((messages: LlmMessage[], maxTokens: number) => Waits) = {},
) {
  return async (subject: string, messages: LlmMessage[], maxTokens: number): Promise<LlmResult> => {
    const upstream = infernetFor(billingSubject({ coinpay_sub: subject }));
    const onC0mpute = async (limits: { firstTokenMs: number; deadline: number }) => {
      let last: unknown = null;
      for (const model of await models()) {
        if (Date.now() >= limits.deadline) break;
        try {
          const r = await streamChatText(upstream, { model, messages, max_tokens: maxTokens, temperature }, { firstByteMs: Math.min(limits.firstTokenMs, Math.max(1000, limits.deadline - Date.now())), idleMs: 90_000 });
          if (!r.text.trim()) throw new Error("empty answer");
          const input = messages.reduce((n, m) => n + m.content.length, 0);
          return {
            text: r.text,
            model: r.model || model,
            prompt_tokens: Number(r.usage?.prompt_tokens) || Math.ceil(input / 4),
            completion_tokens: Number(r.usage?.completion_tokens) || tokensOf(r.text),
            finish_reason: r.finishReason,
          };
        } catch (e) {
          if (e instanceof UpstreamError && e.status === 402) throw new OutOfBalance("your balance cannot pay for inference; top up and resume");
          last = e;
        }
      }
      throw last instanceof Error ? last : new Error("no c0mpute model answered in time");
    };
    const r = await ai.run(onC0mpute, { messages, maxTokens, temperature, feature, isFinal: (e) => e instanceof OutOfBalance, ...(typeof waits === "function" ? waits(messages, maxTokens) : waits) });
    return { text: r.text, model: r.model, prompt_tokens: r.prompt_tokens, completion_tokens: r.completion_tokens, provider: r.provider, cost_usd: r.cost_usd, cost_line: r.cost_line, finish_reason: r.finish_reason };
  };
}

let _svc: MarketerService | null = null;
export const marketerService = () =>
  (_svc ??= (() => {
    const key = pluginKey(env("C0MPUTE_PLUGIN_KEY"));
    return createMarketerService({
      store: createMarketerStore(cloudSql),
      charge,
      balance: async (sub) => {
        const b = (await balanceFor(sub)) as { total_spendable_usd?: unknown; balance_usd?: unknown } | null;
        const n = Number(b?.total_spendable_usd ?? b?.balance_usd);
        return b && Number.isFinite(n) ? n : null;
      },
      isAdmin: async (sub) => {
        if (env("C0MPUTE_ADMIN_SUBS").split(",").map((x) => x.trim()).includes(sub)) return true;
        const b = (await balanceFor(sub)) as { admin?: unknown } | null;
        return b?.admin === true;
      },
      llm: renterLlm(models, 0.7, "rent.marketer", aiFallback(), agentWaits),
      price,
      fallbackPrice: aiFallback().worstPrice(),
      models: staticModels(env("C0MPUTE_MARKETER_MODELS")),
      readPage: (u) => readPublicPage(u),
      checkUrl: (u) => {
        try {
          return checkPluginUrl(u).href;
        } catch {
          return null;
        }
      },
      fetch,
      sealer: key ? { seal: (p, aad) => seal(key, p, `marketer:${aad}`), open: (s, aad) => unseal(key, s, `marketer:${aad}`) } : null,
      hostUsdPerHour: Number(env("C0MPUTE_MARKETER_HOST_USD_PER_HOUR")) || DEFAULT_HOST_USD_PER_HOUR,
      topUpUrl: `${siteUrl()}/checkout`,
    });
  })());

/** A MarketerError (or anything) as the API's error envelope. */
export function marketerErrorResponse(e: unknown) {
  if (e instanceof MarketerError) return json({ error: { message: e.message, code: e.code, status: e.status, ...e.extra } }, e.status);
  console.error("marketer:", e);
  return json({ error: { message: e instanceof Error ? e.message : String(e), code: "internal", status: 500 } }, 500);
}

let started = false;
/** Every minute: run the marketers that are due (claimed per row, so several servers never run one twice). */
export function startMarketers(everyMs = 60_000) {
  if (started || env("C0MPUTE_MARKETERS") === "0" || !(env("DATABASE_PATH") || env("SQLITE_CLOUD_URL"))) return;
  started = true;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await marketerService().tick();
    } catch (e) {
      console.error("marketers: tick failed", e);
    } finally {
      running = false;
    }
  };
  const first = setTimeout(tick, 30_000);
  (first as { unref?: () => void }).unref?.();
  const t = setInterval(tick, everyMs);
  (t as { unref?: () => void }).unref?.();
}
