import { currentUser, json, unauthorized } from "@/lib/chat/server";
import { validateReport } from "@/lib/scallion/billing";
import { scallionBilling } from "@/lib/scallion/server";

export const dynamic = "force-dynamic";

/**
 * POST /api/v1/scallion/usage: one usage report from a Scallion client.
 *
 *   { report_id, source: "socks" | "openvpn", circuits: [{ path: [guard, middle, exit], bytes }] }
 *
 * Filed once per account and report_id (a resend changes nothing). The part
 * over the free monthly allowance is charged to the balance, split over each
 * circuit's relays (guard 1 share, middle 1, exit 2; Infernet keeps 5%).
 * Answers with the report's outcome and the allowance until the next report.
 */
export async function POST(req: Request) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  const parsed = validateReport(await req.json().catch(() => null));
  if (!parsed.ok) return json({ error: { code: "bad_request", message: parsed.error } }, 400);
  try {
    const out = await scallionBilling().report(user, parsed.value);
    return json(out, 200, { "cache-control": "no-store" });
  } catch (e) {
    console.error("scallion usage report failed", e);
    return json({ error: { code: "unavailable", message: "Scallion billing is unavailable; resend the same report_id" } }, 503);
  }
}
