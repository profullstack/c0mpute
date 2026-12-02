import "server-only";
// Wiring for the book gate: the store on the site's database, mail through
// Resend (hello@c0mpute.com, the sender every c0mpute email uses), the owner
// notice on every new request, and the gated files from apps/web/content/books/.

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createOwnerNotifier, createResendMailer } from "@profullstack/gated-digital-assets";
import { cloudSql, env, siteUrl } from "../chat/server";
import type { Book, BookFormat } from "./catalog";
import { createBookStore, type BookStore } from "./leads";
import type { BookMail, BookMailer } from "./mail";

let _store: BookStore | null = null;
export const bookStore = () => (_store ??= createBookStore(cloudSql));
export const bookSite = () => siteUrl();

let _send: ReturnType<typeof createResendMailer> | null = null;
const resend: BookMailer = async (m: BookMail) => {
  _send ??= createResendMailer({ apiKey: () => env("RESEND_API_KEY") ?? "", from: env("EMAIL_FROM") || "hello@c0mpute.com", fromName: env("EMAIL_FROM_NAME") || "c0mpute" });
  await _send(m);
};

let mailer: BookMailer = resend;
export const bookMailer = () => mailer;
/** Tests swap the mailer. */
export function setBookMailer(m: BookMailer | null) {
  mailer = m ?? resend;
}
export const mailConfigured = () => !!env("RESEND_API_KEY");

/**
 * Who hears about new book requests: BOOK_NOTIFY_TO (comma separated), else
 * TO_EMAIL, else the default inbox. "off" turns notices off.
 */
export const bookNotifyTo = () => {
  const v = env("BOOK_NOTIFY_TO") || env("TO_EMAIL") || "anthony@profullstack.com";
  return v === "off" ? "" : v;
};

/** "New subscriber: <book> (<email>)" to the owner. Best effort: never blocks or fails the reader's request. */
export const notifyOwner = (r: { book: Book; email: string; isNew: boolean; source: string; updates: boolean }) =>
  createOwnerNotifier({ to: bookNotifyTo(), send: (m) => bookMailer()(m), site: bookSite() })({ asset: r.book, email: r.email, isNew: r.isNew, source: r.source, updates: r.updates });

/** The file, read at request time (the runtime image carries the whole tree). */
export function readBookFile(book: Book, format: BookFormat) {
  return readFile(join(process.cwd(), "content/books", `${book.slug}.${format}`));
}
