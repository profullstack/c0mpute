import { currentUser, json, sameOrigin, unauthorized } from "@/lib/chat/server";
import { rentalErrorResponse, rentalsService } from "@/lib/rentals/server";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** POST /api/v1/rentals/<id>/extend {days}: add days to a running rental, charged now ($5/day). */
export async function POST(req: Request, { params }: Ctx) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  if (user.token_kind === "session" && !sameOrigin(req)) return json({ error: { message: "cross-site request refused", code: 403 } }, 403);
  try {
    const { id } = await params;
    return json({ rental: await rentalsService().extend({ id: user.id, coinpay_sub: user.coinpay_sub ?? null }, id, await req.json().catch(() => ({}))) });
  } catch (e) {
    return rentalErrorResponse(e);
  }
}
