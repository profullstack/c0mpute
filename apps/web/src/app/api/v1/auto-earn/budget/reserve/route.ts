import { postBudget } from "@/lib/auto-earn/api";
import { autoEarnApiDeps } from "@/lib/auto-earn/server";

export const dynamic = "force-dynamic";

/**
 * POST /api/v1/auto-earn/budget/reserve, signed by a linked node (docs/auto-earn-api.md).
 * Hold the worst-case cost of one binding action against every cap it touches, all or nothing.
 */
export function POST(req: Request) {
  return postBudget(req, autoEarnApiDeps(), "reserve");
}
