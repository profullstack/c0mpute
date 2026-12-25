// What this account's machines are doing on outside marketplaces right now,
// from the reports their Auto Earn daemons push (lib/auto-earn/reports).

import type { Decision, NodeReport } from "../auto-earn/reports";

export type OfferState = "for_sale" | "sold" | "checking" | "withdrawing" | "practice";

export interface TradingRow {
  node: string;
  label: string | null;
  market: string;
  resource: string;
  state: OfferState;
  /** Asking price, $ per hour. */
  ask_usd: number | null;
  since: number | null;
}
export interface TradingEvent {
  id: string;
  at: number;
  node: string;
  label: string | null;
  text: string;
  tone: "good" | "bad" | "plain";
}
export interface Trading {
  /** Machines trading for real, and machines only practising. */
  live: number;
  practice: number;
  /** Machines whose last report is too old to trust. */
  silent: number;
  offers: TradingRow[];
  /** Money from outside markets over 30 days: arrived, and still on its way. */
  earned_30d_usd: number;
  coming_30d_usd: number;
  events: TradingEvent[];
}

export const REPORT_STALE_S = 300;
const STATES = new Set<OfferState>(["for_sale", "sold", "checking", "withdrawing"]);

const EVENTS: Record<string, { text: string; tone: TradingEvent["tone"] }> = {
  export_published: { text: "put up for sale", tone: "good" },
  export_awarded: { text: "sold: a buyer took it", tone: "good" },
  export_released: { text: "the buyer finished; free again", tone: "plain" },
  export_repriced: { text: "price changed", tone: "plain" },
  export_withdrawn: { text: "taken off sale", tone: "plain" },
  export_gone: { text: "no longer on sale", tone: "bad" },
  late_award: { text: "sold just as it was coming off sale", tone: "good" },
  payout_reconciled: { text: "paid", tone: "good" },
  payout_unreconciled: { text: "a payment that matches no sale", tone: "bad" },
  publish_failed: { text: "could not be put up for sale", tone: "bad" },
  publish_refused: { text: "could not be put up for sale", tone: "bad" },
  publish_uncertain: { text: "no answer from the market; checking", tone: "bad" },
  reprice_failed: { text: "price change failed", tone: "bad" },
  market_failed: { text: "market not reachable", tone: "bad" },
  market_resumed: { text: "market is back", tone: "good" },
  late_invoice: { text: "a late charge arrived", tone: "bad" },
};

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const word = (v: unknown, max = 60): string => (typeof v === "string" ? v.slice(0, max) : "");

export function buildTrading(input: {
  reports: NodeReport[];
  decisions: Decision[];
  /** Full peer id to the machine's short id and name. */
  names: Map<string, { node: string; label: string | null }>;
  /** Seconds. */
  now: number;
  earned?: { realized_usd: number; coming_usd: number } | null;
}): Trading {
  const { reports, now } = input;
  const nameOf = (peer: string) => input.names.get(peer) ?? { node: peer.slice(-8), label: null };
  const out: Trading = { live: 0, practice: 0, silent: 0, offers: [], earned_30d_usd: input.earned?.realized_usd ?? 0, coming_30d_usd: input.earned?.coming_usd ?? 0, events: [] };
  const writing = new Set<string>();
  /** Machine and market, and since when it has sold there. */
  const selling = new Map<string, number>();
  for (const r of reports) {
    if (now - r.reported_at > REPORT_STALE_S) {
      out.silent++;
      continue;
    }
    if (r.mode === "live") (out.live++, writing.add(r.node));
    else out.practice++;
    const offers = obj(r.state).offers;
    for (const raw of Array.isArray(offers) ? offers.slice(0, 50) : []) {
      const o = obj(raw);
      const market = word(o.market);
      if (!market) continue;
      const said = o.state as OfferState;
      const ask = num(o.ask_micros);
      if (o.shadow === false) selling.set(`${r.node}|${market}`, num(o.since) ?? 0);
      out.offers.push({
        ...nameOf(r.node),
        market,
        resource: word(o.resource),
        state: o.shadow === false && STATES.has(said) ? said : "practice",
        ask_usd: ask === null ? null : ask / 1e6,
        since: num(o.since),
      });
    }
  }
  const rank: Record<OfferState, number> = { sold: 0, for_sale: 1, checking: 2, withdrawing: 3, practice: 4 };
  out.offers.sort((a, b) => rank[a.state] - rank[b.state] || a.market.localeCompare(b.market));
  // Markets a practising machine cannot reach are not news.
  for (const d of input.decisions) {
    const e = EVENTS[d.action];
    if (!e || !writing.has(d.node)) continue;
    // Nor is a market it sells nothing on, or trouble from before it was selling there.
    if (d.action.startsWith("market_") && d.at < (selling.get(`${d.node}|${d.resource}`) ?? Infinity)) continue;
    const what = d.resource === "cpu" ? "processor time" : d.resource.startsWith("gpu") ? "graphics card" : d.resource;
    out.events.push({ id: d.id, at: d.at, ...nameOf(d.node), text: `${what}: ${e.text}`, tone: e.tone });
    if (out.events.length >= 30) break;
  }
  return out;
}
