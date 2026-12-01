// A light bot gate for the book forms: a hidden honeypot field plus a
// proof-of-render token. The page that shows a form mints `ts.sig` (HMAC of
// the time it rendered); a submit must carry it, at least MIN_FILL_MS after it
// and no later than MAX_AGE_MS. Bots that post straight to the API never saw a
// page and get the same quiet "check your inbox" a person does, with nothing
// sent. Rate limits per IP and per address sit on top (routes, store).

import { createHmac, timingSafeEqual } from "node:crypto";

export const MIN_FILL_MS = 1_500;
export const MAX_AGE_MS = 6 * 3_600_000;
export const HONEYPOT_FIELD = "company_website";

const env = (n: string) => (process.env as Record<string, string | undefined>)[n] ?? "";
/** The site's existing secrets; the gate is off (always passes) only when none is set, as in local dev. */
const secret = () => env("BOOK_FORM_SECRET") || env("C0MPUTE_PLUGIN_KEY") || env("RESEND_API_KEY");
const sign = (key: string, ts: string) => createHmac("sha256", `c0mpute-book-form:${key}`).update(ts).digest("base64url");

export function renderToken(now = Date.now(), key = secret()): string {
  const ts = String(now);
  return key ? `${ts}.${sign(key, ts)}` : `${ts}.dev`;
}

export type GuardVerdict = "ok" | "bot" | "stale";

export function checkForm(fields: Record<string, unknown>, now = Date.now(), key = secret()): GuardVerdict {
  const trap = fields[HONEYPOT_FIELD];
  if (typeof trap === "string" && trap.trim()) return "bot";
  if (!key) return "ok";
  const t = typeof fields.form_token === "string" ? fields.form_token : "";
  const [ts, sig] = t.split(".");
  if (!ts || !sig) return "bot";
  const want = Buffer.from(sign(key, ts));
  const got = Buffer.from(sig);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return "bot";
  const age = now - Number(ts);
  if (!(age >= MIN_FILL_MS)) return "bot";
  if (age > MAX_AGE_MS) return "stale";
  return "ok";
}
