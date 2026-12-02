import { currentUser, json, unauthorized } from "@/lib/chat/server";
import { callerFor, toolStore } from "@/lib/tools/server";
import { errorResponse } from "@/lib/tools/api";

export const dynamic = "force-dynamic";

/** GET /api/v1/tools/usage?limit=50: your tool calls (the ledger and audit log), newest first. */
export async function GET(req: Request) {
  const user = await currentUser(req, { scope: "inference", oauth: true });
  if (!user) return unauthorized();
  try {
    const limit = Number(new URL(req.url).searchParams.get("limit")) || 50;
    const calls = await toolStore().calls(callerFor(user).owner, limit);
    const spent = calls.reduce((n, c) => n + c.cost_usd, 0);
    return json({ object: "list", data: calls.map(({ owner: _o, ...c }) => c), spent_usd: Math.round(spent * 1e6) / 1e6 });
  } catch (e) {
    return errorResponse(e);
  }
}
