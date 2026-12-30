import { CORS } from "@/lib/chat/oauth";
import { handleFullMcp } from "@/lib/chat/mcp-http";
import { currentUser, mcpUnauthorized } from "@/lib/chat/server";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/** Remote MCP, OAuth 2.1 or full API key. Bearer keys only, never cookies. */
export async function POST(req: Request) {
  if (!/^Bearer\s/i.test(req.headers.get("authorization") ?? "")) return mcpUnauthorized(req);
  const user = await currentUser(req, { oauth: true });
  if (!user) return mcpUnauthorized(req);
  return handleFullMcp(req, user);
}

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}

export async function GET() {
  return new Response(null, { status: 405, headers: { allow: "POST", ...CORS } });
}
