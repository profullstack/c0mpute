// POST /api/v1/ai/text: one text answer for an app acting for a person
// (Myna Studio's AI writer, moshscript's ai()), c0mpute first and OpenAI or
// Anthropic when the network fails or does not start writing in time
// (lib/ai/fallback.ts). The person pays either way:
//
//   c0mpute answered   the network bills the tokens to their balance, as for
//                      any chat (nothing more is charged here).
//   a paid fallback    we pay the provider, so their balance is charged MARKUP
//                      (1.25x) its list-price cost (tokens from the provider's own usage),
//                      as Infernet usage kind "ai.fallback" (house), idempotent
//                      on the caller's idem_key. The answer is only handed over
//                      once that charge went through; a fallback is never free.
//
// A person who cannot pay for a fallback (no CoinPay account, or a balance
// under the worst case of one call) gets c0mpute only, with its long waits.
// Every answer names who wrote it: { provider, model, billed }.
//
// Pure: inference, balance and the charge are passed in (route wires them).

import type { AiFallback, AiMessage, C0mputeAnswer, PerMillion } from "./fallback";
import { PAID_OUTPUT_ALLOWANCE } from "./fallback";

export const FALLBACK_KIND = "ai.fallback";
/**
 * What a paid-fallback answer costs the person, as a multiple of the
 * provider's list price: 1.25x, the same 25% margin as GPU rentals (decided
 * 2026-12-07; was 2x). The ONE constant: /api/v1/ai/text, the Grid gateway's
 * plain and tool-call fallbacks and their help strings all read it.
 */
export const MARKUP = 1.25;
export const MAX_TOKENS = 4000;
export const MAX_INPUT_CHARS = 60_000;
export const MAX_MESSAGES = 40;
/** Infernet bills whole micro-dollars. */
const MIN_CHARGE_USD = 0.000001;

export type TextUser = { id: string; coinpay_sub: string | null };
export type TextBody = { messages: AiMessage[]; max_tokens: number; temperature?: number; model: string | null; idem_key: string; app: string | null };
export type ChargeOutcome = { charged: true; balance_usd: number | null } | { charged: false; reason: string; balance_usd: number | null } | { error: string };

export class PaymentRequired extends Error {}

export type AiTextDeps = {
  ai: AiFallback;
  /** The c0mpute leg: one completion billed to the person by the network. Throws PaymentRequired on a 402. */
  c0mpute: (user: TextUser, body: TextBody, limits: { firstTokenMs: number; deadline: number }) => Promise<C0mputeAnswer>;
  balance: (subject: string) => Promise<number | null>;
  charge: (subject: string, body: { idem_key: string; kind: string; cost_usd: number; meta: Record<string, unknown> }) => Promise<ChargeOutcome>;
  topUpUrl: string;
};

export type AiTextResult =
  | {
      status: 200;
      body: {
        text: string;
        provider: string;
        model: string;
        usage: { prompt_tokens: number; completion_tokens: number };
        billed: { by: "network" | "fallback"; cost_usd: number; charged_usd: number; line: string | null };
        fallback_reason: string | null;
      };
    }
  | { status: number; body: { error: { code: string; message: string; top_up_url?: string } } };

const round6 = (n: number) => Math.round(n * 1e6) / 1e6;
const fail = (status: number, code: string, message: string, extra: Record<string, string> = {}): AiTextResult => ({ status, body: { error: { code, message, ...extra } } });

