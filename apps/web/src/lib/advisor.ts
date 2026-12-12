// Agentic Advisors (commands/*.md with `pack: finance`, `marketing` or `creator`):
// links and copy shared by the landing pages (/advisor/<pack>), the /advisors
// index, shared chats and docs.
// Referral handles ride the EXISTING c0mpute referral program (/r/<code>,
// `c0mpute worker register --ref`); there is no second commission system.
// A paid code in ?ref= is kept as the visitor's first touch (lib/referral-cookie.ts)
// and earns its owner a share of the house fee on what they spend.
import { sanitizeRef } from "./nodes-core";

/** Profullstack's own handle: the default when a link has none. */
export const DEFAULT_REF = "profullstack";

export const ADVISOR_PATH = "/advisor/finance";

/** The advisors: one pack of prompt commands each, with a landing page at `path`. */
export const ADVISORS = [
  {
    pack: "finance",
    title: "Agentic Advisor: Finance",
    path: "/advisor/finance",
    desc: "Cash flow, runway, P&L, spend and forecasts from your own Mercury, CoinPay or QuickBooks data, or a CSV you paste.",
    verb: "Analyzed",
  },
  {
    pack: "marketing",
    title: "Agentic Advisor: Marketing",
    path: "/advisor/marketing",
    desc: "Positioning, campaign plans, social posts, search advice, email sequences, funnel numbers and competitor comparisons for your product.",
    verb: "Drafted",
  },
  {
    pack: "creator",
    title: "Agentic Advisor: Creator",
    path: "/advisor/creator",
    desc: "Vertical shorts from a long video's transcript, photo carousels, SEO articles, site audits, AI-tell checks and replies in your own voice.",
    verb: "Drafted",
  },
] as const;

export type AdvisorPack = (typeof ADVISORS)[number]["pack"];

export const advisorFor = (pack?: string | null) => ADVISORS.find((a) => a.pack === pack);

const site = () => (process.env.C0MPUTE_SITE_URL || "https://c0mpute.com").replace(/\/$/, "");

/** https://c0mpute.com/advisor/<pack>?ref=<handle> (finance when no pack is given) */
export function advisorLink(ref?: string | null, pack: AdvisorPack = "finance"): string {
  return `${site()}${advisorFor(pack)?.path ?? ADVISOR_PATH}?ref=${sanitizeRef(ref) ?? DEFAULT_REF}`;
}

/** https://c0mpute.com/r/<handle>: the referral landing every handle already has. */
export function referralLink(ref?: string | null): string {
  return `${site()}/r/${sanitizeRef(ref) ?? DEFAULT_REF}`;
}
