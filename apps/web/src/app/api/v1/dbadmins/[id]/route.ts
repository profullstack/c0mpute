import { currentUser, json, rateLimit, sameOrigin, unauthorized } from "@/lib/chat/server";
import { dbadminErrorResponse, dbadminService } from "@/lib/dbadmin/server";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** GET /api/v1/dbadmins/<id>: one dbadmin with its last 20 checks (findings, SQL fixes, report, cost). */
export async function GET(req: Request, { params }: Ctx) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  try {
    const { id } = await params;
    return json({ dbadmin: await dbadminService().get({ id: user.id, coinpay_sub: user.coinpay_sub ?? null }, id) }, 200, { "cache-control": "no-store" });
  } catch (e) {
    return dbadminErrorResponse(e);
  }
}

/** POST /api/v1/dbadmins/<id> {action}: "pause" | "resume" | "stop" (deletes the saved URL) | "run" | "cap" {cap_usd} | "url" {url}. */
export async function POST(req: Request, { params }: Ctx) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  if (user.token_kind === "session" && !sameOrigin(req)) return json({ error: { message: "cross-site request refused", code: 403 } }, 403);
  if (!rateLimit(`dbadmin-control:${user.id}`, 120).ok) return json({ error: { message: "slow down", code: "slow_down" } }, 429);
  try {
    const { id } = await params;
    return json({ dbadmin: await dbadminService().control({ id: user.id, coinpay_sub: user.coinpay_sub ?? null }, id, await req.json().catch(() => null)) });
  } catch (e) {
    return dbadminErrorResponse(e);
  }
}
