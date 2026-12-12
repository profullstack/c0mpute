import { clientIp, rateLimit, siteUrl } from "@/lib/chat/server";
import { BOOK_FORMATS, bookBySlug, bookHasFormat, bookPath } from "@/lib/books/catalog";
import { bookStore, readBookFile } from "@/lib/books/server";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ slug: string; format: string }> };

/** GET /api/v1/books/<slug>/file/<format>?t=c0b_...: the file, only with a valid emailed link. */
export async function GET(req: Request, { params }: Ctx) {
  const { slug, format } = await params;
  const book = bookBySlug(slug);
  if (!book || !bookHasFormat(book, format)) return new Response("not found", { status: 404 });
  if (!rateLimit(`book-file:${clientIp(req)}`, 60).ok) return new Response("slow down", { status: 429 });
  const t = new URL(req.url).searchParams.get("t") ?? "";
  const lead = await bookStore().download(book.slug, t).catch(() => null);
  if (!lead) return Response.redirect(`${siteUrl()}${bookPath(book)}?link=expired`, 303);
  const body = await readBookFile(book, format);
  return new Response(new Uint8Array(body), {
    headers: {
      "content-type": BOOK_FORMATS[format].type,
      "content-disposition": `${format === "html" ? "inline" : "attachment"}; filename="${book.slug}.${format}"`,
      "cache-control": "private, no-store",
      "x-robots-tag": "noindex",
      "referrer-policy": "no-referrer",
    },
  });
}
