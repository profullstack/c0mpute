import { LEGACY_MCP_PATH } from "@/lib/chat/mcp-path";
import { CORS, protectedResourceMetadata } from "@/lib/chat/oauth";
import { json, siteUrl } from "@/lib/chat/server";

export const dynamic = "force-dynamic";

/** The same metadata for connectors added at the old address, /api/mcp. */
export function GET() {
  return json(protectedResourceMetadata(siteUrl(), LEGACY_MCP_PATH), 200, { ...CORS, "cache-control": "public, max-age=3600" });
}

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}
