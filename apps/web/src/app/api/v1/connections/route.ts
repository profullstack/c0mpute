import { currentUser, env, json, rateLimit, sameOrigin, unauthorized } from "@/lib/chat/server";
import { apiError, createTokenConnection, errorResponse, verifyToken } from "@/lib/tools/api";
import { PROVIDERS, PROVIDER_IDS, providerStatus } from "@/lib/tools/providers";
import { callerFor, toolStore } from "@/lib/tools/server";
import { publicConnection } from "@/lib/tools/store";

export const dynamic = "force-dynamic";

const refuseApp = () => apiError(403, "forbidden", "linked accounts are managed with your own c0k_ key or the signed-in session, not an app's OAuth key");

/** GET /api/v1/connections: your linked accounts (never their secrets) and every provider's status. */
export async function GET(req: Request) {
  const user = await currentUser(req, { oauth: true });
  if (!user) return unauthorized();
  try {
    const list = await toolStore().list(callerFor(user, { mcp: true }).owner);
    return json({ object: "list", data: list.map(publicConnection), providers: PROVIDER_IDS.map((id) => providerStatus(PROVIDERS[id], env)) });
  } catch (e) {
    return errorResponse(e);
  }
}

/**
 * POST /api/v1/connections: link an account with a token.
 *   { provider: "github"|"slack"|"notion"|"http", token, label?, base_url? (http), header? (http) }
 * The token is checked against the provider first (whose it is is kept as `account`), then sealed.
 * OAuth providers: GET /api/v1/connections/oauth/start?provider=google.
 */
export async function POST(req: Request) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  if (user.token_kind === "oauth") return refuseApp();
  if (!sameOrigin(req)) return apiError(403, "forbidden", "cross-site request refused");
  if (!rateLimit(`connections:${user.id}`, 60).ok) return apiError(429, "slow_down", "too many connection changes this hour");
  const b = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!b) return apiError(400, "bad_request", "a JSON object is required");
  try {
    const c = await createTokenConnection(toolStore(), callerFor(user).owner, b, b.verify === false ? undefined : (p, s, m) => verifyToken(p, s, fetch, m));
    return json(publicConnection(c), 201);
  } catch (e) {
    return errorResponse(e);
  }
}
