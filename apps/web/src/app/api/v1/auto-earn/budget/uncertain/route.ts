import { postBudget } from "@/lib/auto-earn/api";
import { autoEarnApiDeps } from "@/lib/auto-earn/server";

export const dynamic = "force-dynamic";

/**
 * POST /api/v1/auto-earn/budget/uncertain, signed by a linked node (docs/auto-earn-api.md).
 * The binding call timed out or answered ambiguously. The hold stays.
 */
export function POST(req: Request) {
  return postBudget(req, autoEarnApiDeps(), "uncertain");
}
