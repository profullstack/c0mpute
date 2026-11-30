import { clientIp, json, rateLimit } from "@/lib/chat/server";
import { doofboxErrorResponse, doofboxService } from "@/lib/doofbox/server";

export const dynamic = "force-dynamic";

/**
 * POST /api/v1/doofbox/quote. Public, no account.
 *   {base, gpu?, gpu_qty?, ram?, ram_qty?, storage?: [{id, qty}], delivery?: "hosted"|"ship"} → {quote}
 *   {budget_usd, goal?: "inference"|"storage"|"balanced", delivery?} → {best, cheaper, bigger}
 * 400 {error: {code: "bad_config", message}} says why a build does not fit (slots, power, memory type).
 */
export async function POST(req: Request) {
  if (!rateLimit(`doofbox-quote:${clientIp(req)}`, 600).ok) return json({ error: { message: "slow down", code: "slow_down" } }, 429);
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  try {
    if (body && body.budget_usd !== undefined) return json(doofboxService().suggest(body));
    return json({ quote: doofboxService().quote(body) });
  } catch (e) {
    return doofboxErrorResponse(e);
  }
}