/** Checks a request body; a string is the error. */
export function parseTextBody(raw: unknown, newIdem: () => string): TextBody | string {
  const b = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : null) as Record<string, unknown> | null;
  if (!b) return "a JSON object is required";
  let messages: AiMessage[] = [];
  if (Array.isArray(b.messages)) {
    for (const m of b.messages as unknown[]) {
      const r = (m ?? {}) as Record<string, unknown>;
      if (!["system", "user", "assistant"].includes(String(r.role)) || typeof r.content !== "string") return "messages: each needs role system|user|assistant and string content";
      messages.push({ role: r.role as AiMessage["role"], content: r.content });
    }
  } else if (typeof b.prompt === "string" || typeof b.user === "string") {
    if (typeof b.system === "string" && b.system.trim()) messages.push({ role: "system", content: b.system });
    messages.push({ role: "user", content: String(b.prompt ?? b.user) });
  }
  if (!messages.some((m) => m.role !== "system" && m.content.trim())) return "messages (or prompt) with a non-empty user turn is required";
  if (messages.length > MAX_MESSAGES) return `at most ${MAX_MESSAGES} messages`;
  if (messages.reduce((n, m) => n + m.content.length, 0) > MAX_INPUT_CHARS) return `messages are over ${MAX_INPUT_CHARS} characters`;
  const max = b.max_tokens == null ? 900 : Number(b.max_tokens);
  if (!Number.isInteger(max) || max < 1 || max > MAX_TOKENS) return `max_tokens: 1 to ${MAX_TOKENS}`;
  const temperature = b.temperature == null ? undefined : Number(b.temperature);
  if (temperature !== undefined && (!Number.isFinite(temperature) || temperature < 0 || temperature > 2)) return "temperature: 0 to 2";
  const idem = typeof b.idem_key === "string" ? b.idem_key.trim() : "";
  if (idem && (idem.length > 100 || !/^[\x21-\x7e]+$/.test(idem))) return "idem_key: 1 to 100 printable characters, no spaces";
  const model = typeof b.model === "string" && b.model.trim() && b.model !== "auto" ? b.model.trim().slice(0, 120) : null;
  const app = typeof b.app === "string" && b.app.trim() ? b.app.trim().replace(/[^\x21-\x7e]/g, "-").slice(0, 40) : null;
  messages = messages.map((m) => ({ ...m }));
  return { messages, max_tokens: max, temperature, model, idem_key: idem || newIdem(), app };
}

/** The most one paid call could cost us (for the balance check). */
export function worstCallUsd(price: PerMillion | null, body: TextBody): number {
  if (!price) return 0;
  const input = Math.ceil(body.messages.reduce((n, m) => n + m.content.length, 0) / 3);
  return (input * price.input_per_m_usd + (body.max_tokens + PAID_OUTPUT_ALLOWANCE) * price.output_per_m_usd) / 1e6;
}

export async function aiText(d: AiTextDeps, user: TextUser, body: TextBody): Promise<AiTextResult> {
  // A paid fallback only for someone whose balance can pay MARKUP x its worst case.
  let canFallback = false;
  if (d.ai.hasFallback && user.coinpay_sub) {
    const bal = await d.balance(user.coinpay_sub).catch(() => null);
    canFallback = bal != null && bal >= MARKUP * worstCallUsd(d.ai.worstPrice(), body);
  }
  let answer;
  try {
    answer = await d.ai.run((limits) => d.c0mpute(user, body, limits), {
      messages: body.messages,
      maxTokens: body.max_tokens,
      temperature: body.temperature,
      feature: body.app ? `ai.text:${body.app}` : "ai.text",
      // No fallback for someone who cannot pay for one, and never past a 402.
      noFallback: !canFallback,
      isFinal: (e) => e instanceof PaymentRequired,
    });
  } catch (e) {
    if (e instanceof PaymentRequired) return fail(402, "insufficient_balance", "your c0mpute balance cannot pay for this; top it up", { top_up_url: d.topUpUrl });
    return fail(503, "unavailable", `no model answered: ${e instanceof Error ? e.message : String(e)}`.slice(0, 500));
  }

  const usage = { prompt_tokens: answer.prompt_tokens, completion_tokens: answer.completion_tokens };
  if (answer.provider === "c0mpute") {
    return { status: 200, body: { text: answer.text, provider: "c0mpute", model: answer.model, usage, billed: { by: "network", cost_usd: 0, charged_usd: 0, line: null }, fallback_reason: null } };
  }

  // A paid provider answered: charge MARKUP x its cost before handing the answer over.
  const cost = round6(answer.cost_usd);
  const charge = Math.max(MIN_CHARGE_USD, round6(MARKUP * cost));
  const c = await d.charge(user.coinpay_sub!, {
    idem_key: `ai:${user.id}:${body.idem_key}`.slice(0, 200),
    kind: FALLBACK_KIND,
    cost_usd: charge,
    meta: { provider: answer.provider, model: answer.model, prompt_tokens: answer.prompt_tokens, completion_tokens: answer.completion_tokens, cost_usd: cost, app: body.app, c0mpute_user: user.id },
  });
  if ("error" in c) return fail(503, "charge_failed", `the fallback answer could not be charged (${c.error}); retry with the same idem_key`);
  if (!c.charged) return fail(402, c.reason || "insufficient_balance", "your c0mpute balance cannot pay for this fallback answer; top it up", { top_up_url: d.topUpUrl });
  return {
    status: 200,
    body: { text: answer.text, provider: answer.provider, model: answer.model, usage, billed: { by: "fallback", cost_usd: cost, charged_usd: charge, line: answer.cost_line }, fallback_reason: answer.fallback_reason },
  };
}
