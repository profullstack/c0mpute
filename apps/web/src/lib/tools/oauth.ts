// OAuth 2.1 for linked accounts: authorization code + PKCE (S256), the
// state bound to the signed-in owner, rotating refresh tokens kept sealed,
// and a refresh shortly before the access token expires. Provider-agnostic:
// each provider is an entry in providers.ts, enabled only when its client id
// and secret are configured. Callbacks follow the house path convention:
// /api/v1/<provider>/oauth/callback.

import { createHash, randomBytes } from "node:crypto";
import { oauthEnabled, PROVIDERS, type ProviderId } from "./providers";
import type { OAuthSecret } from "./store";

type Env = (name: string) => string;

export class OAuthError extends Error {
  constructor(
    message: string,
    public status = 400,
  ) {
    super(message);
  }
}

export const callbackUrl = (site: string, provider: ProviderId) => `${site}/api/v1/${provider}/oauth/callback`;

export function pkcePair() {
  const verifier = randomBytes(48).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url"), state: randomBytes(24).toString("base64url") };
}

export function authorizeUrl(provider: ProviderId, env: Env, site: string, p: { state: string; challenge: string }): string {
  const spec = PROVIDERS[provider].oauth;
  if (!spec || !oauthEnabled(PROVIDERS[provider], env)) throw new OAuthError(`${PROVIDERS[provider].name} sign-in is coming soon (not configured on this server)`, 501);
  const u = new URL(spec.authorizeUrl);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("client_id", env(spec.clientIdEnv));
  u.searchParams.set("redirect_uri", callbackUrl(site, provider));
  if (spec.scopes.length) u.searchParams.set("scope", spec.scopes.join(spec.scopeSep ?? " "));
  u.searchParams.set("state", p.state);
  u.searchParams.set("code_challenge", p.challenge);
  u.searchParams.set("code_challenge_method", "S256");
  for (const [k, v] of Object.entries(spec.extraAuthorize ?? {})) u.searchParams.set(k, v);
  return u.href;
}

export type TokenSet = { secret: OAuthSecret; expires_at?: number; scopes: string[]; account?: string; fields?: Record<string, string> };

/** Providers whose API host is per account learn it from the token answer (Salesforce: instance_url). */
function instanceFields(provider: ProviderId, body: Record<string, unknown>): Record<string, string> | undefined {
  if (provider !== "salesforce" || typeof body.instance_url !== "string") return undefined;
  const m = /^https:\/\/([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)\.my\.salesforce\.com\/?$/i.exec(body.instance_url);
  if (!m) throw new OAuthError("Salesforce returned an instance URL outside *.my.salesforce.com", 502);
  return { instance: m[1].toLowerCase() };
}

function readTokens(provider: ProviderId, body: Record<string, unknown>, prev?: OAuthSecret): TokenSet {
  // Slack's v2 exchange puts the bot token at the top level (access_token) and a user token under authed_user.
  const access = typeof body.access_token === "string" ? body.access_token : null;
  if (!access) throw new OAuthError(`${PROVIDERS[provider].name} did not return an access token${typeof body.error === "string" ? ` (${body.error})` : ""}`, 502);
  const refresh = typeof body.refresh_token === "string" ? body.refresh_token : (prev?.refresh_token ?? null);
  const expires = Number(body.expires_in);
  const scope = typeof body.scope === "string" ? body.scope : "";
  const team = (body.team as { name?: string } | undefined)?.name;
  const ws = typeof body.workspace_name === "string" ? body.workspace_name : undefined;
  return {
    secret: { access_token: access, refresh_token: refresh, token_type: typeof body.token_type === "string" ? body.token_type : "bearer" },
    expires_at: Number.isFinite(expires) && expires > 0 ? Date.now() + expires * 1000 : undefined,
    scopes: scope.split(/[\s,]+/).filter(Boolean),
    account: team ?? ws,
    ...(instanceFields(provider, body) ? { fields: instanceFields(provider, body) } : {}),
  };
}

async function tokenCall(provider: ProviderId, env: Env, params: Record<string, string>, f: typeof fetch = fetch): Promise<Record<string, unknown>> {
  const spec = PROVIDERS[provider].oauth;
  if (!spec) throw new OAuthError("no OAuth for this provider", 400);
  const id = env(spec.clientIdEnv);
  const secret = env(spec.clientSecretEnv);
  const headers: Record<string, string> = { accept: "application/json", "content-type": "application/x-www-form-urlencoded" };
  const form = new URLSearchParams(params);
  if (provider === "notion" || spec.tokenAuth === "basic") headers.authorization = `Basic ${Buffer.from(`${id}:${secret}`).toString("base64")}`;
  else {
    form.set("client_id", id);
    form.set("client_secret", secret);
  }
  const res = await f(spec.tokenUrl, { method: "POST", headers, body: form, signal: AbortSignal.timeout(15_000) });
  const body = ((await res.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
  if (!res.ok || body.ok === false) throw new OAuthError(`${PROVIDERS[provider].name} token exchange failed: ${String(body.error_description ?? body.error ?? `HTTP ${res.status}`)}`, 502);
  return body;
}

export async function exchangeCode(provider: ProviderId, env: Env, site: string, code: string, verifier: string, f?: typeof fetch): Promise<TokenSet> {
  const body = await tokenCall(provider, env, { grant_type: "authorization_code", code, redirect_uri: callbackUrl(site, provider), code_verifier: verifier }, f);
  return readTokens(provider, body);
}

/** Refresh when the access token expires within this long. */
export const REFRESH_SKEW_MS = 120_000;

export function needsRefresh(expiresAt: number | undefined, now = Date.now()): boolean {
  return !!expiresAt && expiresAt - now < REFRESH_SKEW_MS;
}

/** New tokens from the refresh token; the provider may rotate it (the new one replaces the old). */
export async function refreshTokens(provider: ProviderId, env: Env, prev: OAuthSecret, f?: typeof fetch): Promise<TokenSet> {
  if (!prev.refresh_token) throw new OAuthError("this connection cannot be refreshed; connect it again", 401);
  const body = await tokenCall(provider, env, { grant_type: "refresh_token", refresh_token: prev.refresh_token }, f);
  return readTokens(provider, body, prev);
}
