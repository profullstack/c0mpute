// The OAuth 2.1 connect flow's two HTTP steps, shared by every provider.
//   GET /api/v1/connections/oauth/start?provider=google[&label=...][&format=json]
//     signed in (session or c0k_ key): 302 to the provider (or { url } with format=json, for the CLI)
//   GET /api/v1/<provider>/oauth/callback?code&state
//     back from the provider: the code is exchanged with the PKCE verifier and the tokens sealed.

import { currentUser, env, json, siteUrl, unauthorized } from "../chat/server";
import { apiError, errorResponse } from "./api";
import { authorizeUrl, exchangeCode, OAuthError, pkcePair } from "./oauth";
import { isProvider, oauthEnabled, PROVIDERS, PROVIDER_IDS, type ProviderId } from "./providers";
import { callerFor, toolStore } from "./server";

export async function oauthStart(req: Request): Promise<Response> {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  if (user.token_kind === "oauth") return apiError(403, "forbidden", "use your own c0k_ key or the signed-in session");
  const url = new URL(req.url);
  const provider = url.searchParams.get("provider");
  if (!isProvider(provider) || !PROVIDERS[provider].oauth) return apiError(400, "bad_request", `provider: one of ${PROVIDER_IDS.filter((id) => PROVIDERS[id].oauth).join(", ")}`);
  if (!oauthEnabled(PROVIDERS[provider], env)) return apiError(501, "coming_soon", `${PROVIDERS[provider].name} sign-in is coming soon; ${PROVIDERS[provider].token ? `connect with a ${PROVIDERS[provider].token!.label} instead (POST /api/v1/connections)` : "no token option for this provider"}`);
  try {
    const p = pkcePair();
    const label = (url.searchParams.get("label") || PROVIDERS[provider].name).slice(0, 80);
    await toolStore().putPending({ state: p.state, owner: callerFor(user).owner, provider, label, verifier: p.verifier, return_to: "/account/connections" });
    const to = authorizeUrl(provider, env, siteUrl(), p);
    if (url.searchParams.get("format") === "json") return json({ url: to, expires_in: 900 });
    return new Response(null, { status: 302, headers: { location: to, "cache-control": "no-store" } });
  } catch (e) {
    if (e instanceof OAuthError) return apiError(e.status, "oauth", e.message);
    return errorResponse(e);
  }
}

export async function oauthCallback(req: Request, provider: ProviderId): Promise<Response> {
  const url = new URL(req.url);
  const back = (q: string) => new Response(null, { status: 302, headers: { location: `${siteUrl()}/account/connections?${q}`, "cache-control": "no-store" } });
  const state = url.searchParams.get("state") ?? "";
  const code = url.searchParams.get("code") ?? "";
  if (url.searchParams.get("error")) return back(`error=${encodeURIComponent(url.searchParams.get("error") as string)}`);
  if (!state || !code) return back("error=missing_code");
  try {
    const pending = await toolStore().takePending(state);
    if (!pending || pending.provider !== provider) return back("error=expired");
    const t = await exchangeCode(provider, env, siteUrl(), code, pending.verifier);
    await toolStore().add({ owner: pending.owner, provider, label: pending.label, auth_kind: "oauth2", secret: JSON.stringify(t.secret), meta: { expires_at: t.expires_at, ...(t.account ? { account: t.account } : {}), ...(t.fields ? { fields: t.fields } : {}) }, scopes: t.scopes });
    return back(`connected=${provider}`);
  } catch (e) {
    console.error(`tools oauth callback (${provider}):`, e instanceof Error ? e.message : e);
    return back(`error=${encodeURIComponent(e instanceof Error ? e.message.slice(0, 120) : "failed")}`);
  }
}
