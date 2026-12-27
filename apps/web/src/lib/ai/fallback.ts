// c0mpute first, OpenAI or Anthropic when c0mpute fails or is too slow
// (house rule 2026-11-30), through @profullstack/ai-providers: its router owns
// the order (c0mpute, then the paid providers alternating call by call) and
// parks a provider that keeps failing so the next call does not wait on it.
//
// The c0mpute leg stays the caller's own code (billed to the person by the
// network, under their CoinPay subject); only the paid legs are the package's.
// A paid answer costs us real money, so every answer says who wrote it and
// what it cost at the provider's list price, from the provider's own usage
// numbers. Callers bill that cost (rent-a-marketer and rent-a-builder put it
// in their 2x formula; /api/v1/ai/text charges 2x of it per call).
//
// Timeouts. With a paid fallback configured, c0mpute gets FIRST_TOKEN_MS
// (default 20 s, C0MPUTE_AI_FIRST_TOKEN_MS) to start writing per model, and
// C0MPUTE_BUDGET_MS (default 40 s, C0MPUTE_AI_BUDGET_MS) across its models,
// before the paid provider takes over: long enough for a warm node to start,
// short enough that a waiting person is not left watching a spinner. With no
// paid key there is nothing to fall back to, so c0mpute keeps its long waits.
//
// Pure apart from the providers it is given (tests pass fakes).

import { AiRouter, AnthropicProvider, OpenAIProvider, ProviderError, type TextProvider } from "@profullstack/ai-providers";

export type AiMessage = { role: "system" | "user" | "assistant"; content: string };
export type PerMillion = { input_per_m_usd: number; output_per_m_usd: number };

/** What the c0mpute leg returns (the network bills these tokens itself). */
export type C0mputeAnswer = { text: string; model: string; prompt_tokens: number; completion_tokens: number; finish_reason?: string };

export type AiAnswer = C0mputeAnswer & {
  /** "c0mpute", "openai" or "anthropic". */
  provider: string;
  /** What this answer cost us at the provider's list price; 0 for c0mpute (the network bills the person). */
  cost_usd: number;
  /** One line for a cost breakdown, e.g. "fallback: anthropic claude-haiku-5-5, 1234 tokens, $0.000321". Null for c0mpute. */
  cost_line: string | null;
  /** Why c0mpute did not answer, when it did not. */
  fallback_reason: string | null;
};

export const FIRST_TOKEN_MS = 20_000;
export const C0MPUTE_BUDGET_MS = 40_000;
/** Without a paid fallback c0mpute keeps the long waits it had (a CPU node reads a long prompt for minutes). */
export const NO_FALLBACK_FIRST_TOKEN_MS = 240_000;
/** Extra output room on a paid model: gpt-5-mini and Haiku think before they write, and thinking counts as output. */
export const PAID_OUTPUT_ALLOWANCE = 2048;

/**
 * The most one answer on the network can hold, in tokens, whatever the caller
 * asks for. Two places set it and both must change together:
 *   - node/crates/c0mpute-core/src/inference.rs `MAX_TOKENS` (a worker refuses
 *     a spec that asks for more), and
 *   - Infernet's jobs bridge, apps/web/lib/chat/c0mpute-inference.js
 *     `MAX_TOKENS` in profullstack/infernet-protocol (it lowers a bigger ask
 *     to this without saying so).
 * This site's own edge allows 8192 (lib/chat/completions.ts), so an ask for
 * 6000 comes back cut at 4096 with finish_reason "length": about 10.5 KB of
 * HTML at 2.6 characters a token (issue #719). The cap is tied to the
 * worker's 300 s generation timeout (4096 tokens at 30 a second is 137 s;
 * 8192 would be 273 s, past the 270 s a worker may bid for), so callers that
 * need more continue the answer instead.
 */
export const NETWORK_MAX_TOKENS = 4096;

/**
 * How long to give the network for one whole answer when nothing streams (a
 * node hands a file back in one piece): time to win the job and load, to
 * read the prompt, and to write the answer, at speeds a GPU node meets
 * (the house 9B wrote about 30 tokens a second on a rented RTX 3060,
 * 2026-12-04). Between 45 s and 240 s: under the worker's own 300 s timeout,
 * so a paid fallback still takes over while the caller is waiting.
 */
