import { CORS, pluginResourceMetadata } from "@/lib/chat/oauth";
import { json, siteUrl } from "@/lib/chat/server";

export const dynamic = "force-dynamic";

/** RFC 9728 for the official plugin: explicit mcp scope for full access, account:read for legacy read-only access. */
export function GET() {
  return json(pluginResourceMetadata(siteUrl()), 200, { ...CORS, "cache-control": "public, max-age=3600" });
}

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}
