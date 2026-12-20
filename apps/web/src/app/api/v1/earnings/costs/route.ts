import { getCosts, putCosts } from "@/lib/earnings/pnl-api";
import { earningsApiDeps } from "@/lib/earnings/pnl-server";

export const dynamic = "force-dynamic";

/** GET /api/v1/earnings/costs: what each node on the account is said to cost. */
export function GET(req: Request) {
  return getCosts(req, earningsApiDeps());
}

/**
 * PUT /api/v1/earnings/costs {"nodes":[{"node":"<id>","monthly_usd":63,"hourly_usd":null,"note":"Vast 3060"}]}
 *
 * What a node costs: a monthly figure in USD (rent, power, hardware
 * amortisation), an optional hourly rate on top, and an optional note. null
 * clears a field; both null means "cost not set". Only nodes on the signed-in
 * account can be set (404 not_your_node otherwise, and nothing is written).
 */
export function PUT(req: Request) {
  return putCosts(req, earningsApiDeps());
}
