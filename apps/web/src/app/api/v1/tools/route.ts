import { currentUser, env, json } from "@/lib/chat/server";
import { catalogDoc, filteredCatalog } from "@/lib/tools/api";
import { availableTools } from "@/lib/tools/service";
import { callerFor, toolStore } from "@/lib/tools/server";

export const dynamic = "force-dynamic";

/**
 * GET /api/v1/tools (alias /v1/tools): the c0mpute tool catalog with prices.
 * Public. Filters: ?provider=github,slack ?tool=github.*,nichedb.search ?tag=read.
 * Signed in (Bearer c0k_... or the session), each tool carries `available`
 * (enabled, and linked when it needs an account); ?available=1 keeps only those.
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  let tools = filteredCatalog(url);
  const user = await currentUser(req, { scope: "inference", oauth: true }).catch(() => null);
  if (!user) return json(catalogDoc(tools), 200, { "access-control-allow-origin": "*" });
  const caller = callerFor(user);
  const conns = caller.connections ? await toolStore().list(caller.owner).catch(() => []) : [];
  const avail = new Set(availableTools(tools, env, conns, caller.connections).map((t) => t.name));
  if (url.searchParams.get("available") === "1") tools = tools.filter((t) => avail.has(t.name));
  return json(catalogDoc(tools, avail));
}
