import { clientIp, json, rateLimit } from "@/lib/chat/server";
import { bookBySlug } from "@/lib/books/catalog";
import { bookPreflight, withBookCors } from "@/lib/books/cors";
import { checkForm } from "@/lib/books/guard";
import { normEmail, validEmail } from "@/lib/books/invites";
import { downloadMail } from "@/lib/books/mail";
import { bookMailer, bookSite, bookStore, mailConfigured, notifyOwner } from "@/lib/books/server";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ slug: string }> };

/**
 * POST /api/v1/books/<slug>/request {email, consent: true, updates?, source?, form_token, company_website}
 *
 * Emails a 7-day download link to the address; opening it confirms the address.
 * The answer is the same "check your inbox" whether or not the address was new,
 * already emailed a moment ago, or the request looked like a bot, so the form
 * says nothing about who is on the list. Brand sites listed in lib/books/cors.ts
 * may post here cross-origin; `source` then names their page (e.g.
 * "moshscript.com/book").
 */
export async function POST(req: Request, ctx: Ctx) {
  return withBookCors(req, await handle(req, ctx));
}

/** The CORS preflight for brand sites (lib/books/cors.ts). */
export const OPTIONS = bookPreflight;

async function handle(req: Request, { params }: Ctx) {
  const { slug } = await params;
  const book = bookBySlug(slug);
  if (!book) return json({ error: "no such book" }, 404);

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return json({ error: "Send JSON: {email, consent}" }, 400);
  }

  const ok = json({ ok: true, message: "Check your inbox for the download link." });
  const verdict = checkForm(body);
  if (verdict === "bot") return ok;
  if (verdict === "stale") return json({ error: "This page has been open a long time. Reload it and try again." }, 400);
  if (!rateLimit(`book-req:${clientIp(req)}`, 12).ok) return json({ error: "Too many requests from here. Try again in an hour." }, 429);

  const email = typeof body.email === "string" ? normEmail(body.email) : "";
  if (!validEmail(email)) return json({ error: "Enter a valid email address." }, 400);
  if (body.consent !== true) return json({ error: "Tick the box to agree, so we can email you the link." }, 400);
  if (!mailConfigured()) return json({ error: "Email is not available right now. Please try again later." }, 503);

  try {
    const source = String(body.source ?? "");
    const updates = body.updates === true;
    const r = await bookStore().request({ email, book: book.slug, source, updates });
    if (r.send && r.token && r.unsubToken) {
      await bookMailer()(downloadMail({ to: email, book, site: bookSite(), token: r.token, unsubToken: r.unsubToken }));
      // "New subscriber" to the owner; never throws, so it cannot fail the reader's request.
      await notifyOwner({ book, email, isNew: r.isNew, source, updates });
    }
  } catch (e) {
    console.error("books: request failed", e);
    return json({ error: "We could not send to that address. Check it and try again." }, 502);
  }
  return ok;
}
