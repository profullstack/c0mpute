// Server wiring for POST /api/v1/ai/text (lib/ai/text.ts), shared with the
// chat moshscript runner's ai() (lib/mosh/chat.ts).
import { aiFallback } from "@/lib/ai/fallback";
import { PaymentRequired, type AiTextDeps } from "@/lib/ai/text";
import { billingSubject } from "@/lib/chat/billed-subject";
import { streamChatText, UpstreamError } from "@/lib/chat/completions";
import { balanceFor, env, infernet, infernetFor, siteUrl } from "@/lib/chat/server";
import { DEFAULT_MODELS } from "@/lib/marketer/server";
import { autoModels } from "@/lib/ai/served";

/** C0MPUTE_AI_TEXT_MODELS as written, else the shared default list ordered by what the network serves right now. */
const models = () => autoModels(env("C0MPUTE_AI_TEXT_MODELS"), DEFAULT_MODELS);

export const aiTextDeps = (): AiTextDeps => ({
  ai: aiFallback(),
  c0mpute: async (user, body, limits) => {
    const upstream = infernetFor(billingSubject(user));
    let last: unknown = null;
    for (const model of body.model ? [body.model] : await models()) {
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
