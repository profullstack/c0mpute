import { overCreateLimit } from "@/lib/accounts/create-limit";
import { currentUser, json, sameOrigin, unauthorized } from "@/lib/chat/server";
import { marketerErrorResponse, marketerService } from "@/lib/marketer/server";

export const dynamic = "force-dynamic";

/**
 * Rent-a-marketer (DIP 0039), billed at 2x what each run costs from the c0mpute balance.
 *
 *   GET  /api/v1/marketers     your marketers (with their last runs)
 *   POST /api/v1/marketers     {urls: [...], goals?, cadence?: "daily"|"weekly", cap_usd?,
 *                               bluesky?: {handle, app_password}, mastodon?: {instance, token},
 *                               handoff?: ["x", "linkedin", "reddit", "hackernews"]}
 *     201 {marketer}: active; its first run starts within a minute.
 *     402 {error: {code: "no_account" | "insufficient_balance", top_up_url}}
 *
 * A browser session or a full API key (`c0mpute login`).
 */
export async function GET(req: Request) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  try {
    return json({ data: await marketerService().list({ id: user.id, coinpay_sub: user.coinpay_sub ?? null }) }, 200, { "cache-control": "no-store" });
  } catch (e) {
    return marketerErrorResponse(e);
  }
}

export async function POST(req: Request) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  if (user.token_kind === "session" && !sameOrigin(req)) return json({ error: { message: "cross-site request refused", code: 403 } }, 403);
  if (await overCreateLimit("marketer-create", user.id, 10)) return json({ error: { message: "too many marketers this hour", code: "slow_down" } }, 429);
  try {
    const marketer = await marketerService().create({ id: user.id, coinpay_sub: user.coinpay_sub ?? null }, await req.json().catch(() => null));
    return json({ marketer }, 201);
  } catch (e) {
    return marketerErrorResponse(e);
  }
}
