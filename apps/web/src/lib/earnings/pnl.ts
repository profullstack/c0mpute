// Cost, revenue and profit or loss for one account (/dashboard/earnings,
// GET /api/v1/earnings, the MCP tool earnings_pnl). Pure: no I/O, so the
// classification and the arithmetic are tested on their own.
//
// The rule this file exists to enforce:
//
//   Revenue is only money a buyer other than you paid. What your own account
//   paid your own nodes (and, for anyone, what a c0mpute house account bought)
//   is usage: a transfer between your own pockets. It is never revenue, margin
//   or profit. Cost is the whole bill for the period, busy or not. Nothing
//   unsettled is called paid.
//
// Two ledgers feed it:
//
//   1. The public job ledger (node_jobs): every job an aggregator credited a
//      node for, at the price agreed in the auction. `c0mpute fleet earnings`
//      and the fleet panel print this sum. It is a price, not a payment.
//      Each job is classed by who bought it (classify() below), using the
//      buyer the aggregator proved and what market settlement did with the
//      job (market_usage).
//   2. Settled credits on Infernet (provider_earnings), read per node. Infernet
//      reports the net credit, the fee, and the part paid by the operator's own
//      account. It does not report who paid the rest, so the rest is
//      "payer not reported": shown, never counted as revenue.
//
// Customer revenue is therefore the jobs market settlement charged to another
// account's balance. Everything else is own usage, house usage, pending, not
// payable, or unattributed.

import { MARKET_FEE_PCT } from "../market";
import { COST_HOURS_PER_MONTH } from "./store";

export const WINDOWS = {
  "24h": { ms: 24 * 3_600_000, label: "last 24 hours" },
  "7d": { ms: 7 * 86_400_000, label: "last 7 days" },
  "30d": { ms: 30 * 86_400_000, label: "last 30 days" },
  all: { ms: null, label: "all time" },
} as const;
export type WindowKey = keyof typeof WINDOWS;

export function parseWindow(raw: string | null | undefined): WindowKey {
  return raw && Object.prototype.hasOwnProperty.call(WINDOWS, raw) ? (raw as WindowKey) : "30d";
}

/** Market settlement states (../market/settle.ts). Kept as numbers here so this file stays import-light. */
export const MARKET_OPEN = 0;
export const MARKET_CHARGED = 1;
export const MARKET_UNPAID = 2;
export const MARKET_OWN_NODE = 3;

/** How settlement words the refusal to charge a house account. Matched as a prefix. */
export const HOUSE_BUYER_REASON = "a house account bought it";

export type BuyerClass = "customer" | "own" | "house" | "pending" | "not_payable" | "unattributed";
export type UnattributedReason =
  /** The node's link to this account is not proven by its identity key. */
  | "node_not_verified"
  /** The job was recorded without a buyer (before buyers were stored, or the accept was not signed by the buyer). */
  | "buyer_not_recorded"
  /** Another system bills the job (chat and other jobs bridged from Infernet): the auction buyer is the bridge, not the payer. */
  | "billed_on_infernet"
  /** A buyer is on record but no settlement charged or closed the job. */
  | "not_settled";

/** Who bought a job and how its payment went. */
export type BuyerOutcome = Pick<LedgerGroup, "buyer_peer" | "buyer_user" | "market_state" | "market_reason">;

/** Jobs on the public ledger that share a node, a buyer and a settlement outcome. */
export interface LedgerGroup {
  node: string;
  jobs: number;
  busy_s: number;
  /** Sum of agreed prices, before the fee. */
  usd: number;
  /** What settlement filed to charge for these jobs (the agreed price, capped per job); null when it filed none. */
  charged_usd?: number | null;
  /** market_usage.state, or null when settlement never filed the job. */
  market_state: number | null;
  /** market_usage.reason. */
  market_reason: string | null;
  /** The account settlement resolved the buyer to. */
  buyer_user: string | null;
  /** The buyer's peer id, proven by the aggregator. */
  buyer_peer: string | null;
  /** True when another system bills the job; null when the row predates the column. */
  billed_elsewhere: boolean | null;
}

/** The account a buyer's node is linked to, looked up now. */
export interface BuyerIdentity {
  user_id: string | null;
  /** One of our own (house) accounts. */
  house: boolean;
}

