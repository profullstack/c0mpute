import { json } from "@/lib/chat/server";
import { bookPreflight, withBookCors } from "@/lib/books/cors";
import { renderToken } from "@/lib/books/guard";

export const dynamic = "force-dynamic";

/**
 * GET /api/v1/books/form-token: the proof-of-render token a book form fetches
 * when it mounts (see lib/books/guard.ts). Open to the brand sites in
 * lib/books/cors.ts, so moshscript.com/book can use the same gate.
 */
export async function GET(req: Request) {
  return withBookCors(req, json({ token: renderToken() }));
}

export const OPTIONS = bookPreflight;
