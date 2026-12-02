// Cross-origin access to the book form endpoints, for brand sites that host a
// book's landing page (moshscript.com/book) but keep one lead store here.
// Only the form token and the request endpoints are open, only to the origins
// below, and never with credentials: the form carries everything it needs in
// its JSON body (email, consent, source, form_token, honeypot).

export const BOOK_CORS_DEFAULT_ORIGINS = ["https://moshscript.com", "https://moshcoding.com"];

/** The allowed origins: the defaults plus BOOK_CORS_ORIGINS (space or comma separated). */
export function bookCorsOrigins(env: Record<string, string | undefined> = process.env as Record<string, string | undefined>): string[] {
  const extra = (env.BOOK_CORS_ORIGINS ?? "").split(/[\s,]+/).filter((o) => /^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(o));
  return [...new Set([...BOOK_CORS_DEFAULT_ORIGINS, ...extra.map((o) => o.toLowerCase())])];
}

/** CORS headers for this request: empty when the origin is missing or not allowed. */
export function bookCorsHeaders(req: Request, origins = bookCorsOrigins()): Record<string, string> {
  const origin = (req.headers.get("origin") ?? "").toLowerCase();
  if (!origin || !origins.includes(origin)) return {};
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type",
    "access-control-max-age": "86400",
    vary: "Origin",
  };
}

/** Add the CORS headers to a response we already built. */
export function withBookCors(req: Request, res: Response): Response {
  for (const [k, v] of Object.entries(bookCorsHeaders(req))) res.headers.set(k, v);
  return res;
}

/** The OPTIONS preflight answer. */
export function bookPreflight(req: Request): Response {
  const h = bookCorsHeaders(req);
  return new Response(null, { status: Object.keys(h).length ? 204 : 403, headers: { ...h, vary: "Origin" } });
}
