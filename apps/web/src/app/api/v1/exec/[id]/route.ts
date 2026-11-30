import { currentUser, json, unauthorized } from "@/lib/chat/server";
import { execErrorResponse, execService } from "@/lib/exec/server";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

type Ctx = { params: Promise<{ id: string }> };

/** GET /api/v1/exec/<id>[?wait=<seconds, up to 25>]: one command (its output once it is done and paid). */
export async function GET(req: Request, { params }: Ctx) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  try {
    const { id } = await params;
    const buyer = { id: user.id, coinpay_sub: user.coinpay_sub ?? null };
    const wait = Math.max(0, Math.min(25, Number(new URL(req.url).searchParams.get("wait")) || 0));
    const v = wait ? await execService().wait(buyer, id, wait * 1000) : await execService().get(buyer, id);
    return json(v, 200, { "cache-control": "no-store" });
  } catch (e) {
    return execErrorResponse(e);
  }
}
