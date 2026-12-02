// The CoinPay OAuth callback as a plain function, so state checks, PKCE
// plumbing, the OIDC id_token check, sub binding and the link-vs-sign-in
// decision are unit tested.

import { finishSignIn, sameState } from "@profullstack/coinpay-onboard/oauth";
import { CoinpayTakenError, NoDidError, type Store, type User } from "../chat/store";
import { safeNext } from "./util";

export type SavedOAuth = { state?: string; verifier?: string; nonce?: string; next?: string; link?: boolean };

/** What a finished CoinPay sign-in tells us: the sub (the only binding key), plus profile bits. Never the email. */
export type CoinpayIdentity = { sub: string; did?: string; name?: string; wallets?: unknown };

export type CoinpayClient = { clientId: string; clientSecret: string; redirectUri: string; base: string };

/**
 * The real second half of the flow, via @profullstack/coinpay-onboard: code +
 * PKCE verifier exchanged at the token endpoint, id_token checked (iss = base,
 * aud = this client, exp, nonce), userinfo read and its sub matched to the
 * id_token's. Throws on any mismatch.
 */
export function coinpayFinisher(client: CoinpayClient, f?: typeof fetch) {
  return async (code: string, verifier: string, nonce: string): Promise<CoinpayIdentity> => {
    const r = await finishSignIn({ code, verifier, nonce, ...client, fetch: f });
    const u = r.userinfo;
    return {
      sub: r.sub,
      did: typeof u.did === "string" ? u.did : undefined,
      name: r.name ?? undefined,
      wallets: u.wallets,
    };
  };
}

export function readSaved(cookieHeader: string | null): SavedOAuth {
  const raw = (cookieHeader ?? "")
    .split(";")
    .map((s) => s.trim())
    .find((s) => s.startsWith("c0_oauth="));
  try {
    const v = JSON.parse(decodeURIComponent(raw?.slice("c0_oauth=".length) ?? ""));
    return v && typeof v === "object" ? (v as SavedOAuth) : {};
  } catch {
    return {};
  }
}

export type CallbackDeps = {
  users: Store;
  /** Code + verifier + nonce in, checked identity out (coinpayFinisher in production). Throws on any failure. */
  finish: (code: string, verifier: string, nonce: string) => Promise<CoinpayIdentity>;
  /** Signed-in account in this browser, if any (only used when the flow was started with link=1). */
  current: User | null;
  afterSignIn?: (info: { sub: string; name?: string | null }) => Promise<unknown>;
};

/**
 * Where to send the browser next, and the account to start a session for
 * (null: no new session; the existing one stays when linking).
 */
export async function handleCallback(url: URL, saved: SavedOAuth, deps: CallbackDeps): Promise<{ redirect: string; user: User | null; linked?: boolean }> {
  const next = safeNext(saved.next, "/account");
  const fail = (code: string) => ({ redirect: `/signin?error=${encodeURIComponent(code)}&next=${encodeURIComponent(next)}`, user: null });
  const err = url.searchParams.get("error");
  if (err) return fail(/^[a-z_]{1,40}$/.test(err) ? err : "signin");
  const code = url.searchParams.get("code");
  // state must match the one this browser started with: no cookie, no match, no sign-in.
  if (!code || !saved.verifier || !saved.nonce || !sameState(saved.state, url.searchParams.get("state"))) return fail("state");
  try {
    // The verifier is the one stored with this state; CoinPay checks it against
    // the S256 challenge. The nonce must come back inside the id_token.
    const info = await deps.finish(code, saved.verifier, saved.nonce);
    if (saved.link) {
      if (!deps.current) return fail("session");
      const user = await deps.users.linkCoinpay(deps.current.id, info);
      await deps.users.setWallets(user.id, info.wallets).catch(() => {});
      await deps.afterSignIn?.(info);
      return { redirect: next.includes("?") ? `${next}&connected=coinpay` : `${next}?connected=coinpay`, user: null, linked: true };
    }
    // Sign-in binds by sub only (never by the unverified CoinPay email).
    const user = await deps.users.upsertCoinpayUser(info);
    await deps.users.setWallets(user.id, info.wallets).catch(() => {});
    await deps.afterSignIn?.(info);
    return { redirect: next, user };
  } catch (e) {
    if (e instanceof NoDidError) return fail("no_did");
    if (e instanceof CoinpayTakenError) return fail("coinpay_taken");
    console.error("coinpay callback failed", e);
    return fail("signin");
  }
}
