import { currentUser, json, sameOrigin, unauthorized } from "@/lib/chat/server";
import { trainErrorResponse, trainService } from "@/lib/train/server";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** POST /api/v1/train/<id>/cancel: stop now and delete the GPU (hours already charged are not refunded). */
export async function POST(req: Request, { params }: Ctx) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  if (user.token_kind === "session" && !sameOrigin(req)) return json({ error: { message: "cross-site request refused", code: 403 } }, 403);
  try {
    const { id } = await params;
    return json({ job: await trainService().cancel({ id: user.id, coinpay_sub: user.coinpay_sub ?? null }, id) });
  } catch (e) {
    return trainErrorResponse(e);
  }
}
