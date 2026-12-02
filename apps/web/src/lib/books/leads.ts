// Book leads and team invites, on the site's own SQLite (cloudSql), via the
// lead store in @profullstack/gated-digital-assets. The table and token names
// are the ones this site has always used (book_*, c0b_/c0u_/c0s_), so the
// live data carries over unchanged.
//
// What we keep about a reader: the address, which book, when and on which
// page they asked, consent (and its wording version), whether they want news,
// when they confirmed, how many downloads, when they unsubscribed. No IP, no
// name, no fingerprint. Tokens are stored only as SHA-256.
//
// No "server-only" import: tests load it with an in-memory database.

import { cleanSource, createLeadStore, LINK_TTL_MS, RESEND_GAP_MS, MAX_SENDS_PER_ADDRESS_PER_DAY, type Lead as AssetLead } from "@profullstack/gated-digital-assets";
import type { Sql } from "../chat/store";

export { cleanSource, LINK_TTL_MS, RESEND_GAP_MS, MAX_SENDS_PER_ADDRESS_PER_DAY };
export const CONSENT_VERSION = "2026-11-30";

/** What a notify-me sign-up may ask about. */
export const NOTIFY_TOPICS = ["rent-mac"] as const;
export type NotifyTopic = (typeof NOTIFY_TOPICS)[number];
export const isNotifyTopic = (t: unknown): t is NotifyTopic => typeof t === "string" && (NOTIFY_TOPICS as readonly string[]).includes(t);
export type { NotifyLead } from "@profullstack/gated-digital-assets";

export type Lead = Omit<AssetLead, "asset"> & { book: string };
const asBookLead = (l: AssetLead): Lead => {
  const { asset, ...rest } = l;
  return { ...rest, book: asset };
};

export function createBookStore(sql: Sql, now: () => number = Date.now) {
  const s = createLeadStore(sql, {
    prefix: "book",
    assetColumn: "book",
    tokenPrefix: "c0",
    consentVersion: CONSENT_VERSION,
    notifyTopics: [...NOTIFY_TOPICS],
    now,
  });
  return {
    ...s,
    request: (input: { email: string; book: string; source: string; updates: boolean }) => s.request(input),
    openLink: async (book: string, t: string) => {
      const l = await s.openLink(book, t);
      return l ? asBookLead(l) : null;
    },
    download: async (book: string, t: string) => {
      const l = await s.download(book, t);
      return l ? asBookLead(l) : null;
    },
    leads: async (book?: string) => (await s.leads(book)).map(asBookLead),
    notifyMe: (input: { email: string; topic: NotifyTopic; source: string }) => s.notifyMe(input),
  };
}

export type BookStore = ReturnType<typeof createBookStore>;
