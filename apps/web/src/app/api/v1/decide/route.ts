import { randomBytes } from "node:crypto";
import { decide, parseDecideBody } from "@/lib/ai/decide";
import { aiTextDeps } from "@/lib/ai/server";
import { aiText } from "@/lib/ai/text";
import { currentUser, json, rateLimit, sameOrigin, unauthorized } from "@/lib/chat/server";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * POST /api/v1/decide: typed answers about a state instead of text (lib/ai/decide.ts).
 *   Authorization: Bearer c0k_...   (an API key, or an OAuth key with "inference")
 *   { state: string | object,
 *     questions: { <name>: { type: "choice", question, options: [..] }
 *                         | { type: "score",  question, min?: 0, max?: 10 }
 *                         | { type: "bool",   question } },
 *     samples?: 1..9 (default 5), model?, idem_key?, app? }
 *
 *   200 { answers: { <name>: { type, choice|score|value, probabilities|probability, confidence, votes } },
 *         method: "vote_share", samples, samples_ok, providers, models, usage, billed }
 *   402 { error: { code, message, top_up_url } }
 *
 * probabilities and confidence are vote shares over `samples` repeated asks,
 * not calibrated model probabilities. Each sample is one /api/v1/ai/text
 * answer: c0mpute first, a paid fallback when the network is slow, billed the
 * same way.
 */
export async function POST(req: Request) {
  const user = await currentUser(req, { scope: "inference" });
  if (!user) return unauthorized();
  if (!sameOrigin(req)) return json({ error: { code: "forbidden", message: "cross-site request refused" } }, 403);
  const rl = rateLimit(`decide:${user.id}`, 120);
  if (!rl.ok) return json({ error: { code: "slow_down", message: "too many decide calls this hour" } }, 429, { "retry-after": String(rl.retryAfter) });
  const body = parseDecideBody(await req.json().catch(() => null), () => randomBytes(12).toString("base64url"));
  if (typeof body === "string") return json({ error: { code: "bad_request", message: body } }, 400);
  const deps = aiTextDeps();
  const who = { id: user.id, coinpay_sub: user.coinpay_sub ?? null };
  const out = await decide({ ask: (b) => aiText(deps, who, b) }, body);
  return json(out.body, out.status);
}
