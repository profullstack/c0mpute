import { currentUser, json, sameOrigin, unauthorized } from "@/lib/chat/server";
import { trainErrorResponse, trainService } from "@/lib/train/server";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/**
 * POST /api/v1/train/<id>/serving-key: let c0mpute.com serve a finished
 * adapter that was sealed only to your storage identity (jobs from before
 * serving keys were kept). Body: {"keys": {"adapter_model.safetensors": "<link>",
 * "adapter_config.json": "<link>"}} where each link is what
 * `c0mpute storage link <ref>` prints (or the bare data key). Each key must
 * open its object; they are kept sealed under the site's master key.
 */
export async function POST(req: Request, { params }: Ctx) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  if (user.token_kind === "session" && !sameOrigin(req)) return json({ error: { message: "cross-site request refused", code: 403 } }, 403);
  try {
    const { id } = await params;
    const body = await req.json().catch(() => null);
    return json(await trainService().grantServing({ id: user.id, coinpay_sub: user.coinpay_sub ?? null }, id, body));
  } catch (e) {
    return trainErrorResponse(e);
  }
}
