import "server-only";
// Wiring for the book gate: the store on the site's database, mail through
// Resend (hello@c0mpute.com, the sender every c0mpute email uses), and the
// gated files from apps/web/content/books/.

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { cloudSql, env, siteUrl } from "../chat/server";
import type { Book, BookFormat } from "./catalog";
import { createBookStore, type BookStore } from "./leads";
import type { BookMail, BookMailer } from "./mail";

let _store: BookStore | null = null;
export const bookStore = () => (_store ??= createBookStore(cloudSql));
export const bookSite = () => siteUrl();

const resend: BookMailer = async (m: BookMail) => {
  const key = env("RESEND_API_KEY");
  if (!key) throw new Error("RESEND_API_KEY not set");
  const addr = env("EMAIL_FROM") || "hello@c0mpute.com";
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({
      from: `${env("EMAIL_FROM_NAME") || "c0mpute"} <${addr}>`,
      to: [m.to],
      subject: m.subject,
      text: m.text,
      html: m.html,
      reply_to: addr,
      ...(m.headers ? { headers: m.headers } : {}),
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`resend HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
};

let mailer: BookMailer = resend;
export const bookMailer = () => mailer;
/** Tests swap the mailer. */
export function setBookMailer(m: BookMailer | null) {
  mailer = m ?? resend;
}
export const mailConfigured = () => !!env("RESEND_API_KEY");

/** The file, read at request time (the runtime image carries the whole tree). */
export function readBookFile(book: Book, format: BookFormat) {
  return readFile(join(process.cwd(), "content/books", `${book.slug}.${format}`));
}
