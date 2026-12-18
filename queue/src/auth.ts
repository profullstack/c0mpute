import { BILLING_SCOPES } from './billing.ts';
import { createOAuthClient } from '@profullstack/bridges';
import type { Context, Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { Config } from './config.ts';
import type { Core, Principal } from './core.ts';
import { HttpError, scrub } from './util.ts';

/**
 * Sign in with c0mpute for the web page: OAuth 2.1 authorization code + PKCE S256 as a public
 * client, through the house package (@profullstack/bridges).
 *
 *   GET  /auth/c0mpute            start: sealed state cookie, redirect to c0mpute
 *   GET  /auth/c0mpute/callback   finish: bind by the c0mpute user id, start a session
 *   POST /auth/signout            end the session (database row and cookie)
 *
 * The queue only needs to know who is there. c0mpute's access token is used for that one
 * question and then revoked at c0mpute, so the queue never holds a key to anyone's account.
 * Accounts bind to the c0mpute user id (`sub`), never to an email or a name.
 */
export const SESSION_COOKIE = 'c0q_session';
const STATE_COOKIE = 'c0q_oauth';
const BILLING_COOKIE = 'c0q_oauth_billing';

const WHY: Record<string, string> = {
  access_denied: 'You cancelled the c0mpute sign-in.',
  expired_state: 'That sign-in took too long. Please try again.',
  state_mismatch: 'That sign-in did not match this browser. Please try again.',
  provider_unreachable: 'c0mpute did not answer. Please try again in a minute.',
  not_configured: 'Sign in with c0mpute is not set up on this server yet.',
};

export function sessionToken(c: Context): string {
  return getCookie(c, SESSION_COOKIE) ?? '';
}

/** A cookie rides along on cross-site requests; a request that changes something must come from our own page. */
export function sameOrigin(c: Context, cfg: Config): boolean {
  return c.req.header('origin') === new URL(cfg.publicUrl).origin;
}

/** Who a browser request is, from its session cookie. Writes need our own Origin. */
export async function sessionPrincipal(c: Context, core: Core, cfg: Config): Promise<Principal | null> {
  const token = sessionToken(c);
  if (!token) return null;
  const who = await core.session(token);
  if (!who) return null;
  if (!['GET', 'HEAD'].includes(c.req.method) && !sameOrigin(c, cfg)) {
    throw new HttpError(403, 'cross_site', 'cross-site request refused');
  }
  return who;
}

export function mountAuth(app: Hono<any>, core: Core, cfg: Config, opts: { fetch?: typeof fetch } = {}) {
  const secure = cfg.publicUrl.startsWith('https:');
  const redirectUri = `${cfg.publicUrl}/auth/c0mpute/callback`;
  const upstream = opts.fetch ?? fetch;

  /**
   * One client per request, so the access token it sees can be revoked afterwards. Signing in
   * asks c0mpute who this is and nothing else. Connecting billing is its own step and asks for
   * "billing" too: only then is the key kept (sealed), to pay for work beyond the free allowance.
   */
  function client(billing = false) {
    const seen = { token: '' };
    const oauth = createOAuthClient({
      authorizeUrl: `${cfg.c0mputeOrigin}/oauth/authorize`,
      tokenUrl: `${cfg.c0mputeOrigin}/api/oauth/token`,
      userinfoUrl: `${cfg.c0mputeOrigin}/api/v1/me`,
      clientId: cfg.oauthClientId,
      stateSecret: cfg.sessionSecret,
      redirectUri,
      scopes: billing ? BILLING_SCOPES : cfg.oauthScope.split(/\s+/).filter(Boolean),
      toClaims: (me: any) => ({ sub: String(me?.id ?? ''), name: me?.name || me?.did || undefined }),
      fetch: ((input: any, init?: any) => {
        const auth = new Headers(init?.headers).get('authorization');
        if (auth) seen.token = auth.replace(/^Bearer\s+/i, '');
        return upstream(input, init);
      }) as typeof fetch,
    });
    const revoke = async () => {
      if (!seen.token) return;
      await upstream(`${cfg.c0mputeOrigin}/api/oauth/revoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: seen.token }).toString(),
        signal: AbortSignal.timeout(8000),
      }).catch((e) => console.error('[queue] c0mpute token revoke failed:', scrub(e?.message ?? e)));
    };
    return { oauth, revoke, token: () => seen.token };
  }

  const failed = (c: Context, code: string) => {
    c.header('cache-control', 'no-store');
    return c.redirect(`/?signin_error=${encodeURIComponent(WHY[code] ?? 'The c0mpute sign-in did not finish. Please try again.')}`, 302);
  };

  app.get('/auth/c0mpute', async (c) => {
    if (!cfg.oauthClientId) return failed(c, 'not_configured');
    const billing = c.req.query('billing') === '1';
    const { url, cookie, maxAge } = await client(billing).oauth.begin({ returnTo: '/' });
    setCookie(c, STATE_COOKIE, cookie, { path: '/auth/c0mpute', httpOnly: true, secure, sameSite: 'Lax', maxAge });
    // Remembered in the browser that started it, so the callback knows the key is to be kept.
    if (billing) setCookie(c, BILLING_COOKIE, '1', { path: '/auth/c0mpute', httpOnly: true, secure, sameSite: 'Lax', maxAge });
    else deleteCookie(c, BILLING_COOKIE, { path: '/auth/c0mpute' });
    c.header('cache-control', 'no-store');
    return c.redirect(url, 302);
  });

  app.get('/auth/c0mpute/callback', async (c) => {
    if (!cfg.oauthClientId) return failed(c, 'not_configured');
    const pending = getCookie(c, STATE_COOKIE);
    deleteCookie(c, STATE_COOKIE, { path: '/auth/c0mpute' });
    const billing = getCookie(c, BILLING_COOKIE) === '1';
    deleteCookie(c, BILLING_COOKIE, { path: '/auth/c0mpute' });
    const { oauth, revoke, token } = client(billing);
    const result = await oauth.complete(c.req.url, pending);
    if (!billing || !result.ok) await revoke();
    if (!result.ok) return failed(c, result.error);
    // A browser that was signed in as someone else starts clean.
    const old = sessionToken(c);
    if (old) await core.signOut(old);
    const s = await core.signIn({ sub: result.user.sub, name: result.user.name });
    // The account exists now: keep the key for it, or give it back if there is nowhere to keep it.
    if (billing && !(token() && (await core.connectBilling(result.user.sub, token())))) await revoke();
    setCookie(c, SESSION_COOKIE, s.token, { path: '/', httpOnly: true, secure, sameSite: 'Lax', maxAge: s.maxAge });
    c.header('cache-control', 'no-store');
    return c.redirect('/', 302);
  });

  app.post('/auth/signout', async (c) => {
    if (!sameOrigin(c, cfg)) throw new HttpError(403, 'cross_site', 'cross-site request refused');
    const token = sessionToken(c);
    const ended = token ? await core.signOut(token) : 0;
    deleteCookie(c, SESSION_COOKIE, { path: '/', secure });
    c.header('cache-control', 'no-store');
    return c.json({ ok: true, ended });
  });
}
