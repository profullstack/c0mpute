import { currentUser, json, unauthorized } from "@/lib/chat/server";
import { scallionBilling } from "@/lib/scallion/server";

export const dynamic = "force-dynamic";

/**
 * GET /api/v1/scallion/stats: the signed-in account's Scallion usage (this
 * month, the last 30 days by day, recent reports, all time) and what the
 * relays on its own nodes carried and earned. Backs /dashboard/scallion and
 * `c0mpute scallion usage`.
 */
export async function GET(req: Request) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  try {
    return json(await scallionBilling().stats(user), 200, { "cache-control": "no-store" });
  } catch (e) {
    console.error("scallion stats failed", e);
    return json({ error: { code: "unavailable", message: "Scallion stats are unavailable; retry shortly" } }, 503);
  }
}