export interface ClassifyContext {
  viewerId: string;
  /** The node's link to the viewer's account is proven (`c0mpute node link`). */
  verified: boolean;
  buyerOf: (peer: string) => BuyerIdentity | undefined;
}

/**
 * Who bought this job, as far as the stored data proves. Order matters: your
 * own account and house accounts are ruled out before anything is revenue.
 */
export function classify(g: LedgerGroup, ctx: ClassifyContext): { class: BuyerClass; reason?: UnattributedReason } {
  // Anyone can add a node id to their dashboard. Without the signed link we do
  // not know the node is theirs, so nothing about its buyers is stated.
  if (!ctx.verified) return { class: "unattributed", reason: "node_not_verified" };
  const id = g.buyer_peer ? ctx.buyerOf(g.buyer_peer) : undefined;
  const buyer = g.buyer_user ?? id?.user_id ?? null;
  if (buyer !== null && buyer === ctx.viewerId) return { class: "own" };
  if (g.market_state === MARKET_OWN_NODE) return { class: "own" };
  // A customer who paid through one of our gateways: the gateway is ours, the money is not.
  const customer = g.market_state === MARKET_CHARGED && !!g.buyer_user && !!id && g.buyer_user !== id.user_id;
  if ((id?.house && !customer) || (g.market_state === MARKET_UNPAID && (g.market_reason ?? "").startsWith(HOUSE_BUYER_REASON))) return { class: "house" };
  if (g.market_state === MARKET_CHARGED) return { class: "customer" };
  if (g.market_state === MARKET_OPEN) return { class: "pending" };
  if (g.market_state === MARKET_UNPAID) return { class: "not_payable" };
  if (g.billed_elsewhere === true) return { class: "unattributed", reason: "billed_on_infernet" };
  if (!g.buyer_peer) return { class: "unattributed", reason: "buyer_not_recorded" };
  return { class: "unattributed", reason: "not_settled" };
}

/** A node as the earnings page needs it. */
export interface PnlNodeInput {
  node: string;
  label: string | null;
  verified: boolean;
  via: string;
  monthly_usd: number | null;
  hourly_usd: number | null;
  note: string | null;
  /** Where this node's cost starts counting (the window start; for "all", when the node joined the account or first worked). */
  cost_from_ms: number;
}

/** Infernet's settled credits for one c0mpute node over the window. */
export interface SettledNode {
  node: string;
  jobs: number;
  /** The operator's net credit. */
  net_usd: number;
  fee_usd: number;
  /** The part of net_usd paid by the operator's own account (for a house account: by any house account). */
  own_usd: number;
}

export interface ByBuyer {
  customer_usd: number;
  own_usd: number;
  house_usd: number;
  pending_usd: number;
  not_payable_usd: number;
  unattributed_usd: number;
}

export interface SettledOut {
  net_usd: number;
  fee_usd: number;
  gross_usd: number;
  /** Paid by this account (or, for a house account, any house account). Not revenue. */
  own_usd: number;
  /** Net credits whose payer Infernet does not report. Not counted as revenue. */
  payer_not_reported_usd: number;
}

export interface NodePnl {
  node: string;
  label: string | null;
  verified: boolean;
  jobs: number;
  busy_hours: number;
  /** Agreed prices on the public ledger, before the fee: what `c0mpute fleet earnings` prints. */
  credited_usd: number;
  by_buyer: ByBuyer;
  unattributed_reasons: Partial<Record<UnattributedReason, number>>;
  not_payable_reasons: Record<string, number>;
  settled: SettledOut | null;
  cost: { set: boolean; monthly_usd: number | null; hourly_usd: number | null; note: string | null; per_month_usd: number | null; window_usd: number | null };
  /** Customer revenue less the fee. */
  revenue_net_usd: number;
  fee_usd: number;
  /** Own plus house usage, at agreed price, plus own-paid settled credits. Never revenue. */
  own_house_usage_usd: number;
  /** revenue_net_usd - cost. Null when no cost is set or the node is not verified. */
  profit_loss_usd: number | null;
}

