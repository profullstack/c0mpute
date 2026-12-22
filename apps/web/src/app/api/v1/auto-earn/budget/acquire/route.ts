import { postBudget } from "@/lib/auto-earn/api";
import { autoEarnApiDeps } from "@/lib/auto-earn/server";

export const dynamic = "force-dynamic";

/**
 * POST /api/v1/auto-earn/budget/acquire, signed by a linked node (docs/auto-earn-api.md).
 * Take or renew the right to create obligations for the node's account.
 */
export function POST(req: Request) {
  return postBudget(req, autoEarnApiDeps(), "acquire");
}
