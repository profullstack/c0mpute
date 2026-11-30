import { isAdminAccount } from "@/lib/accounts/alerts-runner";
import { houseSpend, isHouseSpendKey } from "@/lib/billing/house-spend-server";
import { bad } from "@/lib/chat/push-http";
import { currentUser, json, sameOrigin, unauthorized } from "@/lib/chat/server";

export const dynamic = "force-dynamic";

/** A house account (signed in or its c0k_ key), or the house automation's own key (C0MPUTE_HOUSE_SPEND_KEY). */
async function admin(req: Request): Promise<Response | null> {
  if (isHouseSpendKey(req.headers.get("authorization"))) return null;
  const user = await currentUser(req);
  if (!user) return unauthorized();
  if (!(await isAdminAccount(user.id))) return bad("house accounts only", 403);
  return null;
}

/** GET /api/v1/house/spend: the $5/day cap, what the last 24h spent, the house wallet and the recent log. House accounts only. */
export async function GET(req: Request) {
  const denied = await admin(req);
  if (denied) return denied;
  const limit = Number(new URL(req.url).searchParams.get("limit") ?? 50);
  return json(await houseSpend().status(Number.isFinite(limit) ? limit : 50));
}

/**
 * POST /api/v1/house/spend: the gate for an automated upstream purchase.
 *
 *   { action: "authorize", order_id, purpose, cost_usd, cleared_usd, payment_ref?, dry_run? }
 *       200 { allowed: true, id, ... }                 reserved (counts against the cap)
 *       402 { allowed: false, reason: "uncleared" }    the order's cleared payment does not cover the cost
 *       429 { allowed: false, reason: "daily_cap" }    would pass $5 in 24h
 *   { action: "settle", id }              the upstream start succeeded
 *   { action: "release", id, reason }     it failed: frees the reservation (refund the buyer)
 *
 * dry_run: true writes nothing and answers what would happen.
 */
export async function POST(req: Request) {
  const denied = await admin(req);
  if (denied) return denied;
  if (!sameOrigin(req)) return bad("cross-site request refused", 403);
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object") return bad("body must be a JSON object");
  const action = body.action ?? "authorize";
  const guard = houseSpend();
  if (action === "authorize") {
    const d = await guard.authorize(
      {
        order_id: body.order_id as string,
        purpose: body.purpose as string,
        cost_usd: body.cost_usd as number,
        cleared_usd: body.cleared_usd as number,
        payment_ref: (body.payment_ref as string | undefined) ?? null,
      },
      { dry_run: body.dry_run === true },
    );
    const status = d.allowed ? 200 : d.reason === "daily_cap" ? 429 : d.reason === "uncleared" ? 402 : 400;
    return json(d, status);
  }
  if (action === "settle" || action === "release") {
    if (typeof body.id !== "string" || !body.id) return bad("id: the reservation id from authorize");
    const done =
      action === "settle"
        ? await houseSpend().settle(body.id)
        : await houseSpend().release(body.id, typeof body.reason === "string" && body.reason ? body.reason : "released");
    return done ? json({ ok: true, id: body.id, status: action === "settle" ? "spent" : "released" }) : bad("no reserved spend with that id", 404);
  }
  return bad('action: "authorize", "settle" or "release"');
}
