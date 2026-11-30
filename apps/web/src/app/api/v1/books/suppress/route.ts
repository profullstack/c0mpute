import { clientIp, rateLimit, siteUrl } from "@/lib/chat/server";
import { bookStore } from "@/lib/books/server";

export const dynamic = "force-dynamic";

async function handle(req: Request) {
  const back = (q: string) => Response.redirect(`${siteUrl()}/books?no_invites=${q}`, 303);
  if (!rateLimit(`book-suppress:${clientIp(req)}`, 30).ok) return back("slow-down");
  const t = new URL(req.url).searchParams.get("t") ?? "";
  try {
    return back((await bookStore().suppress(t)) ? "1" : "unknown-link");
  } catch (e) {
    console.error("books: suppress", e);
    return back("error");
  }
}

/** GET /api/v1/books/suppress?t=c0s_...: "I don't want these" in a team invite; no invite to that address again. */
export const GET = handle;
/** POST: one-click from the List-Unsubscribe header. */
export const POST = handle;
