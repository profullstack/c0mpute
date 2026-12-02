import { currentUser, json, sameOrigin, unauthorized } from "@/lib/chat/server";
import { gpuErrorResponse, gpuService } from "@/lib/gpu-cloud/server";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** POST /api/v1/gpus/rentals/<id>/stop: delete the box now (the paid hour is not refunded). */
export async function POST(req: Request, { params }: Ctx) {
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
