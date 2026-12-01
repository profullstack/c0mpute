import { currentUser, json, rateLimit, sameOrigin, unauthorized } from "@/lib/chat/server";
import { marketerErrorResponse, marketerService } from "@/lib/marketer/server";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** GET /api/v1/marketers/<id>: one marketer with its last 20 runs (posts, hand-off cards, report, cost and charge). */
export async function GET(req: Request, { params }: Ctx) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  try {
    const { id } = await params;
    return json({ marketer: await marketerService().get({ id: user.id, coinpay_sub: user.coinpay_sub ?? null }, id) }, 200, { "cache-control": "no-store" });
  } catch (e) {
    return marketerErrorResponse(e);
  }
}

/**
 * POST /api/v1/marketers/<id> {action}: "pause" | "resume" | "stop" (deletes the
 * saved sign-ins) | "run" (now) | "cap" {cap_usd} | "handoff_done" {run, index, done?}.
 */
export async function POST(req: Request, { params }: Ctx) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  if (user.token_kind === "session" && !sameOrigin(req)) return json({ error: { message: "cross-site request refused", code: 403 } }, 403);
  if (!rateLimit(`marketer-control:${user.id}`, 120).ok) return json({ error: { message: "slow down", code: "slow_down" } }, 429);
  try {
    const { id } = await params;
    return json({ marketer: await marketerService().control({ id: user.id, coinpay_sub: user.coinpay_sub ?? null }, id, await req.json().catch(() => null)) });
  } catch (e) {
    return marketerErrorResponse(e);
  }
}
