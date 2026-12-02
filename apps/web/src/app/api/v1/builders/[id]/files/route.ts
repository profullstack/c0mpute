import { currentUser, json, unauthorized } from "@/lib/chat/server";
import { builderErrorResponse, builderService } from "@/lib/builder/server";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/**
 * GET /api/v1/builders/<id>/files: the app's source, {id, site, files: [{path, text}]}.
 * `c0mpute rent builder pull <id> <dir> [--push]` writes it out (and pushes it
 * to your own c0mpute git repo, signed by your key).
 */
export async function GET(req: Request, { params }: Ctx) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  try {
    const { id } = await params;
    return json(await builderService().files({ id: user.id, coinpay_sub: user.coinpay_sub ?? null }, id), 200, { "cache-control": "no-store" });
  } catch (e) {
    return builderErrorResponse(e);
  }
}
