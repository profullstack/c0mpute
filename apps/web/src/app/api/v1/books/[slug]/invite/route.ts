import { clientIp, json, rateLimit } from "@/lib/chat/server";
import { bookBySlug } from "@/lib/books/catalog";
import { checkForm } from "@/lib/books/guard";
import { domainOf, isFreemail, parseEmailList, planInvites, SKIP_TEXT } from "@/lib/books/invites";
import { inviteMail } from "@/lib/books/mail";
import { bookMailer, bookSite, bookStore, mailConfigured } from "@/lib/books/server";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ slug: string }> };

/**
 * POST /api/v1/books/<slug>/invite {t, emails: "a@acme.com, b@acme.com" | string[], form_token, company_website}
 *
 * A reader whose emailed link (`t`) is valid, and therefore confirmed, sends the
 * landing page to colleagues on the same email domain. Every address is either
 * sent one plain invite or skipped with a reason; see lib/books/invites.ts for
 * the rules and caps. Every invite is logged (inviter, invitee, time).
 */
export async function POST(req: Request, { params }: Ctx) {
  const { slug } = await params;
  const book = bookBySlug(slug);
  if (!book) return json({ error: "no such book" }, 404);
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return json({ error: "Send JSON: {t, emails}" }, 400);
  }
  const verdict = checkForm(body);
  if (verdict !== "ok") return json({ error: verdict === "stale" ? "Reload the page and try again." : "Could not send." }, 400);
  if (!rateLimit(`book-invite:${clientIp(req)}`, 10).ok) return json({ error: "Too many invites from here. Try again in an hour." }, 429);
  if (!mailConfigured()) return json({ error: "Email is not available right now." }, 503);

  const store = bookStore();
  const lead = await store.openLink(book.slug, String(body.t ?? "")).catch(() => null);
  if (!lead) return json({ error: "Your download link has expired. Ask for a new one on the book page." }, 403);
  if (isFreemail(domainOf(lead.email)))
    return json({ error: `Team invites work from a company address. ${domainOf(lead.email)} is a personal mailbox domain.` }, 400);

  const addresses = parseEmailList(typeof body.emails === "string" || Array.isArray(body.emails) ? (body.emails as string | string[]) : "");
  if (!addresses.length) return json({ error: "Paste at least one address." }, 400);

  const plan = planInvites(addresses, await store.inviteContext(lead.email, addresses));
  const sent: string[] = [];
  const skipped = plan.skipped.map((s) => ({ email: s.email, reason: s.reason, why: SKIP_TEXT[s.reason] }));
  for (const to of plan.send) {
    const tok = await store.claimInvite(book.slug, lead.email, to);
    if (!tok) {
      skipped.push({ email: to, reason: "already_invited", why: SKIP_TEXT.already_invited });
      continue;
    }
    try {
      await bookMailer()(inviteMail({ to, inviter: lead.email, book, site: bookSite(), suppressToken: tok }));
      await store.inviteResult(to, true);
      sent.push(to);
    } catch (e) {
      console.error("books: invite send failed", e);
      await store.inviteResult(to, false, String(e));
      skipped.push({ email: to, reason: "invalid", why: "could not be delivered" });
    }
  }
  return json({ sent, skipped, invited_total: await store.invitedCount(lead.email) });
}
