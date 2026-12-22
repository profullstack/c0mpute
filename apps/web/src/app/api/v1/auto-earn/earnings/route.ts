import { getEarnings } from "@/lib/auto-earn/api";
import { autoEarnApiDeps } from "@/lib/auto-earn/server";

export const dynamic = "force-dynamic";

/** GET /api/v1/auto-earn/earnings?period=24h|7d|30d&format=json|csv: the receipts ledger and its totals. */
export function GET(req: Request) {
  return getEarnings(req, autoEarnApiDeps());
}
