import { catalog } from "@/lib/doofbox/catalog";
import { json } from "@/lib/chat/server";

export const dynamic = "force-dynamic";

/**
 * GET /api/v1/doofbox: the Doofbox catalog (DIP 0043). Public.
 * Base workstations, GPUs, memory and storage with refurbished reference
 * prices, the store and a listing link for each, and the terms (2x parts,
 * owner keeps 95% of earnings, power at cost when hosted).
 *
 *   POST /api/v1/doofbox/quote       {base, gpu?, gpu_qty?, ram?, ram_qty?, storage?, delivery?} → {quote}
 *                                    {budget_usd, goal?, delivery?} → {best, cheaper, bigger}
 *   GET|POST /api/v1/doofbox/orders  your orders | place one (CoinPay checkout_url back)
 */
export function GET() {
  return json(catalog(), 200, { "cache-control": "public, max-age=300" });
}
