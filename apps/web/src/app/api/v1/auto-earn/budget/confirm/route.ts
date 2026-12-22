import { postBudget } from "@/lib/auto-earn/api";
import { autoEarnApiDeps } from "@/lib/auto-earn/server";

export const dynamic = "force-dynamic";

/**
 * POST /api/v1/auto-earn/budget/confirm, signed by a linked node (docs/auto-earn-api.md).
 * The provider confirmed the commitment. The hold stays and is metered.
 */
export function POST(req: Request) {
  return postBudget(req, autoEarnApiDeps(), "confirm");
}
