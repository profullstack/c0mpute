// The book emails, from @profullstack/gated-digital-assets, sent through the
// site's mailer (Resend, from hello@c0mpute.com) with List-Unsubscribe headers.
//
// - The download link doubles as the address confirmation (double opt-in), so
//   it stays clean: no cross-promo block (house rule for confirmations).
// - The welcome note after the first confirmed download carries the network
//   cross-promo block, like every other c0mpute transactional email.
// - A team invite is one plain message naming the inviter. Never a list.
// - The owner notice ("New subscriber: ...") goes to BOOK_NOTIFY_TO (see server.ts).

import { createMailTemplates, type Mail } from "@profullstack/gated-digital-assets";
import { promoBlock } from "@profullstack/cross-promo";
import { BOOK_FORMATS, bookPath, type Book } from "./catalog";

export type BookMail = Mail;
export type BookMailer = (m: BookMail) => Promise<void>;

const t = createMailTemplates({
  publisher: "c0mpute, the open compute network.",
  senderHost: "c0mpute.com",
  formats: BOOK_FORMATS,
  linkDays: 7,
  // The landing page is /book for the node handbook (downloads stay at /books/<slug>/download).
  paths: { landing: (a) => bookPath(a) },
  defaultStart: (site) => [
    `Install a node on a machine you already own: curl -fsSL https://c0mpute.com/install.sh | sh`,
    `See what operators actually earned, and what a rented GPU must sell to pay back: ${site}/estimates`,
    `Watch your nodes, earnings and payouts: ${site}/dashboard/nodes`,
  ],
  promo: ({ to }) => promoBlock({ site: "c0mpute.com", audience: ["developers", "makers"], seed: to }),
});

/** "PDF, EPUB or HTML" for the formats this book has. */
export const formatList = (b: Book) => t.formatList(b);
/** Where the book's landing page lives: the brand site when it has one. */
export const bookLanding = (b: Book, site: string) => t.landing(b, site);

export const downloadMail = (o: { to: string; book: Book; site: string; token: string; unsubToken: string }): BookMail => t.downloadMail(o);
export const welcomeMail = (o: { to: string; book: Book; site: string; unsubToken: string | null }): Promise<BookMail> => t.welcomeMail(o);
export const inviteMail = (o: { to: string; inviter: string; book: Book; site: string; suppressToken: string }): BookMail => t.inviteMail(o);
