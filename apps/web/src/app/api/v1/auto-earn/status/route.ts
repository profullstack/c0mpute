import { getStatus } from "@/lib/auto-earn/api";
import { autoEarnApiDeps } from "@/lib/auto-earn/server";

export const dynamic = "force-dynamic";

/** GET /api/v1/auto-earn/status: budget, switches, approvals, node reports, last decisions and earnings for the signed-in account. */
export function GET(req: Request) {
  return getStatus(req, autoEarnApiDeps());
}
