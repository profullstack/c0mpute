import { clientIp, rateLimit, siteUrl } from "@/lib/chat/server";
import { bookStore } from "@/lib/books/server";

export const dynamic = "force-dynamic";

async function handle(req: Request) {
  const back = (q: string) => Response.redirect(`${siteUrl()}/books?unsubscribed=${q}`, 303);
  if (!rateLimit(`book-unsub:${clientIp(req)}`, 30).ok) return back("slow-down");
  const t = new URL(req.url).searchParams.get("t") ?? "";
  try {
    return back((await bookStore().unsubscribe(t)) ? "1" : "unknown-link");
  } catch (e) {
    console.error("books: unsubscribe", e);
    return back("error");
  }
}

/** GET /api/v1/books/unsubscribe?t=c0u_...: the link in every book email. */
export const GET = handle;
/** POST: RFC 8058 one-click unsubscribe from the List-Unsubscribe header. */
export const POST = handle;
