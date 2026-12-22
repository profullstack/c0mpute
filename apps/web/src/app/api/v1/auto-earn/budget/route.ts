import { getBudget, putBudget } from "@/lib/auto-earn/api";
import { autoEarnApiDeps } from "@/lib/auto-earn/server";

export const dynamic = "force-dynamic";

/** GET /api/v1/auto-earn/budget: the account's spending policy, what each period has used, and open holds. */
export function GET(req: Request) {
  return getBudget(req, autoEarnApiDeps());
}

/**
 * PUT /api/v1/auto-earn/budget
 * {"daily":"25","weekly":"100","monthly":"300","timezone":"America/Los_Angeles","week_starts":"monday","dry_run":false}
 *
 * Amounts are decimal USD strings. A period left out (or null) has no limit;
 * "0" forbids new spend. With every period left out nothing is bought.
 * dry_run: true validates and answers with the would-be policy and status,
 * writing nothing.
 */
export function PUT(req: Request) {
  return putBudget(req, autoEarnApiDeps());
}
