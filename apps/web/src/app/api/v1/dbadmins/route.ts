import { overCreateLimit } from "@/lib/accounts/create-limit";
import { currentUser, json, sameOrigin, unauthorized } from "@/lib/chat/server";
import { dbadminErrorResponse, dbadminService } from "@/lib/dbadmin/server";

export const dynamic = "force-dynamic";

/**
 * Rent-a-dbadmin (DIP 0045): a read-only Postgres health check on a cadence,
 * billed at usage + 5% from the c0mpute balance.
 *
 *   GET  /api/v1/dbadmins     your dbadmins (with their last check)
 *   POST /api/v1/dbadmins     {url: "postgres://...", goals?, cadence?: "daily"|"weekly", cap_usd?, name?}
 *     201 {dbadmin}: active; its first check starts within a minute.
 *     402 {error: {code: "no_account" | "insufficient_balance", top_up_url}}
 *
 * A browser session or a full API key (`c0mpute login`).
 */
export async function GET(req: Request) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  try {
    return json({ data: await dbadminService().list({ id: user.id, coinpay_sub: user.coinpay_sub ?? null }) }, 200, { "cache-control": "no-store" });
  } catch (e) {
    return dbadminErrorResponse(e);
  }
}

export async function POST(req: Request) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  if (user.token_kind === "session" && !sameOrigin(req)) return json({ error: { message: "cross-site request refused", code: 403 } }, 403);
  if (await overCreateLimit("dbadmin-create", user.id, 10)) return json({ error: { message: "too many dbadmins this hour", code: "slow_down" } }, 429);
  try {
    return json({ dbadmin: await dbadminService().create({ id: user.id, coinpay_sub: user.coinpay_sub ?? null }, await req.json().catch(() => null)) }, 201);
  } catch (e) {
    return dbadminErrorResponse(e);
  }
}
