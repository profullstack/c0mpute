// The bot gate for the book forms, from @profullstack/gated-digital-assets: a
// hidden honeypot plus a proof-of-render token (`ts.sig`). Bots that post
// straight to the API get the same quiet "check your inbox" with nothing sent.

import { createFormGuard, HONEYPOT_FIELD, MAX_AGE_MS, MIN_FILL_MS } from "@profullstack/gated-digital-assets";

export { HONEYPOT_FIELD, MAX_AGE_MS, MIN_FILL_MS };
export type GuardVerdict = "ok" | "bot" | "stale";

const env = (n: string) => (process.env as Record<string, string | undefined>)[n] ?? "";
/** The site's existing secrets; the gate is off (always passes) only when none is set, as in local dev. */
const secret = () => env("BOOK_FORM_SECRET") || env("C0MPUTE_PLUGIN_KEY") || env("RESEND_API_KEY");
const guard = createFormGuard({ secret, namespace: "c0mpute-book-form", honeypotField: HONEYPOT_FIELD });

export const renderToken = (now = Date.now(), key = secret()): string => guard.renderToken(now, key);
export const checkForm = (fields: Record<string, unknown>, now = Date.now(), key = secret()): GuardVerdict => guard.check(fields, now, key);
