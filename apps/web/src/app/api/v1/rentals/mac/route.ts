import { json } from "@/lib/chat/server";
import { rentalErrorResponse, rentalsService } from "@/lib/rentals/server";

export const dynamic = "force-dynamic";

/**
 * GET /api/v1/rentals/mac: can a Mac be rented right now (DIP 0044)?
 * {available, free, hosts, leasing, price_usd_per_day, host_usd_per_day}.
 * `available` is false while no Mac host is free, or before we lease at all.
 * Public: no account needed.
 */
export async function GET() {
  try {
    return json(await rentalsService().macStatus(), 200, { "cache-control": "no-store" });
  } catch (e) {
    return rentalErrorResponse(e);
  }
}
