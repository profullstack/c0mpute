import { currentUser, json, rateLimit, sameOrigin, unauthorized } from "@/lib/chat/server";
import { doofboxErrorResponse, doofboxService } from "@/lib/doofbox/server";
import { isGalleryAdmin } from "@/lib/gallery/server";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** GET /api/v1/doofbox/orders/<id>: one order (yours; any for an admin). */
export async function GET(req: Request, { params }: Ctx) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  try {
    const { id } = await params;
    const admin = await isGalleryAdmin(user);
    return json({ order: await doofboxService().get({ id: user.id, coinpay_sub: user.coinpay_sub ?? null }, id, admin), admin }, 200, { "cache-control": "no-store" });
  } catch (e) {
    return doofboxErrorResponse(e);
  }
}

/** POST /api/v1/doofbox/orders/<id> {action: "pay" | "cancel"}: reopen the CoinPay checkout, or cancel an unpaid order. */
export async function POST(req: Request, { params }: Ctx) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  if (user.token_kind === "session" && !sameOrigin(req)) return json({ error: { message: "cross-site request refused", code: 403 } }, 403);
  if (!rateLimit(`doofbox-control:${user.id}`, 60).ok) return json({ error: { message: "slow down", code: "slow_down" } }, 429);
  try {
    const { id } = await params;
    const body = (await req.json().catch(() => ({}))) as { action?: unknown };
    const buyer = { id: user.id, coinpay_sub: user.coinpay_sub ?? null };
    if (body.action === "pay") return json(await doofboxService().pay(buyer, id));
    if (body.action === "cancel") return json({ order: await doofboxService().cancel(buyer, id) });
    return json({ error: { message: 'action: "pay" or "cancel"', code: "bad_action" } }, 400);
  } catch (e) {
    return doofboxErrorResponse(e);
  }
}

/**
 * PATCH /api/v1/doofbox/orders/<id> (admins: C0MPUTE_ADMIN_SUBS or an Infernet admin)
 * {status?, note?, node_id?, tracking?, admin_note?, mint_link?: true}
 * mint_link answers a one-use `c0mpute node link --token c0e_…` command for the buyer's account (shown once).
 */
export async function PATCH(req: Request, { params }: Ctx) {
  const user = await currentUser(req);
  if (!(await isGalleryAdmin(user))) return json({ error: { message: "admins only", code: 403 } }, user ? 403 : 401);
  if (user!.token_kind === "session" && !sameOrigin(req)) return json({ error: { message: "cross-site request refused", code: 403 } }, 403);
  try {
    const { id } = await params;
    return json(await doofboxService().admin(id, await req.json().catch(() => null)), 200, { "cache-control": "no-store" });
  } catch (e) {
    return doofboxErrorResponse(e);
  }
}
