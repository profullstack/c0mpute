// Team invites for a book: a reader who confirmed their own address can send
// the landing page to colleagues on the SAME email domain. The rules live here,
// free of I/O, so they are tested directly (invites.test.ts).
//
// Guardrails (deliverability: a fleet box was on Spamhaus before):
// - only after the inviter's own address is confirmed (they opened the link);
// - same domain as the inviter, and never a freemail domain;
// - one invite per address, ever; never added to a list, no follow-ups;
// - an "I don't want these" link that suppresses future invites to that address;
// - caps per inviter, per domain and globally per UTC day.

export const INVITE_CAPS = {
  perInviterPerDay: 20,
  perDomainPerDay: 50,
  globalPerDay: 300,
  /** Addresses one request may name (the rest are reported as skipped). */
  perRequest: 50,
} as const;

/** Freemail and consumer mailbox domains: anyone can sign up there, so "same domain" proves nothing. */
export const FREEMAIL = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "hotmail.co.uk", "live.com", "msn.com",
  "yahoo.com", "yahoo.co.uk", "yahoo.co.jp", "ymail.com", "rocketmail.com", "aol.com",
  "icloud.com", "me.com", "mac.com", "proton.me", "protonmail.com", "pm.me", "tutanota.com", "tuta.io",
  "gmx.com", "gmx.net", "gmx.de", "web.de", "mail.com", "zoho.com", "yandex.com", "yandex.ru", "mail.ru",
  "qq.com", "163.com", "126.com", "fastmail.com", "hey.com", "duck.com", "mailbox.org", "posteo.de",
  "hushmail.com", "inbox.com", "comcast.net", "verizon.net", "att.net", "sbcglobal.net",
]);

const EMAIL_RE = /^[^\s@<>"',;()]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
export const validEmail = (e: string) => e.length <= 254 && EMAIL_RE.test(e);
export const normEmail = (e: string) => e.trim().toLowerCase();
export const domainOf = (e: string) => normEmail(e).split("@")[1] ?? "";
export const isFreemail = (domain: string) => FREEMAIL.has(domain.toLowerCase());

/** Split a pasted list (commas, semicolons, spaces, newlines, "Name <a@b>" forms) into unique lowercase addresses. */
export function parseEmailList(raw: string | string[]): string[] {
  const text = Array.isArray(raw) ? raw.join("\n") : raw;
  const out: string[] = [];
  for (let tok of text.split(/[\s,;]+/)) {
    tok = tok.replace(/^[<("']+|[>)"'.]+$/g, "").replace(/^mailto:/i, "");
    if (!tok.includes("@")) continue;
    const e = normEmail(tok);
    if (!out.includes(e)) out.push(e);
  }
  return out;
}

export type SkipReason = "invalid" | "yourself" | "other_domain" | "freemail" | "suppressed" | "already_invited" | "already_has_it" | "cap_inviter" | "cap_domain" | "cap_global" | "too_many";

export const SKIP_TEXT: Record<SkipReason, string> = {
  invalid: "not a valid address",
  yourself: "that is you",
  other_domain: "not on your email domain",
  freemail: "personal mailbox domains cannot invite",
  suppressed: "asked not to get invites",
  already_invited: "already invited",
  already_has_it: "already has the book",
  cap_inviter: "daily invite limit reached (20 a day)",
  cap_domain: "daily limit for this domain reached",
  cap_global: "the site's daily invite limit is reached, try tomorrow",
  too_many: "too many addresses in one go",
};

export type InviteContext = {
  inviter: string;
  /** Addresses that asked for no invites. */
  suppressed: Set<string>;
  /** Addresses invited before (by anyone). */
  invited: Set<string>;
  /** Addresses that already requested the book themselves. */
  leads: Set<string>;
  sentTodayByInviter: number;
  sentTodayToDomain: number;
  sentTodayGlobal: number;
};

/** Decide, address by address, who gets an invite and why the rest are skipped. */
export function planInvites(addresses: string[], ctx: InviteContext): { send: string[]; skipped: { email: string; reason: SkipReason }[] } {
  const inviter = normEmail(ctx.inviter);
  const domain = domainOf(inviter);
  const send: string[] = [];
  const skipped: { email: string; reason: SkipReason }[] = [];
  let byInviter = ctx.sentTodayByInviter;
  let toDomain = ctx.sentTodayToDomain;
  let global = ctx.sentTodayGlobal;
  addresses.forEach((raw, i) => {
    const email = normEmail(raw);
    const skip = (reason: SkipReason) => skipped.push({ email, reason });
    if (i >= INVITE_CAPS.perRequest) return skip("too_many");
    if (!validEmail(email)) return skip("invalid");
    if (email === inviter) return skip("yourself");
    if (isFreemail(domain)) return skip("freemail");
    if (domainOf(email) !== domain) return skip("other_domain");
    if (ctx.suppressed.has(email)) return skip("suppressed");
    if (ctx.leads.has(email)) return skip("already_has_it");
    if (ctx.invited.has(email) || send.includes(email)) return skip("already_invited");
    if (global >= INVITE_CAPS.globalPerDay) return skip("cap_global");
    if (byInviter >= INVITE_CAPS.perInviterPerDay) return skip("cap_inviter");
    if (toDomain >= INVITE_CAPS.perDomainPerDay) return skip("cap_domain");
    send.push(email);
    byInviter++;
    toDomain++;
    global++;
  });
  return { send, skipped };
}
