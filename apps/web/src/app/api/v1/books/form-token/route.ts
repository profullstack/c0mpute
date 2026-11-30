import { json } from "@/lib/chat/server";
import { renderToken } from "@/lib/books/guard";

export const dynamic = "force-dynamic";

/** GET /api/v1/books/form-token: the proof-of-render token a book form fetches when it mounts (see lib/books/guard.ts). */
export async function GET() {
  return json({ token: renderToken() });
}
