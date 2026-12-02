import { randomBytes } from "node:crypto";
import { aiTextDeps } from "@/lib/ai/server";
import { aiText, parseTextBody } from "@/lib/ai/text";
import { currentUser, json, rateLimit, sameOrigin, unauthorized } from "@/lib/chat/server";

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
export async function POST(req: Request) {
  const user = await currentUser(req, { scope: "inference" });
  if (!user) return unauthorized();
  if (!sameOrigin(req)) return json({ error: { code: "forbidden", message: "cross-site request refused" } }, 403);
  const rl = rateLimit(`ai-text:${user.id}`, 300);
  if (!rl.ok) return json({ error: { code: "slow_down", message: "too many AI calls this hour" } }, 429, { "retry-after": String(rl.retryAfter) });
  const body = parseTextBody(await req.json().catch(() => null), () => randomBytes(12).toString("base64url"));
  if (typeof body === "string") return json({ error: { code: "bad_request", message: body } }, 400);
  const out = await aiText(aiTextDeps(), { id: user.id, coinpay_sub: user.coinpay_sub ?? null }, body);
  return json(out.body, out.status, "provider" in out.body ? { "x-c0mpute-ai-provider": out.body.provider } : {});
}
