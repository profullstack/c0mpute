// Cross-origin access to the book form endpoints for brand sites that host a
// book's landing page (moshscript.com/book) but keep one lead store here.
// From @profullstack/gated-digital-assets; never with credentials.

import { createCors } from "@profullstack/gated-digital-assets";

export const BOOK_CORS_DEFAULT_ORIGINS = ["https://moshscript.com", "https://moshcoding.com"];
const cors = createCors({ origins: BOOK_CORS_DEFAULT_ORIGINS, envVar: "BOOK_CORS_ORIGINS" });

/** The allowed origins: the defaults plus BOOK_CORS_ORIGINS (space or comma separated). */
export const bookCorsOrigins = (env: Record<string, string | undefined> = process.env as Record<string, string | undefined>): string[] => cors.origins(env);
/** CORS headers for this request: empty when the origin is missing or not allowed. */
export const bookCorsHeaders = (req: Request, origins = bookCorsOrigins()): Record<string, string> => cors.headers(req, origins);
export const withBookCors = (req: Request, res: Response): Response => cors.wrap(req, res);
export const bookPreflight = (req: Request): Response => cors.preflight(req);