export interface OperatorPnl {
  active: boolean;
  nodes: NodePnl[];
  totals: {
    nodes: number;
    jobs: number;
    busy_hours: number;
    credited_usd: number;
    by_buyer: ByBuyer;
    unattributed_reasons: Partial<Record<UnattributedReason, number>>;
    settled: SettledOut | null;
  };
  /** Over the nodes with a cost set and a proven link only. */
  pnl: {
    cost_usd: number | null;
    customer_revenue_usd: number;
    own_house_usage_usd: number;
    fee_usd: number;
    revenue_net_usd: number;
    net_usd: number | null;
    result: "profit" | "loss" | "break_even" | "cost_not_set";
    /** net_usd if every settled credit with no reported payer turned out to be customer revenue. An upper bound, not a claim. */
    net_if_unreported_is_revenue_usd: number | null;
    nodes_counted: string[];
    nodes_without_cost: string[];
    nodes_not_verified: string[];
    /** Customer revenue (net of fee) on nodes left out because their cost is not set. */
    excluded_revenue_net_usd: number;
  };
  fee: { pct: number; live: boolean; status: "charged" | "not charged yet"; charged_usd: number };
  payout: {
    coinpay_connected: boolean;
    /** Confirmed credits on the account not paid out or requested (account-wide, not per window). Null when it could not be read. */
    credited_not_paid_out_usd: number | null;
    /** Jobs settlement has filed but not closed. */
    pending_usd: number;
    not_payable_usd: number;
    not_payable_reasons: Record<string, number>;
    /** Payout history is not available to this page, so nothing is stated as sent. */
    settled_to_coinpay_usd: null;
  };
  break_even: {
    monthly_cost_usd: number | null;
    /** Customer revenue per month, before the fee, that covers the monthly cost. */
    customer_revenue_per_month_needed_usd: number | null;
    /** Customer revenue in this window scaled to a month. */
    customer_revenue_per_month_now_usd: number;
  };
}

const r6 = (n: number) => Math.round(n * 1e6) / 1e6;
const zeroBuyer = (): ByBuyer => ({ customer_usd: 0, own_usd: 0, house_usd: 0, pending_usd: 0, not_payable_usd: 0, unattributed_usd: 0 });

/** What a node cost over [fromMs, toMs]: the monthly figure prorated plus the hourly rate, for every hour, busy or not. Null when no cost is set. */
export function windowCost(c: { monthly_usd: number | null; hourly_usd: number | null }, fromMs: number, toMs: number): number | null {
  if (c.monthly_usd === null && c.hourly_usd === null) return null;
  const hours = Math.max(0, toMs - fromMs) / 3_600_000;
  return ((c.monthly_usd ?? 0) / COST_HOURS_PER_MONTH + (c.hourly_usd ?? 0)) * hours;
}

/** All-in cost per month, or null when no cost is set. */
export function costPerMonth(c: { monthly_usd: number | null; hourly_usd: number | null }): number | null {
  if (c.monthly_usd === null && c.hourly_usd === null) return null;
  return (c.monthly_usd ?? 0) + (c.hourly_usd ?? 0) * COST_HOURS_PER_MONTH;
}

/** Split a customer payment into the fee and the operator's net. */
export function splitFee(grossUsd: number, feePct = MARKET_FEE_PCT): { fee_usd: number; net_usd: number } {
  const fee = (grossUsd * feePct) / 100;
  return { fee_usd: fee, net_usd: grossUsd - fee };
}

