import { json, rateLimit } from "@/lib/chat/server";
import { sandboxCaller, sandboxErrorResponse, sandboxService, sandboxTokens } from "@/lib/sandbox/server";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/**
 * POST /api/v1/sandboxes/<id>/tokens {ttl_s?: 30..3600 (default 900), scopes: ["exec" | "files:read" | "files:write" | "processes"], label?}
 *   201 {object: "sandbox.token", id, token (prefix c0sbt_), scopes, expires_at}
 * A token works only on this sandbox's endpoints, only for its scopes, until
 * it expires: hand it to an agent without handing over the account. The
 * token is shown once; only its hash is kept. Account only (a sandbox token
 * cannot mint tokens).
 */
export async function POST(req: Request, { params }: Ctx) {
  const { id } = await params;
  const who = await sandboxCaller(req, { write: true, sandbox: id, scope: null });
  if (who instanceof Response) return who;
  if (!rateLimit(`sandbox-token:${who.id}`, 600).ok) return json({ error: { message: "too many tokens this hour", code: "slow_down" } }, 429);
  try {
    const s = await sandboxService().load(who, id);
    return json(await sandboxTokens().create(who, s.id, await req.json().catch(() => ({}))), 201, { "cache-control": "no-store" });
  } catch (e) {
    return sandboxErrorResponse(e);
  }
}

/** GET /api/v1/sandboxes/<id>/tokens: live tokens (ids, scopes, expiry; never the token). */
export async function GET(req: Request, { params }: Ctx) {
  const { id } = await params;
  const who = await sandboxCaller(req, { sandbox: id, scope: null });
  if (who instanceof Response) return who;
  try {
    const s = await sandboxService().load(who, id);
    return json({ object: "list", data: await sandboxTokens().list(s.id) }, 200, { "cache-control": "no-store" });
  } catch (e) {
    return sandboxErrorResponse(e);
  }
}
