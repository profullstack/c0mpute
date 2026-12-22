import { postNodeStatus } from "@/lib/auto-earn/api";
import { autoEarnApiDeps } from "@/lib/auto-earn/server";

export const dynamic = "force-dynamic";

/** POST /api/v1/auto-earn/status/node, signed by a linked node: its account's switches, approvals, policy and budget status. */
export function POST(req: Request) {
  return postNodeStatus(req, autoEarnApiDeps());
}
