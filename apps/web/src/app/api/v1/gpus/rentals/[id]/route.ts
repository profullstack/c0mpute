import { currentUser, json, sameOrigin, unauthorized } from "@/lib/chat/server";
import { gpuErrorResponse, gpuService } from "@/lib/gpu-cloud/server";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** GET /api/v1/gpus/rentals/<id>: status and, once running, `connect` (ssh command). */
export async function GET(req: Request, { params }: Ctx) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  try {
    const { id } = await params;
    return json({ rental: await gpuService().get({ id: user.id, coinpay_sub: user.coinpay_sub ?? null }, id) }, 200, { "cache-control": "no-store" });
  } catch (e) {
    return gpuErrorResponse(e);
  }
}

/** DELETE /api/v1/gpus/rentals/<id>: stop it now (same as POST .../stop). */
export async function DELETE(req: Request, { params }: Ctx) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  if (user.token_kind === "session" && !sameOrigin(req)) return json({ error: { message: "cross-site request refused", code: 403 } }, 403);
  try {
    const { id } = await params;
    return json({ rental: await gpuService().stop({ id: user.id, coinpay_sub: user.coinpay_sub ?? null }, id) });
  } catch (e) {
    return gpuErrorResponse(e);
  }
}
