/**
 * CORS for the routes an app's own page calls with the OAuth key a person
 * granted it ("inference" scope): chat completions and the balance reads.
 * A static site (no server to hide a key on) signs the person in with
 * OAuth 2.1 + PKCE and then calls these from the browser.
 *
 * The fleet routes and the device sign-in carry them too: the c0mpute Fleet app
 * (web, phone and desktop web views) calls those with the key a person approved.
 *
 * Any origin may call, because the key in the Authorization header is the
 * whole credential. Cookies are not part of it: there is no
 * allow-credentials here, so a browser never attaches our session cookie to a
 * cross-site call, and sameOrigin() refuses a cookie-authenticated cross-site
 * request anyway.
 */
export const API_CORS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS",
  "access-control-allow-headers": "authorization, content-type",
  "access-control-expose-headers": "x-c0mpute-route, x-c0mpute-run, x-c0mpute-mosh, retry-after, www-authenticate",
  "access-control-max-age": "86400",
};

/** The same response with the CORS headers on it (streams are passed through, not read). */
export function withApiCors(res: Response): Response {
  try {
    for (const [k, v] of Object.entries(API_CORS)) res.headers.set(k, v);
    return res;
  } catch {
    // Immutable headers (a response fetched from upstream): rebuild around the same body.
    const headers = new Headers(res.headers);
    for (const [k, v] of Object.entries(API_CORS)) headers.set(k, v);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  }
}

/** The answer to a browser's preflight. */
export function apiPreflight(): Response {
  return new Response(null, { status: 204, headers: API_CORS });
}