export function scaledWaits(promptChars: number, maxTokens: number): { firstTokenMs: number; budgetMs: number } {
  const START_MS = 30_000;
  const READ_TOKENS_PER_S = 500;
  const WRITE_TOKENS_PER_S = 25;
  const promptTokens = Math.max(0, promptChars) / 3;
  const out = Math.min(Math.max(1, maxTokens), NETWORK_MAX_TOKENS);
  const ms = START_MS + (promptTokens / READ_TOKENS_PER_S) * 1000 + (out / WRITE_TOKENS_PER_S) * 1000;
  const firstTokenMs = Math.round(Math.min(240_000, Math.max(45_000, ms)));
  return { firstTokenMs, budgetMs: firstTokenMs + 30_000 };
}

/**
 * List prices, USD per million tokens (OpenAI and Anthropic price pages,
 * checked 2026-11-30). Matched by prefix, so dated ids (gpt-5-mini-2025-08-07)
 * hit their family. AI_FALLBACK_PRICES (JSON, same shape) adds or overrides.
 */
export const PAID_PRICES: Record<string, PerMillion> = {
  "gpt-5-nano": { input_per_m_usd: 0.05, output_per_m_usd: 0.4 },
  "gpt-5-mini": { input_per_m_usd: 0.25, output_per_m_usd: 2 },
  "gpt-5": { input_per_m_usd: 1.25, output_per_m_usd: 10 },
  "gpt-5.5": { input_per_m_usd: 1.25, output_per_m_usd: 10 },
  "gpt-5.4-mini": { input_per_m_usd: 0.25, output_per_m_usd: 2 },
  "gpt-5.4-nano": { input_per_m_usd: 0.05, output_per_m_usd: 0.4 },
  "gpt-4.1-mini": { input_per_m_usd: 0.4, output_per_m_usd: 1.6 },
  "gpt-4o-mini": { input_per_m_usd: 0.15, output_per_m_usd: 0.6 },
  "claude-haiku-5-5": { input_per_m_usd: 0.1, output_per_m_usd: 0.5 },
  "claude-haiku-4-5": { input_per_m_usd: 1, output_per_m_usd: 5 },
  "claude-sonnet-5-5": { input_per_m_usd: 2, output_per_m_usd: 10 },
  "claude-sonnet-5": { input_per_m_usd: 2, output_per_m_usd: 10 },
  "claude-sonnet-4-6": { input_per_m_usd: 3, output_per_m_usd: 15 },
  "claude-opus-5-5": { input_per_m_usd: 4, output_per_m_usd: 20 },
  "claude-opus-5": { input_per_m_usd: 5, output_per_m_usd: 25 },
};
/** A model with no listed price is billed at this, so an unknown model is never billed under its cost. */
export const UNKNOWN_PRICE: PerMillion = { input_per_m_usd: 15, output_per_m_usd: 75 };
/** Claude Haiku 5.5 costs five times as much past 100K prompt tokens: $0.50 / $2.50. */
const LONG_PROMPT: Record<string, { over: number; price: PerMillion }> = {
  "claude-haiku-5-5": { over: 100_000, price: { input_per_m_usd: 0.5, output_per_m_usd: 2.5 } },
};

const round6 = (n: number) => Math.round(n * 1e6) / 1e6;
const usd = (n: number) => `$${n < 0.01 && n > 0 ? n.toFixed(6) : n.toFixed(4)}`;

function priceTable(env: Record<string, string | undefined>): Record<string, PerMillion> {
  const raw = env.AI_FALLBACK_PRICES;
  if (!raw) return PAID_PRICES;
  try {
    const extra = JSON.parse(raw) as Record<string, PerMillion>;
    const ok = Object.fromEntries(
      Object.entries(extra).filter(([, p]) => p && Number.isFinite(p.input_per_m_usd) && Number.isFinite(p.output_per_m_usd) && p.input_per_m_usd >= 0 && p.output_per_m_usd >= 0),
    );
    return { ...PAID_PRICES, ...ok };
  } catch {
    return PAID_PRICES;
  }
}

