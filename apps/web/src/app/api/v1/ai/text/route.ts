import { randomBytes } from "node:crypto";
import { aiFallback } from "@/lib/ai/fallback";
import { aiText, parseTextBody, PaymentRequired, type AiTextDeps } from "@/lib/ai/text";
import { billingSubject } from "@/lib/chat/billed-subject";
import { streamChatText, UpstreamError } from "@/lib/chat/completions";
import { balanceFor, currentUser, env, infernet, infernetFor, json, rateLimit, sameOrigin, siteUrl, unauthorized } from "@/lib/chat/server";
import { DEFAULT_MODELS } from "@/lib/marketer/server";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * POST /api/v1/ai/text: one text answer, c0mpute first, OpenAI or Anthropic
 * when the network fails or does not start writing within ~20 s (lib/ai/text.ts).
 *   Authorization: Bearer c0k_...   (an API key, or an OAuth key with "inference")
 *   { messages | prompt (+ system), max_tokens?, temperature?, model?, idem_key?, app? }
 *
 *   200 { text, provider, model, usage, billed: { by: "network"|"fallback", cost_usd, charged_usd, line }, fallback_reason }
 *   402 { error: { code, message, top_up_url } }
 *
 * The network bills its own tokens; a fallback answer is charged 2x its
 * list-price cost (usage kind "ai.fallback"), idempotent on idem_key.
 */
const models = () => {
  const m = env("C0MPUTE_AI_TEXT_MODELS")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return m.length ? m : DEFAULT_MODELS;
};

const deps = (): AiTextDeps => ({
  ai: aiFallback(),
  c0mpute: async (user, body, limits) => {
    const upstream = infernetFor(billingSubject(user));
    let last: unknown = null;
    for (const model of body.model ? [body.model] : models()) {
      if (Date.now() >= limits.deadline) break;
      try {
        const r = await streamChatText(
          upstream,
          { model, messages: body.messages, max_tokens: body.max_tokens, ...(body.temperature != null ? { temperature: body.temperature } : {}) },
          { firstByteMs: Math.min(limits.firstTokenMs, Math.max(1000, limits.deadline - Date.now())), idleMs: 90_000 },
        );
        if (!r.text.trim()) throw new Error("empty answer");
        const input = body.messages.reduce((n, m) => n + m.content.length, 0);
        return {
          text: r.text,
          model: r.model || model,
          prompt_tokens: Number(r.usage?.prompt_tokens) || Math.ceil(input / 4),
          completion_tokens: Number(r.usage?.completion_tokens) || Math.ceil(r.text.length / 4),
        };
      } catch (e) {
        if (e instanceof UpstreamError && e.status === 402) throw new PaymentRequired("insufficient balance");
        last = e;
      }
    }
    throw last instanceof Error ? last : new Error("no c0mpute model answered in time");
  },
  balance: async (sub) => {
    const b = (await balanceFor(sub)) as { total_spendable_usd?: unknown; balance_usd?: unknown } | null;
    const n = Number(b?.total_spendable_usd ?? b?.balance_usd);
    return b && Number.isFinite(n) ? n : null;
  },
  charge: async (subject, body) => {
    try {
      const r = await infernet(
        "/api/v1/billing/usage-charge",
        { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, provider: "house" }), signal: AbortSignal.timeout(15_000) },
        { subject },
      );
      const data = ((await r.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
      if (r.status >= 400) return { error: String((data.error as { message?: string } | undefined)?.message ?? data.error ?? `billing answered ${r.status}`) };
      const dd = (data.data && typeof data.data === "object" ? data.data : data) as Record<string, unknown>;
      const bal = Number(dd.balance_usd);
      const balance_usd = Number.isFinite(bal) ? bal : null;
      return dd.charged === true ? { charged: true, balance_usd } : { charged: false, reason: String(dd.reason ?? "insufficient_balance"), balance_usd };
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  },
  topUpUrl: `${siteUrl()}/checkout`,
});

export async function POST(req: Request) {
  const user = await currentUser(req, { scope: "inference" });
  if (!user) return unauthorized();
  if (!sameOrigin(req)) return json({ error: { code: "forbidden", message: "cross-site request refused" } }, 403);
  const rl = rateLimit(`ai-text:${user.id}`, 300);
  if (!rl.ok) return json({ error: { code: "slow_down", message: "too many AI calls this hour" } }, 429, { "retry-after": String(rl.retryAfter) });
  const body = parseTextBody(await req.json().catch(() => null), () => randomBytes(12).toString("base64url"));
  if (typeof body === "string") return json({ error: { code: "bad_request", message: body } }, 400);
  const out = await aiText(deps(), { id: user.id, coinpay_sub: user.coinpay_sub ?? null }, body);
  return json(out.body, out.status, "provider" in out.body ? { "x-c0mpute-ai-provider": out.body.provider } : {});
}
