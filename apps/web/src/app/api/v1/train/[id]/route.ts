import { currentUser, json, unauthorized } from "@/lib/chat/server";
import { trainErrorResponse, trainService } from "@/lib/train/server";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** GET /api/v1/train/<id>: status, progress, logs, checkpoints, cost, and the adapter ref + model id once done. */
export async function GET(req: Request, { params }: Ctx) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  try {
    const { id } = await params;
    return json({ job: await trainService().get({ id: user.id, coinpay_sub: user.coinpay_sub ?? null }, id) });
  } catch (e) {
    return trainErrorResponse(e);
  }
}