export function buildOperator(input: {
  fromMs: number;
  toMs: number;
  viewerId: string;
  nodes: PnlNodeInput[];
  groups: LedgerGroup[];
  buyers: Map<string, BuyerIdentity>;
  /** Infernet's settled credits per node; null when they could not be read (or CoinPay is not connected). */
  settled: SettledNode[] | null;
  /** Is market settlement switched on for this deployment (C0MPUTE_MARKET_SETTLE)? */
  marketSettlementLive: boolean;
  feePct?: number;
  coinpayConnected: boolean;
  earnedSpendableUsd: number | null;
}): OperatorPnl {
  const feePct = input.feePct ?? MARKET_FEE_PCT;
  const buyerOf = (peer: string) => input.buyers.get(peer);
  const settledBy = new Map((input.settled ?? []).map((s) => [s.node, s]));
  const windowHours = Math.max(0, input.toMs - input.fromMs) / 3_600_000;

  const nodes: NodePnl[] = input.nodes.map((nd) => {
    const by = zeroBuyer();
    const unattributed: Partial<Record<UnattributedReason, number>> = {};
    const notPayable: Record<string, number> = {};
    let jobs = 0;
    let busy = 0;
    let credited = 0;
    for (const g of input.groups) {
      if (g.node !== nd.node) continue;
      jobs += g.jobs;
      busy += g.busy_s;
      credited += g.usd;
      const c = classify(g, { viewerId: input.viewerId, verified: nd.verified, buyerOf });
      // Revenue is what the buyer was charged, not the price that was agreed.
      by[`${c.class}_usd`] += c.class === "customer" ? (g.charged_usd ?? g.usd) : g.usd;
      if (c.class === "unattributed" && c.reason) unattributed[c.reason] = (unattributed[c.reason] ?? 0) + g.usd;
      if (c.class === "not_payable") {
        const why = g.market_reason ?? "not charged";
        notPayable[why] = (notPayable[why] ?? 0) + g.usd;
      }
    }
    const { fee_usd, net_usd: revenueNet } = splitFee(by.customer_usd, feePct);

    // Settled credits are only read for a node whose link is proven.
    const s = nd.verified ? settledBy.get(nd.node) : undefined;
    let settled: SettledOut | null = null;
    if (input.settled !== null && nd.verified) {
      const net = s?.net_usd ?? 0;
      const own = Math.min(net, s?.own_usd ?? 0);
      // A job market settlement charged is also a credit on Infernet: take it
      // out of the rest so it is not listed twice.
      const unreported = Math.max(0, net - own - revenueNet);
      settled = { net_usd: r6(net), fee_usd: r6(s?.fee_usd ?? 0), gross_usd: r6(net + (s?.fee_usd ?? 0)), own_usd: r6(own), payer_not_reported_usd: r6(unreported) };
    }

    const cost = windowCost(nd, nd.cost_from_ms, input.toMs);
    const usage = by.own_usd + by.house_usd + (settled?.own_usd ?? 0);
    const counted = nd.verified && cost !== null;
    return {
      node: nd.node,
      label: nd.label,
      verified: nd.verified,
      jobs,
      busy_hours: r6(busy / 3600),
      credited_usd: r6(credited),
      by_buyer: Object.fromEntries(Object.entries(by).map(([k, v]) => [k, r6(v)])) as unknown as ByBuyer,
      unattributed_reasons: Object.fromEntries(Object.entries(unattributed).map(([k, v]) => [k, r6(v as number)])),
      not_payable_reasons: Object.fromEntries(Object.entries(notPayable).map(([k, v]) => [k, r6(v)])),
      settled,
      cost: {
        set: cost !== null,
        monthly_usd: nd.monthly_usd,
        hourly_usd: nd.hourly_usd,
        note: nd.note,
        per_month_usd: cost === null ? null : r6(costPerMonth(nd) ?? 0),
        window_usd: cost === null ? null : r6(cost),
      },
      revenue_net_usd: r6(revenueNet),
      fee_usd: r6(fee_usd),
      own_house_usage_usd: r6(usage),
      profit_loss_usd: counted ? r6(revenueNet - (cost as number)) : null,
    };
  });

  const sum = (f: (n: NodePnl) => number, over: NodePnl[] = nodes) => r6(over.reduce((a, n) => a + f(n), 0));
  const byTotal = zeroBuyer();
  for (const k of Object.keys(byTotal) as (keyof ByBuyer)[]) byTotal[k] = sum((n) => n.by_buyer[k]);
  const reasons: Partial<Record<UnattributedReason, number>> = {};
  const notPayableReasons: Record<string, number> = {};
  for (const n of nodes) {
    for (const [k, v] of Object.entries(n.unattributed_reasons)) reasons[k as UnattributedReason] = r6((reasons[k as UnattributedReason] ?? 0) + (v as number));
    for (const [k, v] of Object.entries(n.not_payable_reasons)) notPayableReasons[k] = r6((notPayableReasons[k] ?? 0) + v);
  }
  const withSettled = nodes.filter((n) => n.settled);
  const settledTotal: SettledOut | null =
    input.settled === null
      ? null
      : {
          net_usd: sum((n) => n.settled!.net_usd, withSettled),
          fee_usd: sum((n) => n.settled!.fee_usd, withSettled),
          gross_usd: sum((n) => n.settled!.gross_usd, withSettled),
          own_usd: sum((n) => n.settled!.own_usd, withSettled),
          payer_not_reported_usd: sum((n) => n.settled!.payer_not_reported_usd, withSettled),
        };

  // Profit and loss: only nodes we can stand behind (proven link, cost entered).
  const counted = nodes.filter((n) => n.profit_loss_usd !== null);
  const noCost = nodes.filter((n) => n.verified && !n.cost.set);
  const notVerified = nodes.filter((n) => !n.verified);
  const cost = counted.length ? sum((n) => n.cost.window_usd ?? 0, counted) : null;
  const revenue = sum((n) => n.by_buyer.customer_usd, counted);
  const fee = sum((n) => n.fee_usd, counted);
  const revenueNet = sum((n) => n.revenue_net_usd, counted);
  const net = cost === null ? null : r6(revenueNet - cost);
  const unreported = sum((n) => n.settled?.payer_not_reported_usd ?? 0, counted);
  const monthlyCost = counted.length ? sum((n) => n.cost.per_month_usd ?? 0, counted) : null;

  const feeCharged = sum((n) => n.fee_usd);
  return {
    active: nodes.length > 0,
    nodes,
    totals: {
      nodes: nodes.length,
      jobs: nodes.reduce((a, n) => a + n.jobs, 0),
      busy_hours: sum((n) => n.busy_hours),
      credited_usd: sum((n) => n.credited_usd),
      by_buyer: byTotal,
      unattributed_reasons: reasons,
      settled: settledTotal,
    },
    pnl: {
      cost_usd: cost,
      customer_revenue_usd: revenue,
      own_house_usage_usd: sum((n) => n.own_house_usage_usd, counted),
      fee_usd: fee,
      revenue_net_usd: revenueNet,
      net_usd: net,
      result: net === null ? "cost_not_set" : net > 0 ? "profit" : net < 0 ? "loss" : "break_even",
      net_if_unreported_is_revenue_usd: net === null || settledTotal === null ? null : r6(net + unreported),
      nodes_counted: counted.map((n) => n.node),
      nodes_without_cost: noCost.map((n) => n.node),
      nodes_not_verified: notVerified.map((n) => n.node),
      excluded_revenue_net_usd: sum((n) => n.revenue_net_usd, noCost),
    },
    // A charged job has had the fee taken on Infernet. With settlement off no job is charged, so no fee is either.
    fee: { pct: feePct, live: input.marketSettlementLive, status: input.marketSettlementLive || feeCharged > 0 ? "charged" : "not charged yet", charged_usd: feeCharged },
    payout: {
      coinpay_connected: input.coinpayConnected,
      credited_not_paid_out_usd: input.earnedSpendableUsd === null ? null : r6(input.earnedSpendableUsd),
      pending_usd: byTotal.pending_usd,
      not_payable_usd: byTotal.not_payable_usd,
      not_payable_reasons: notPayableReasons,
      settled_to_coinpay_usd: null,
    },
    break_even: {
      monthly_cost_usd: monthlyCost,
      customer_revenue_per_month_needed_usd: monthlyCost === null ? null : r6(feePct >= 100 ? 0 : monthlyCost / (1 - feePct / 100)),
      customer_revenue_per_month_now_usd: windowHours > 0 ? r6((byTotal.customer_usd / windowHours) * COST_HOURS_PER_MONTH) : 0,
    },
  };
}

