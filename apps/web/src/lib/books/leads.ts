// Book leads and team invites, on the site's own SQLite (cloudSql).
//
// What we keep about a reader, and nothing more: the address, which book, when
// and on which page they asked (source), that they ticked consent (and the
// consent wording version), whether they also want news, when they confirmed by
// opening the emailed link, how many times they downloaded, and when they
// unsubscribed. No IP, no name, no fingerprint.
//
// Tokens are random and stored only as SHA-256: the download link (c0b_, 7
// days, replaced by each new request), the unsubscribe link (c0u_, for good)
// and each invite's "I don't want these" link (c0s_).
//
// No "server-only" import: tests load it with an in-memory database.

import { createHash, randomBytes } from "node:crypto";
import type { Sql } from "../chat/store";
import { domainOf, normEmail } from "./invites";

export const LINK_TTL_MS = 7 * 86_400_000;
/** A second email to the same address within this window is not sent (someone hammering the form with a stranger's address). */
export const RESEND_GAP_MS = 2 * 60_000;
export const MAX_SENDS_PER_ADDRESS_PER_DAY = 5;
export const CONSENT_VERSION = "2026-11-30";

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS book_leads (
     email           TEXT NOT NULL,
     book            TEXT NOT NULL,
     first_source    TEXT NOT NULL DEFAULT '',
     last_source     TEXT NOT NULL DEFAULT '',
     sources         TEXT NOT NULL DEFAULT '',
     consent_at      TEXT NOT NULL,
     consent_version TEXT NOT NULL,
     updates         INTEGER NOT NULL DEFAULT 0,
     confirmed_at    TEXT,
     link_hash       TEXT,
     link_expires    TEXT,
     unsub_hash      TEXT NOT NULL DEFAULT '',
     unsubscribed_at TEXT,
     invited_by      TEXT,
     downloads       INTEGER NOT NULL DEFAULT 0,
     welcomed_at     TEXT,
     sends_day       TEXT NOT NULL DEFAULT '',
     sends_today     INTEGER NOT NULL DEFAULT 0,
     last_send_at    TEXT,
     created_at      TEXT NOT NULL,
     PRIMARY KEY (email, book)
   )`,
  `CREATE INDEX IF NOT EXISTS idx_book_leads_link ON book_leads(link_hash)`,
  `CREATE TABLE IF NOT EXISTS book_unsub (
     hash  TEXT PRIMARY KEY,
     email TEXT NOT NULL,
     at    TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS book_invites (
     invitee       TEXT PRIMARY KEY,
     book          TEXT NOT NULL,
     inviter       TEXT NOT NULL,
     domain        TEXT NOT NULL,
     sent_at       TEXT NOT NULL,
     day           TEXT NOT NULL,
     ok            INTEGER NOT NULL DEFAULT 0,
     error         TEXT,
     suppress_hash TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS idx_book_invites_inviter ON book_invites(inviter, day)`,
  `CREATE INDEX IF NOT EXISTS idx_book_invites_domain ON book_invites(domain, day)`,
  `CREATE INDEX IF NOT EXISTS idx_book_invites_day ON book_invites(day)`,
  `CREATE INDEX IF NOT EXISTS idx_book_invites_suppress ON book_invites(suppress_hash)`,
  `CREATE TABLE IF NOT EXISTS book_invite_suppress (
     email TEXT PRIMARY KEY,
     at    TEXT NOT NULL
   )`,
  // "Tell me when it is available" sign-ups (rent-a-mac today). One row per
  // address and topic; no email goes out until the thing exists.
  `CREATE TABLE IF NOT EXISTS notify_leads (
     email           TEXT NOT NULL,
     topic           TEXT NOT NULL,
     source          TEXT NOT NULL DEFAULT '',
     consent_at      TEXT NOT NULL,
     consent_version TEXT NOT NULL,
     notified_at     TEXT,
     created_at      TEXT NOT NULL,
     PRIMARY KEY (email, topic)
   )`,
];

/** What a notify-me sign-up may ask about. */
export const NOTIFY_TOPICS = ["rent-mac"] as const;
export type NotifyTopic = (typeof NOTIFY_TOPICS)[number];
export const isNotifyTopic = (t: unknown): t is NotifyTopic => typeof t === "string" && (NOTIFY_TOPICS as readonly string[]).includes(t);
export type NotifyLead = { email: string; topic: string; source: string; consent_at: string; notified_at: string | null; created_at: string };

const sha = (t: string) => createHash("sha256").update(t).digest("hex");
const token = (prefix: string) => prefix + randomBytes(24).toString("base64url");
/** Page names a capture point may report; anything else is stored as "other". */
export const cleanSource = (s: unknown) => (typeof s === "string" && /^[a-z0-9/_:.-]{1,48}$/i.test(s) ? s.toLowerCase() : "other");

export type Lead = {
  email: string;
  book: string;
  first_source: string;
  last_source: string;
  updates: boolean;
  confirmed_at: string | null;
  unsubscribed_at: string | null;
  downloads: number;
  created_at: string;
};

const asLead = (r: Record<string, unknown>): Lead => ({
  email: String(r.email),
  book: String(r.book),
  first_source: String(r.first_source ?? ""),
  last_source: String(r.last_source ?? ""),
  updates: Number(r.updates) === 1,
  confirmed_at: (r.confirmed_at as string) ?? null,
  unsubscribed_at: (r.unsubscribed_at as string) ?? null,
  downloads: Number(r.downloads ?? 0),
  created_at: String(r.created_at),
});

export function createBookStore(sql: Sql, now: () => number = Date.now) {
  let ready: Promise<void> | null = null;
  const init = () =>
    (ready ??= (async () => {
      for (const q of SCHEMA) await sql.run(q);
    })().catch((e) => {
      ready = null;
      throw e;
    }));
  const iso = (ms = now()) => new Date(ms).toISOString();
  const day = () => iso().slice(0, 10);

  async function mintUnsub(email: string): Promise<string> {
    const u = token("c0u_");
    await sql.run(`INSERT INTO book_unsub (hash, email, at) VALUES (?, ?, ?)`, [sha(u), email, iso()]);
    return u;
  }

  async function byLink(book: string, t: string) {
    if (!t.startsWith("c0b_")) return null;
    const r = (await sql.all(`SELECT * FROM book_leads WHERE link_hash = ? AND book = ?`, [sha(t), book]))[0];
    if (!r || !r.link_expires || Date.parse(String(r.link_expires)) < now()) return null;
    return r;
  }

  return {
    init,

    /**
     * Record a request (consent given) and mint a fresh download link to email.
     * `send: false` means the address was emailed moments ago or too often today:
     * the caller answers the same "check your inbox" and sends nothing.
     */
    async request(input: { email: string; book: string; source: string; updates: boolean }): Promise<{ token: string | null; unsubToken: string | null; send: boolean; isNew: boolean }> {
      await init();
      const email = normEmail(input.email);
      const source = cleanSource(input.source);
      const have = (await sql.all(`SELECT * FROM book_leads WHERE email = ? AND book = ?`, [email, input.book]))[0];
      const today = day();
      if (have) {
        const sendsToday = String(have.sends_day) === today ? Number(have.sends_today) : 0;
        const last = have.last_send_at ? Date.parse(String(have.last_send_at)) : 0;
        const sources = String(have.sources || "").split(",").filter(Boolean);
        if (!sources.includes(source)) sources.push(source);
        await sql.run(`UPDATE book_leads SET last_source = ?, sources = ?, updates = MAX(updates, ?), consent_at = ?, consent_version = ? WHERE email = ? AND book = ?`, [
          source,
          sources.slice(-20).join(","),
          input.updates ? 1 : 0,
          iso(),
          CONSENT_VERSION,
          email,
          input.book,
        ]);
        if (now() - last < RESEND_GAP_MS || sendsToday >= MAX_SENDS_PER_ADDRESS_PER_DAY) return { token: null, unsubToken: null, send: false, isNew: false };
        const t = token("c0b_");
        const u = await mintUnsub(email);
        await sql.run(
          `UPDATE book_leads SET link_hash = ?, link_expires = ?, sends_day = ?, sends_today = ?, last_send_at = ? WHERE email = ? AND book = ?`,
          [sha(t), iso(now() + LINK_TTL_MS), today, sendsToday + 1, iso(), email, input.book],
        );
        return { token: t, unsubToken: u, send: true, isNew: false };
      }
      const t = token("c0b_");
      const u = await mintUnsub(email);
      const invitedBy = (await sql.all(`SELECT inviter FROM book_invites WHERE invitee = ?`, [email]))[0]?.inviter ?? null;
      await sql.run(
        `INSERT OR IGNORE INTO book_leads (email, book, first_source, last_source, sources, consent_at, consent_version, updates, link_hash, link_expires, unsub_hash, invited_by, sends_day, sends_today, last_send_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, 1, ?, ?)`,
        [email, input.book, source, source, source, iso(), CONSENT_VERSION, input.updates ? 1 : 0, sha(t), iso(now() + LINK_TTL_MS), invitedBy, today, iso(), iso()],
      );
      return { token: t, unsubToken: u, send: true, isNew: true };
    },

    /** Open the emailed link: confirms the address (double opt-in) and returns the lead, or null if the link is bad or expired. */
    async openLink(book: string, t: string): Promise<Lead | null> {
      await init();
      const r = await byLink(book, t);
      if (!r) return null;
      if (!r.confirmed_at) await sql.run(`UPDATE book_leads SET confirmed_at = ? WHERE email = ? AND book = ?`, [iso(), r.email, book]);
      return asLead({ ...r, confirmed_at: r.confirmed_at ?? iso() });
    },

    /**
     * The first time a confirmed reader opens their link: a fresh unsubscribe
     * token for the welcome note, or null when it was already sent.
     */
    async claimWelcome(email: string, book: string): Promise<string | null> {
      await init();
      const r = (await sql.all(`SELECT welcomed_at FROM book_leads WHERE email = ? AND book = ?`, [normEmail(email), book]))[0];
      if (!r || r.welcomed_at) return null;
      await sql.run(`UPDATE book_leads SET welcomed_at = ? WHERE email = ? AND book = ? AND welcomed_at IS NULL`, [iso(), normEmail(email), book]);
      return mintUnsub(normEmail(email));
    },

    /** A file download with a valid link: counted. */
    async download(book: string, t: string): Promise<Lead | null> {
      await init();
      const r = await byLink(book, t);
      if (!r) return null;
      await sql.run(`UPDATE book_leads SET downloads = downloads + 1, confirmed_at = COALESCE(confirmed_at, ?) WHERE email = ? AND book = ?`, [iso(), r.email, book]);
      return asLead(r);
    },

    /** The unsubscribe link: no more news about this book, ever. */
    async unsubscribe(t: string): Promise<string | null> {
      await init();
      if (!t.startsWith("c0u_")) return null;
      const r = (await sql.all(`SELECT email FROM book_unsub WHERE hash = ?`, [sha(t)]))[0];
      if (!r) return null;
      await sql.run(`UPDATE book_leads SET updates = 0, unsubscribed_at = COALESCE(unsubscribed_at, ?) WHERE email = ?`, [iso(), r.email]);
      return String(r.email);
    },

    // ── invites ───────────────────────────────────────────────────────────────

    async inviteContext(inviter: string, addresses: string[]) {
      await init();
      const d = day();
      const dom = domainOf(inviter);
      const list = addresses.map(normEmail);
      const marks = list.map(() => "?").join(",") || "''";
      const [sup, inv, leads, a, b, c] = await Promise.all([
        sql.all(`SELECT email FROM book_invite_suppress WHERE email IN (${marks})`, list),
        sql.all(`SELECT invitee FROM book_invites WHERE invitee IN (${marks})`, list),
        sql.all(`SELECT DISTINCT email FROM book_leads WHERE email IN (${marks})`, list),
        sql.all(`SELECT COUNT(*) AS n FROM book_invites WHERE inviter = ? AND day = ?`, [normEmail(inviter), d]),
        sql.all(`SELECT COUNT(*) AS n FROM book_invites WHERE domain = ? AND day = ?`, [dom, d]),
        sql.all(`SELECT COUNT(*) AS n FROM book_invites WHERE day = ?`, [d]),
      ]);
      return {
        inviter: normEmail(inviter),
        suppressed: new Set(sup.map((r) => String(r.email))),
        invited: new Set(inv.map((r) => String(r.invitee))),
        leads: new Set(leads.map((r) => String(r.email))),
        sentTodayByInviter: Number(a[0]?.n ?? 0),
        sentTodayToDomain: Number(b[0]?.n ?? 0),
        sentTodayGlobal: Number(c[0]?.n ?? 0),
      };
    },

    /** Claim one invite row before sending (the primary key makes it once per address, ever). Returns the suppression token, or null if already invited. */
    async claimInvite(book: string, inviter: string, invitee: string): Promise<string | null> {
      await init();
      const s = token("c0s_");
      const before = (await sql.all(`SELECT invitee FROM book_invites WHERE invitee = ?`, [normEmail(invitee)]))[0];
      if (before) return null;
      await sql.run(`INSERT OR IGNORE INTO book_invites (invitee, book, inviter, domain, sent_at, day, ok, suppress_hash) VALUES (?, ?, ?, ?, ?, ?, 0, ?)`, [
        normEmail(invitee),
        book,
        normEmail(inviter),
        domainOf(invitee),
        iso(),
        day(),
        sha(s),
      ]);
      const mine = (await sql.all(`SELECT suppress_hash FROM book_invites WHERE invitee = ?`, [normEmail(invitee)]))[0];
      return mine?.suppress_hash === sha(s) ? s : null;
    },

    async inviteResult(invitee: string, ok: boolean, error?: string) {
      await init();
      await sql.run(`UPDATE book_invites SET ok = ?, error = ? WHERE invitee = ?`, [ok ? 1 : 0, error ? error.slice(0, 300) : null, normEmail(invitee)]);
    },

    /** How many teammates this reader has invited (sent), for the thank-you page. */
    async invitedCount(inviter: string): Promise<number> {
      await init();
      return Number((await sql.all(`SELECT COUNT(*) AS n FROM book_invites WHERE inviter = ? AND ok = 1`, [normEmail(inviter)]))[0]?.n ?? 0);
    },

    /** "I don't want these": no invite to this address again, from anyone. */
    async suppress(t: string): Promise<string | null> {
      await init();
      if (!t.startsWith("c0s_")) return null;
      const r = (await sql.all(`SELECT invitee FROM book_invites WHERE suppress_hash = ?`, [sha(t)]))[0];
      if (!r) return null;
      await sql.run(`INSERT OR IGNORE INTO book_invite_suppress (email, at) VALUES (?, ?)`, [r.invitee, iso()]);
      return String(r.invitee);
    },

    // ── admin ────────────────────────────────────────────────────────────────

    async leads(book?: string): Promise<Lead[]> {
      await init();
      const rows = book
        ? await sql.all(`SELECT * FROM book_leads WHERE book = ? ORDER BY created_at DESC`, [book])
        : await sql.all(`SELECT * FROM book_leads ORDER BY created_at DESC`);
      return rows.map(asLead);
    },

    /** A notify-me sign-up (consent given). Repeats keep the first sign-up. True when it is new. */
    async notifyMe(input: { email: string; topic: NotifyTopic; source: string }): Promise<boolean> {
      await init();
      const email = normEmail(input.email);
      const had = await sql.all(`SELECT 1 FROM notify_leads WHERE email = ? AND topic = ?`, [email, input.topic]);
      if (had.length) return false;
      const t = iso();
      await sql.run(`INSERT INTO notify_leads (email, topic, source, consent_at, consent_version, created_at) VALUES (?, ?, ?, ?, ?, ?)`, [email, input.topic, cleanSource(input.source), t, CONSENT_VERSION, t]);
      return true;
    },

    async notifyLeads(topic?: string): Promise<NotifyLead[]> {
      await init();
      const rows = topic ? await sql.all(`SELECT * FROM notify_leads WHERE topic = ? ORDER BY created_at`, [topic]) : await sql.all(`SELECT * FROM notify_leads ORDER BY created_at`);
      return rows.map((r) => ({ email: String(r.email), topic: String(r.topic), source: String(r.source ?? ""), consent_at: String(r.consent_at), notified_at: (r.notified_at as string) ?? null, created_at: String(r.created_at) }));
    },

    async invites(limit = 500) {
      await init();
      return sql.all(`SELECT invitee, book, inviter, domain, sent_at, ok, error FROM book_invites ORDER BY sent_at DESC LIMIT ?`, [limit]);
    },
  };
}

export type BookStore = ReturnType<typeof createBookStore>;