/** The list price of a paid model (longest matching prefix), and whether it was known. */
export function paidPrice(model: string, promptTokens = 0, table: Record<string, PerMillion> = PAID_PRICES): { price: PerMillion; known: boolean } {
  const id = model.toLowerCase();
  const key = Object.keys(table)
    .filter((k) => id === k || id.startsWith(`${k}-`) || id.startsWith(`${k}@`))
    .sort((a, b) => b.length - a.length)[0];
  if (!key) return { price: UNKNOWN_PRICE, known: false };
  const long = LONG_PROMPT[key];
  return { price: long && promptTokens > long.over ? long.price : table[key], known: true };
}

/** Tokens x list price, in USD. */
export function paidCostUsd(model: string, promptTokens: number, completionTokens: number, table: Record<string, PerMillion> = PAID_PRICES): number {
  const { price } = paidPrice(model, promptTokens, table);
  return round6((Math.max(0, promptTokens) * price.input_per_m_usd + Math.max(0, completionTokens) * price.output_per_m_usd) / 1e6);
}

/** The cost-breakdown line for one paid answer. */
export function fallbackLine(provider: string, model: string, promptTokens: number, completionTokens: number, costUsd: number, known = true): string {
  return `fallback: ${provider} ${model}, ${promptTokens + completionTokens} tokens (${promptTokens} in, ${completionTokens} out) at list price${known ? "" : " (price not listed, billed at the top rate)"}, ${usd(costUsd)}`;
}

/** The paid providers the environment has keys for (none when AI_PAID_FALLBACK is off). */
export function paidProvidersFromEnv(env: Record<string, string | undefined>): TextProvider[] {
  if (/^(0|off|false|no|none|disabled?)$/i.test(env.AI_PAID_FALLBACK ?? "")) return [];
  const out: TextProvider[] = [];
  const timeoutMs = Number(env.AI_PAID_TIMEOUT_MS) || 120_000;
  if (env.OPENAI_API_KEY) out.push(new OpenAIProvider({ apiKey: env.OPENAI_API_KEY, model: env.AI_OPENAI_MODEL || undefined, timeoutMs }));
  if (env.ANTHROPIC_API_KEY) out.push(new AnthropicProvider({ apiKey: env.ANTHROPIC_API_KEY, model: env.AI_ANTHROPIC_MODEL || undefined, timeoutMs }));
  return out;
}

export type AiFallbackOptions = {
  env?: Record<string, string | undefined>;
  /** The paid providers, in rotation order (default: from env). */
  paid?: TextProvider[];
  onAttempt?: (e: { provider: string; feature?: string; ok: boolean; ms: number; kind?: string; error?: string }) => void;
  now?: () => number;
};

export type AiRunRequest = {
  messages: AiMessage[];
  maxTokens: number;
  temperature?: number;
  /** For logs. */
  feature?: string;
  /** A c0mpute failure that must not fall back (the person cannot pay): rethrown as is. */
  isFinal?: (e: unknown) => boolean;
  /** c0mpute only, with its long waits (nobody would pay for a fallback). */
  noFallback?: boolean;
  /**
   * This caller's own c0mpute waits, in place of the shared ones: a background
   * job (rent-a-builder) that asks for a whole file gets nothing until the
   * file is done, so 20 s to a first token can never be met.
   */
  firstTokenMs?: number;
  budgetMs?: number;
};