// ── the buyer side ───────────────────────────────────────────────────────────

/** What a charge kind is shown as. Kinds are Infernet's usage kinds plus `market.<job type>`. */
export const SERVICES = {
  chat_api: "Chat and API",
  rentals: "Rentals",
  hosting: "Hosting, apps and sandboxes",
  jobs: "Network jobs",
  scallion: "Scallion bandwidth",
  live: "Live streaming",
  apps: "Apps and plans",
  other: "Other",
} as const;
export type Service = keyof typeof SERVICES;

export function serviceOf(kind: string): Service {
  if (kind.startsWith("chat.") || kind === "ai.fallback" || kind === "sie.call") return "chat_api";
  if (kind.startsWith("rent.")) return "rentals";
  if (kind === "apps.usage" || kind.startsWith("sandbox.") || kind.startsWith("hosting.") || kind.startsWith("db.")) return "hosting";
  if (kind.startsWith("market.") || kind === "exec.run" || kind === "dbml.call" || kind === "tools.call") return "jobs";
  if (kind.startsWith("scallion.")) return "scallion";
  if (kind.startsWith("live.")) return "live";
  if (kind === "board.meeting" || kind === "social.plan") return "apps";
  return "other";
}

/** Charges this site made to the account, summed by kind and by who was paid. */
export interface SpendGroup {
  kind: string;
  /** "house", or `c0mpute:<peer id>` for a node. */
  provider: string;
  charges: number;
  usd: number;
}

