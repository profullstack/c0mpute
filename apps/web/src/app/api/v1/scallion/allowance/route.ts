import { currentUser, json, unauthorized } from "@/lib/chat/server";
import { scallionBilling } from "@/lib/scallion/server";

export const dynamic = "force-dynamic";

/**
 * GET /api/v1/scallion/allowance: what the signed-in account may carry through
 * Scallion right now (free GB left this month plus what the balance buys).
 * `c0mpute scallion start` asks this before it opens any stream.
 */
export async function GET(req: Request) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  try {
    return json(await scallionBilling().allowance(user), 200, { "cache-control": "no-store" });
  } catch (e) {
    console.error("scallion allowance failed", e);
    return json({ error: { code: "unavailable", message: "Scallion billing is unavailable; retry shortly" } }, 503);
  }
}
