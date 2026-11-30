import { currentUser, json, rateLimit, sameOrigin, unauthorized } from "@/lib/chat/server";
import { doofboxErrorResponse, doofboxService } from "@/lib/doofbox/server";

export const dynamic = "force-dynamic";

/**
 * Doofbox orders (DIP 0043).
 *
 *   GET  /api/v1/doofbox/orders   your orders, newest first
 *   POST /api/v1/doofbox/orders   {base, gpu?, gpu_qty?, ram?, ram_qty?, storage?, delivery?,
 *                                  contact_email, ship_to? (delivery "ship"), notes?}
 *     201 {order, checkout_url}: pay the total through CoinPay; the order moves to "paid" when it confirms.
 *     402 {error: {code: "no_account", sign_in_url}}: sign in with CoinPay first.
 *
 * A browser session or a full API key (`c0mpute login`).
 */
export async function GET(req: Request) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  try {
    return json({ data: await doofboxService().list({ id: user.id, coinpay_sub: user.coinpay_sub ?? null }) }, 200, { "cache-control": "no-store" });
  } catch (e) {
    return doofboxErrorResponse(e);
  }
}

export async function POST(req: Request) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  if (user.token_kind === "session" && !sameOrigin(req)) return json({ error: { message: "cross-site request refused", code: 403 } }, 403);
  if (!rateLimit(`doofbox-order:${user.id}`, 10).ok) return json({ error: { message: "too many orders this hour", code: "slow_down" } }, 429);
  try {
    const r = await doofboxService().create({ id: user.id, coinpay_sub: user.coinpay_sub ?? null }, await req.json().catch(() => null));
    return json(r, 201);
  } catch (e) {
    return doofboxErrorResponse(e);
  }
}
