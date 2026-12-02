import { currentUser, json, rateLimit, sameOrigin, unauthorized } from "@/lib/chat/server";
import { builderErrorResponse, builderService } from "@/lib/builder/server";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** GET /api/v1/builders/<id>: one builder with its last 20 runs (steps, tests, deploy, cost lines and charge). */
export async function GET(req: Request, { params }: Ctx) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  try {
    const { id } = await params;
    return json({ builder: await builderService().get({ id: user.id, coinpay_sub: user.coinpay_sub ?? null }, id) }, 200, { "cache-control": "no-store" });
  } catch (e) {
    return builderErrorResponse(e);
  }
}

/**
 * POST /api/v1/builders/<id> {action}: "run" {instruction} (a change; starts a
 * billed run) | "pause" | "resume" | "stop" | "cap" {cap_usd}.
 */
export async function POST(req: Request, { params }: Ctx) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  if (user.token_kind === "session" && !sameOrigin(req)) return json({ error: { message: "cross-site request refused", code: 403 } }, 403);
  if (!rateLimit(`builder-control:${user.id}`, 120).ok) return json({ error: { message: "slow down", code: "slow_down" } }, 429);
  try {
    const { id } = await params;
    return json({ builder: await builderService().control({ id: user.id, coinpay_sub: user.coinpay_sub ?? null }, id, await req.json().catch(() => null)) });
  } catch (e) {
    return builderErrorResponse(e);
  }
}
