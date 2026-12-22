import { postBudget } from "@/lib/auto-earn/api";
import { autoEarnApiDeps } from "@/lib/auto-earn/server";

export const dynamic = "force-dynamic";

/**
 * POST /api/v1/auto-earn/budget/release, signed by a linked node (docs/auto-earn-api.md).
 * Free what is left of a hold, with evidence that it will never be charged.
 */
export function POST(req: Request) {
  return postBudget(req, autoEarnApiDeps(), "release");
}
