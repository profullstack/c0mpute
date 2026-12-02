import { authorizeUrl, pkce, randomToken } from "@profullstack/coinpay-onboard/oauth";
import { safeNext } from "@/lib/accounts/util";
import { coinpay, coinpayScopes, currentUser } from "@/lib/chat/server";

export const dynamic = "force-dynamic";

/**
 * Start "Sign in with CoinPay" (OAuth 2.1 / OIDC: authorization code + PKCE
 * S256 + state + nonce), or with ?link=1 "Connect CoinPay" to the account
 * already signed in. The verifier, state, nonce and intent wait in a
 * short-lived HttpOnly cookie scoped to the callback path.
 */
export async function GET(req: Request) {
  if (!coinpay.clientId()) return new Response("CoinPay sign-in is not configured", { status: 503 });
  const url = new URL(req.url);
  const next = safeNext(url.searchParams.get("next"), "/chat");
  // Linking is only offered to someone signed in; anyone else just signs in.
  const link = url.searchParams.get("link") === "1" && !!(await currentUser(req));
  const { verifier, challenge } = pkce();
  const state = randomToken();
  const nonce = randomToken();
  const location = authorizeUrl({
    clientId: coinpay.clientId(),
    redirectUri: coinpay.redirectUri(),
    state,
    nonce,
    challenge,
    scopes: coinpayScopes(),
    base: coinpay.base(),
  });
  const value = encodeURIComponent(JSON.stringify({ state, verifier, nonce, next, ...(link ? { link: true } : {}) }));
  return new Response(null, {
    status: 302,
    headers: {
      location,
      "set-cookie": `c0_oauth=${value}; Path=/api/auth/coinpay; HttpOnly; Secure; SameSite=Lax; Max-Age=600`,
      "cache-control": "no-store",
    },
  });
}
