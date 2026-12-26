import { overCreateLimit } from "@/lib/accounts/create-limit";
import { currentUser, json, sameOrigin, unauthorized } from "@/lib/chat/server";
import { builderErrorResponse, builderService } from "@/lib/builder/server";

export const dynamic = "force-dynamic";

/**
 * Rent-a-builder (DIP 0042), billed at 2x what each run costs from the c0mpute balance.
 *
 *   GET  /api/v1/builders     your builders (with their last run)
 *   POST /api/v1/builders     {description, name?, stack?: {name, surfaces, modules}, cap_usd?}
 *     201 {builder}: active; its first build starts within a minute.
 *     402 {error: {code: "no_account" | "insufficient_balance", top_up_url}}
 *
 * A browser session or a full API key (`c0mpute login`).
 */
export async function GET(req: Request) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  try {
    return json({ data: await builderService().list({ id: user.id, coinpay_sub: user.coinpay_sub ?? null }) }, 200, { "cache-control": "no-store" });
  } catch (e) {
    return builderErrorResponse(e);
  }
}

export async function POST(req: Request) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  if (user.token_kind === "session" && !sameOrigin(req)) return json({ error: { message: "cross-site request refused", code: 403 } }, 403);
  if (await overCreateLimit("builder-create", user.id, 10)) return json({ error: { message: "too many builders this hour", code: "slow_down" } }, 429);
  try {
    const builder = await builderService().create({ id: user.id, coinpay_sub: user.coinpay_sub ?? null }, await req.json().catch(() => null));
    return json({ builder }, 201);
  } catch (e) {
    return builderErrorResponse(e);
  }
}