/** One row of Infernet's balance ledger (the latest few only). */
export interface LedgerRow {
  kind: string;
  amount_usd: number;
  at: number;
}

export interface BuyerPnl {
  active: boolean;
  balance: { linked: boolean; total_spendable_usd: number; prepaid_available_usd: number | null; earned_spendable_usd: number | null; held_usd: number | null } | null;
  /** Charges this site recorded by kind. Chat and API inference is billed on Infernet and is not in here. */
  spend: {
    recorded_usd: number;
    charges: number;
    by_service: { service: Service; label: string; usd: number; charges: number; to_own_nodes_usd: number; kinds: Record<string, number> }[];
    /** Paid to nodes on this same account. It comes back as a credit, less the fee. */
    to_own_nodes_usd: number;
    /** When this site began recording charges by kind; null when it has recorded none yet. */
    recorded_since: string | null;
  };
  /** From the balance ledger. Null when the ledger could not be read or does not reach back to the window start. */
  total_spend_usd: number | null;
  /** total_spend_usd less what is recorded by kind: chat and API inference, and anything else billed on Infernet directly. */
  unitemised_usd: number | null;
  topups_usd: number | null;
  ledger: { rows: number; covers_window: boolean; oldest_at: string | null } | null;
  free_allowances: { service: string; label: string; used: number; unit: string }[];
}

/** How many ledger rows Infernet returns with a balance. Fewer than this means we saw them all. */
export const LEDGER_RECENT_LIMIT = 25;

export function buildBuyer(input: {
  fromMs: number;
  toMs: number;
  spend: SpendGroup[];
  /** Full peer ids of the nodes proven to be on this account. */
  ownPeers: Set<string>;
  balance: BuyerPnl["balance"];
  ledger: LedgerRow[] | null;
  recordedSinceMs: number | null;
  free: BuyerPnl["free_allowances"];
}): BuyerPnl {
  const by = new Map<Service, BuyerPnl["spend"]["by_service"][number]>();
  let recorded = 0;
  let charges = 0;
  let own = 0;
  for (const g of input.spend) {
    const service = serviceOf(g.kind);
    const row = by.get(service) ?? { service, label: SERVICES[service], usd: 0, charges: 0, to_own_nodes_usd: 0, kinds: {} };
    row.usd += g.usd;
    row.charges += g.charges;
    row.kinds[g.kind] = (row.kinds[g.kind] ?? 0) + g.usd;
    const peer = g.provider.startsWith("c0mpute:") ? g.provider.slice("c0mpute:".length) : null;
    if (peer && input.ownPeers.has(peer)) {
      row.to_own_nodes_usd += g.usd;
      own += g.usd;
    }
    by.set(service, row);
    recorded += g.usd;
    charges += g.charges;
  }
  const byService = [...by.values()]
    .map((s) => ({ ...s, usd: r6(s.usd), to_own_nodes_usd: r6(s.to_own_nodes_usd), kinds: Object.fromEntries(Object.entries(s.kinds).map(([k, v]) => [k, r6(v)])) }))
    .sort((a, b) => b.usd - a.usd || a.service.localeCompare(b.service));

  // The balance ledger: only the latest rows come back, so it speaks for the
  // window only when it reaches back to the window start.
  let ledger: BuyerPnl["ledger"] = null;
  let total: number | null = null;
  let topups: number | null = null;
  if (input.ledger) {
    const rows = input.ledger;
    const oldest = rows.length ? Math.min(...rows.map((r) => r.at)) : null;
    const covers = rows.length < LEDGER_RECENT_LIMIT || (oldest !== null && oldest <= input.fromMs);
    ledger = { rows: rows.length, covers_window: covers, oldest_at: oldest === null ? null : new Date(oldest).toISOString() };
    if (covers) {
      const inWindow = rows.filter((r) => r.at >= input.fromMs && r.at <= input.toMs);
      // Never less than what this site itself saw charged.
      total = r6(Math.max(recorded, inWindow.filter((r) => r.kind === "charge").reduce((a, r) => a + r.amount_usd, 0)));
      topups = r6(inWindow.filter((r) => r.kind === "topup").reduce((a, r) => a + r.amount_usd, 0));
    }
  }
  return {
    active: recorded > 0 || (total ?? 0) > 0 || (topups ?? 0) > 0 || (input.balance?.total_spendable_usd ?? 0) > 0 || (input.ledger?.length ?? 0) > 0,
    balance: input.balance,
    spend: { recorded_usd: r6(recorded), charges, by_service: byService, to_own_nodes_usd: r6(own), recorded_since: input.recordedSinceMs === null ? null : new Date(input.recordedSinceMs).toISOString() },
    total_spend_usd: total,
    unitemised_usd: total === null ? null : r6(Math.max(0, total - recorded)),
    topups_usd: topups,
    ledger,
    free_allowances: input.free,
  };
}

