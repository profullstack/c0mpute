import { postReport } from "@/lib/auto-earn/api";
import { autoEarnApiDeps } from "@/lib/auto-earn/server";

export const dynamic = "force-dynamic";

/** POST /api/v1/auto-earn/report, signed by a linked node: its snapshot, decisions and receipts. Safe to send again. */
export function POST(req: Request) {
  return postReport(req, autoEarnApiDeps());
}
