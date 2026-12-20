import { getEarnings } from "@/lib/earnings/pnl-api";
import { earningsApiDeps } from "@/lib/earnings/pnl-server";

export const dynamic = "force-dynamic";

/**
 * GET /api/v1/earnings?window=24h|7d|30d|all (default 30d)
 *
 * Cost, revenue and profit or loss for the signed-in account, as a node
 * operator and as a buyer, in one document (lib/earnings/pnl.ts EarningsDoc).
 * Revenue is only what another account was charged; what your own account or a
 * house account bought is listed as usage, and credits with no proven buyer as
 * unattributed. The same document feeds /dashboard/earnings and the MCP tool
 * earnings_pnl.
 */
export function GET(req: Request) {
  return getEarnings(req, earningsApiDeps());
}