// ── both ─────────────────────────────────────────────────────────────────────

export interface Combined {
  /** Operator net less what was spent with others. Null when the operator net is not known (no cost set). */
  net_usd: number | null;
  operator_net_usd: number | null;
  /** Spend that left the account: total (or recorded) spend less what went to its own nodes, plus the fee on that. */
  external_spend_usd: number;
  own_node_spend_usd: number;
  /** The fee kept on what the account paid its own nodes: the only part of that spend that is gone. */
  own_node_fee_usd: number;
  /** False when total spend could not be read and only charges recorded by kind are counted. */
  spend_complete: boolean;
}

/** Net position for an account that both runs nodes and buys. Null when it does only one. */
export function combine(op: OperatorPnl, buyer: BuyerPnl, feePct = MARKET_FEE_PCT): Combined | null {
  if (!op.active || !buyer.active) return null;
  const spend = buyer.total_spend_usd ?? buyer.spend.recorded_usd;
  const own = Math.min(spend, buyer.spend.to_own_nodes_usd);
  const ownFee = (own * feePct) / 100;
  const external = Math.max(0, spend - own) + ownFee;
  return {
    net_usd: op.pnl.net_usd === null ? null : r6(op.pnl.net_usd - external),
    operator_net_usd: op.pnl.net_usd,
    external_spend_usd: r6(external),
    own_node_spend_usd: r6(own),
    own_node_fee_usd: r6(ownFee),
    spend_complete: buyer.total_spend_usd !== null,
  };
}

/** The whole document GET /api/v1/earnings returns. */
export interface EarningsDoc {
  window: WindowKey;
  from: string;
  to: string;
  hours: number;
  generated_at: string;
  account: { id: string; coinpay_connected: boolean; house: boolean };
  operator: OperatorPnl;
  buyer: BuyerPnl;
  combined: Combined | null;
  /** Plain sentences about what this document could not establish. */
  notes: string[];
}

/** The few figures the browser extension and the MCP tool show. */
export function summarize(d: EarningsDoc) {
  return {
    window: d.window,
    from: d.from,
    to: d.to,
    operator: d.operator.active
      ? {
          nodes: d.operator.totals.nodes,
          cost_usd: d.operator.pnl.cost_usd,
          customer_revenue_usd: d.operator.pnl.customer_revenue_usd,
          own_house_usage_usd: d.operator.pnl.own_house_usage_usd,
          fee_usd: d.operator.pnl.fee_usd,
          fee_status: d.operator.fee.status,
          net_usd: d.operator.pnl.net_usd,
          result: d.operator.pnl.result,
          credited_usd: d.operator.totals.credited_usd,
          unattributed_usd: d.operator.totals.by_buyer.unattributed_usd,
          payer_not_reported_usd: d.operator.totals.settled?.payer_not_reported_usd ?? null,
          nodes_without_cost: d.operator.pnl.nodes_without_cost.length,
          nodes_not_verified: d.operator.pnl.nodes_not_verified.length,
        }
      : null,
    buyer: d.buyer.active
      ? {
          total_spend_usd: d.buyer.total_spend_usd,
          recorded_spend_usd: d.buyer.spend.recorded_usd,
          to_own_nodes_usd: d.buyer.spend.to_own_nodes_usd,
          balance_usd: d.buyer.balance?.total_spendable_usd ?? null,
        }
      : null,
    combined_net_usd: d.combined?.net_usd ?? null,
    notes: d.notes,
    page: "https://c0mpute.com/dashboard/earnings",
  };
}