export function createAiFallback(opts: AiFallbackOptions = {}) {
  const env = opts.env ?? (process.env as Record<string, string | undefined>);
  const paid = opts.paid ?? paidProvidersFromEnv(env);
  const table = priceTable(env);
  const firstTokenMs = paid.length ? Number(env.C0MPUTE_AI_FIRST_TOKEN_MS) || FIRST_TOKEN_MS : NO_FALLBACK_FIRST_TOKEN_MS;
  const budgetMs = paid.length ? Number(env.C0MPUTE_AI_BUDGET_MS) || C0MPUTE_BUDGET_MS : Infinity;
  const c0mpute: TextProvider = {
    name: "c0mpute",
    generate: () => Promise.reject(new Error("the c0mpute leg is the caller's")),
  };
  const router = new AiRouter({
    primary: [c0mpute],
    fallback: paid,
    now: opts.now,
    onAttempt:
      opts.onAttempt ??
      ((e) => {
        if (!e.ok) console.warn(`ai: ${e.provider}${e.feature ? ` (${e.feature})` : ""} failed after ${e.ms} ms: ${e.error}`);
      }),
  });

  /** The highest list price a paid answer could cost (for spend caps), or null with no paid provider. */
  function worstPrice(): PerMillion | null {
    if (!paid.length) return null;
    let worst: PerMillion = { input_per_m_usd: 0, output_per_m_usd: 0 };
    for (const p of paid) {
      const model = (p as { model?: string }).model ?? "";
      const { price } = paidPrice(model, 0, table);
      worst = { input_per_m_usd: Math.max(worst.input_per_m_usd, price.input_per_m_usd), output_per_m_usd: Math.max(worst.output_per_m_usd, price.output_per_m_usd) };
    }
    return worst;
  }

  /**
   * One answer: `onC0mpute` first (the caller's own call, billed by the
   * network), then each paid provider in rotation. `onC0mpute` gets the
   * first-token wait and the deadline to respect.
   */
  async function run(onC0mpute: (limits: { firstTokenMs: number; deadline: number }) => Promise<C0mputeAnswer>, req: AiRunRequest): Promise<AiAnswer> {
    const now = opts.now ?? Date.now;
    const limits = { firstTokenMs: req.firstTokenMs ?? firstTokenMs, deadline: now() + (req.budgetMs ?? budgetMs) };
    if (!paid.length || req.noFallback) {
      const r = await onC0mpute(paid.length ? { firstTokenMs: NO_FALLBACK_FIRST_TOKEN_MS, deadline: Infinity } : limits);
      return { ...r, provider: "c0mpute", cost_usd: 0, cost_line: null, fallback_reason: null };
    }
    let stop: unknown = null;
    let c0mputeError: string | null = null;
    try {
      const { provider, value } = await router.run(
        async (p: TextProvider) => {
          if (p.name === "c0mpute") {
            try {
              const r = await onC0mpute(limits);
              if (!r.text.trim()) throw new ProviderError("c0mpute", "empty answer", { kind: "output" });
              return { ...r, provider: "c0mpute", cost_usd: 0, cost_line: null, fallback_reason: null } satisfies AiAnswer;
            } catch (e) {
              if (req.isFinal?.(e)) {
                stop = e;
                // Not parked: the person's balance is not the network's health.
                throw new ProviderError("c0mpute", e instanceof Error ? e.message : String(e), { kind: "invalid" });
              }
              c0mputeError = e instanceof Error ? e.message : String(e);
              throw e;
            }
          }
          const out = await p.generate({ messages: req.messages, maxTokens: req.maxTokens + PAID_OUTPUT_ALLOWANCE, temperature: req.temperature, feature: req.feature });
          if (!out.text?.trim()) throw new ProviderError(p.name, "empty answer", { kind: "output" });
          const promptTokens = out.usage.inputTokens;
          const completionTokens = out.usage.outputTokens;
          const { known } = paidPrice(out.model, promptTokens, table);
          const cost = paidCostUsd(out.model, promptTokens, completionTokens, table);
          return {
            text: out.text,
            model: out.model,
            prompt_tokens: promptTokens,
            completion_tokens: completionTokens,
            provider: p.name,
            cost_usd: cost,
            cost_line: fallbackLine(p.name, out.model, promptTokens, completionTokens, cost, known),
            fallback_reason: c0mputeError ?? "c0mpute was skipped after recent failures",
          } satisfies AiAnswer;
        },
        { feature: req.feature, final: () => stop !== null } as { feature?: string },
      );
      return { ...(value as AiAnswer), provider };
    } catch (e) {
      if (stop !== null) throw stop;
      throw e;
    }
  }

  return { run, worstPrice, hasFallback: paid.length > 0, firstTokenMs, budgetMs, providers: () => router.status() };
}

export type AiFallback = ReturnType<typeof createAiFallback>;

let shared: AiFallback | null = null;
/** One router per process, so parking and rotation see every call. */
export const aiFallback = (): AiFallback => (shared ??= createAiFallback());
