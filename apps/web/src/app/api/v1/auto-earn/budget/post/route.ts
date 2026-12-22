import { postBudget } from "@/lib/auto-earn/api";
import { autoEarnApiDeps } from "@/lib/auto-earn/server";

export const dynamic = "force-dynamic";

/**
 * POST /api/v1/auto-earn/budget/post, signed by a linked node (docs/auto-earn-api.md).
 * Move a charge from held to posted spend, in the period the hold was allocated to.
 */
export function POST(req: Request) {
  return postBudget(req, autoEarnApiDeps(), "post");
}
