// The book emails. Sent through the site's mailer (Resend, from
// hello@c0mpute.com, see gallery/email.ts), each with List-Unsubscribe headers.
//
// - The download link doubles as the address confirmation (double opt-in), so
//   it stays clean: no cross-promo block (house rule for confirmations).
// - The welcome note sent after the first confirmed download carries the
//   network cross-promo block, like every other c0mpute transactional email.
// - A team invite is one plain message naming the inviter, with a link to the
//   landing page and an "I don't want these" link. Never a list, no follow-ups.

import { promoBlock } from "@profullstack/cross-promo";
import { BOOK_FORMATS, bookFormats, type Book } from "./catalog";

export type BookMail = { to: string; subject: string; text: string; html: string; headers?: Record<string, string> };
export type BookMailer = (m: BookMail) => Promise<void>;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const linkify = (s: string) => esc(s).replace(/(https:\/\/[^\s)]+)/g, '<a href="$1">$1</a>');

function wrap(paras: string[], foot: string, extraHtml = "") {
  const p = (s: string) => `<p style="margin:0 0 14px;line-height:1.55">${linkify(s)}</p>`;
  return `<div style="font-family:ui-sans-serif,system-ui,sans-serif;font-size:15px;color:#111;max-width:600px">
${paras.map(p).join("\n")}
<p style="margin:18px 0 0;color:#666;font-size:13px">${linkify(foot)}</p>
${extraHtml}
</div>`;
}

/** The footer's first line: who publishes it, plus the book's disclaimer when it has one. */
function footLine(b: Book) {
  const who = b.brand ? `${b.brand} (${b.home ? new URL(b.home).host : "c0mpute.com"}), published by c0mpute, the open compute network.` : "c0mpute, the open compute network.";
  return b.disclaimer ? `${who} ${b.disclaimer}` : who;
}

/** "PDF, EPUB or HTML" for the formats this book has. */
export function formatList(b: Book) {
  const l = bookFormats(b).map((f) => BOOK_FORMATS[f].label);
  return l.length > 1 ? `${l.slice(0, -1).join(", ")} or ${l[l.length - 1]}` : (l[0] ?? "");
}

/** Where the book's landing page lives: the brand site when it has one. */
export const bookLanding = (b: Book, site: string) => b.home ?? `${site}/books/${b.slug}`;

const unsubHeaders = (url: string) => ({ "List-Unsubscribe": `<${url}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" });

export function downloadMail(o: { to: string; book: Book; site: string; token: string; unsubToken: string }): BookMail {
  const link = `${o.site}/books/${o.book.slug}/download?t=${encodeURIComponent(o.token)}`;
  const unsub = `${o.site}/api/v1/books/unsubscribe?t=${encodeURIComponent(o.unsubToken)}`;
  const paras = [
    `Here is your free copy of "${o.book.title}: ${o.book.subtitle}".`,
    `Download it (${formatList(o.book)}): ${link}`,
    `Opening that link also confirms this address. It works for 7 days; ask again on the site any time for a fresh one.`,
    `If you did not ask for this, ignore this email: nothing else will be sent.`,
  ];
  const foot = `${footLine(o.book)} No more email about this book: ${unsub}`;
  return {
    to: o.to,
    subject: `Your free book: ${o.book.title}`,
    text: [...paras, "", foot].join("\n\n"),
    html: wrap(paras, foot),
    headers: unsubHeaders(unsub),
  };
}

export async function welcomeMail(o: { to: string; book: Book; site: string; unsubToken: string | null }): Promise<BookMail> {
  const unsub = o.unsubToken ? `${o.site}/api/v1/books/unsubscribe?t=${encodeURIComponent(o.unsubToken)}` : `${o.site}/contact`;
  let promo = { text: "", html: "" };
  try {
    promo = await promoBlock({ site: "c0mpute.com", audience: ["developers", "makers"], seed: o.to });
  } catch {
    // The catalog is optional; the email is not.
  }
  const start = o.book.start ?? [
    `Install a node on a machine you already own: curl -fsSL https://c0mpute.com/install.sh | sh`,
    `See what operators actually earned, and what a rented GPU must sell to pay back: ${o.site}/estimates`,
    `Watch your nodes, earnings and payouts: ${o.site}/dashboard/nodes`,
  ];
  const paras = [
    `Thanks for reading "${o.book.title}". ${start.length === 3 ? "Three" : "A few"} places to start:`,
    ...start,
    `Found a stale command or a wrong number? Reply to this email, or open an issue: ${o.book.source}`,
  ];
  const foot = `${footLine(o.book)} No more email about this book: ${unsub}`;
  return {
    to: o.to,
    subject: `Where to start with ${o.book.title}`,
    text: [...paras, "", foot, promo.text].filter(Boolean).join("\n\n"),
    html: wrap(paras, foot, promo.html),
    headers: unsubHeaders(unsub),
  };
}

export function inviteMail(o: { to: string; inviter: string; book: Book; site: string; suppressToken: string }): BookMail {
  const [local, domain] = o.inviter.split("@");
  const who = `${local} at ${domain}`;
  const page = `${bookLanding(o.book, o.site)}?ref=team`;
  const stop = `${o.site}/api/v1/books/suppress?t=${encodeURIComponent(o.suppressToken)}`;
  const paras = [
    `${who} shared a free book with you: "${o.book.title}: ${o.book.subtitle}".`,
    `${o.book.description}`,
    `Get it here (free, you enter your own email): ${page}`,
    `This is the only email you will get about it. You are not on any list.`,
  ];
  const foot = `Sent by c0mpute.com${o.book.brand ? ` for ${o.book.brand}` : ""} because ${o.inviter} entered your address. I don't want these: ${stop}`;
  return {
    to: o.to,
    subject: `${who} shared "${o.book.title}" with you`,
    text: [...paras, "", foot].join("\n\n"),
    html: wrap(paras, foot),
    headers: unsubHeaders(stop),
  };
}
