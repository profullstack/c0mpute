import { CORS } from "@/lib/chat/oauth";
import { currentUser, json, mcpUnauthorized, rateLimit } from "@/lib/chat/server";
import { recordUsage } from "@/lib/leaderboard/server";
import { toolFilterFrom } from "@/lib/tools/api";
import { handleSessionRpc } from "@/lib/tools/mcp";
import { callerFor, toolDeps } from "@/lib/tools/server";
import { newId } from "@/lib/tools/store";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

/**
 * The c0mpute tools MCP server for one person (Streamable HTTP, JSON responses):
 *   claude mcp add --transport http c0mpute-tools "https://c0mpute.com/mcp/tools" --header "Authorization: Bearer c0k_..."
 *   (or the c0mpute OAuth sign-in, as for /api/mcp)
 * tools/list = exactly the tools this account can run: its linked accounts plus
 * the instant tools. Narrow it with ?tools=github.*,nichedb.search&provider=slack&tag=read.
 */
export async function POST(req: Request) {
  if (!/^Bearer\s/i.test(req.headers.get("authorization") ?? "")) return mcpUnauthorized(req);
  const user = await currentUser(req, { oauth: true });
  if (!user) return mcpUnauthorized(req);
  const body = await req.json().catch(() => null);
  if (!body) return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }, 400);
  const batch = Array.isArray(body) ? body : [body];
  if (batch.length === 0 || batch.some((m) => !m || typeof m !== "object" || Array.isArray(m))) {
    return json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request" } }, 400);
  }
  const calls = batch.filter((m) => m?.method === "tools/call").length;
  for (let i = 0; i < calls; i++) {
    if (!rateLimit(`tools:${user.id}`, 600).ok) return json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "rate limit: too many tool calls this hour" } }, 429);
  }
  for (const m of batch) if (m?.method === "tools/call") recordUsage(user.id, "mcp", (m.params as { name?: unknown } | undefined)?.name);
  const ctx = { caller: callerFor(user, { mcp: true }), deps: toolDeps(), filter: toolFilterFrom(new URL(req.url)), signal: req.signal, session: req.headers.get("mcp-session-id") || newId("sess") };
  const out = (await Promise.all(batch.map((m) => handleSessionRpc(m, ctx)))).filter(Boolean);
  if (out.length === 0) return new Response(null, { status: 202 });
  return json(Array.isArray(body) ? out : out[0], 200, { "access-control-allow-origin": "*" });
}

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}

export async function GET() {
  return new Response(null, { status: 405, headers: { allow: "POST" } });
}
