import { clientIp, currentUser, json, unauthorized } from "@/lib/chat/server";
import { rentalErrorResponse, rentalsService } from "@/lib/rentals/server";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** GET /api/v1/rentals/<id>: one rental with its connection details (desktop: the password). */
export async function GET(req: Request, { params }: Ctx) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  try {
    const { id } = await params;
    return json({ rental: await rentalsService().get({ id: user.id, coinpay_sub: user.coinpay_sub ?? null, ip_bucket: clientIp(req) }, id) }, 200, { "cache-control": "no-store" });
  } catch (e) {
    return rentalErrorResponse(e);
  }
}
