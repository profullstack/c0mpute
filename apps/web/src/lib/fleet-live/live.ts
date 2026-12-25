// The live view of an operator's fleet (c0mpute.com/fleet): every job their
// machines finished in the last hour, who it was for, and what each machine is
// doing, from the status aggregators' live job lists (seconds old, where the
// database copy is up to two minutes behind). No "server-only": tests import it.
import type { Trading } from "./trading";
import { MARKET_FEE_PCT } from "../market";
import type { FleetNode } from "../accounts/fleet";
import type { AggregatorJob } from "../earnings/store";
import { HOUSE_BUYER_REASON, MARKET_CHARGED, MARKET_OWN_NODE, type BuyerOutcome, type LedgerGroup } from "../earnings/pnl";
import type { TypeBuyerGroup } from "../earnings/pnl-store";

/** How far back the live view looks. */
export const LIVE_WINDOW_MS = 60 * 60_000;
/** A machine that finished a job this recently counts as working. */
export const ACTIVE_MS = 3 * 60_000;
/** Most jobs one answer lists. */
export const FEED_MAX = 200;

/**
 * Who a job was for, as far as anyone can prove it, from the buyer node's
 * account link (fleet_node_meta, full peer id):
 * - yours: a node linked to this account;
 * - account: a node linked to another account;
 * - chat: a chat job bought by a node linked to nobody (the chat gateways buy
 *   for c0mpute.com/chat and Infernet users, who are billed there);
 * - unlinked: any other job bought by a node linked to nobody;
 * - unknown: the aggregator did not report a buyer.
 */
export type Who =
  | { kind: "yours"; node: string; label: string | null }
  | { kind: "account"; peer: string }
  | { kind: "chat" }
  | { kind: "unlinked"; peer: string }
  | { kind: "unknown" };

/** The account a buyer node is linked to: undefined when not looked up, null when linked to nobody. */
export type OwnerOf = (peer: string) => string | null | undefined;

/** Chat and completion jobs: what the chat gateways buy. */
export const CHAT_TYPES = new Set(["infernet.inference", "inference.chat"]);

/** How a job's payment went (market settlement): charged to the buyer, closed unpaid, own node, waiting, or billed by another system. */
export type Paid = { state: "charged" | "unpaid" | "own" | "open" | "elsewhere" | "none"; reason?: string | null };

export interface LiveJob {
  paid?: Paid;
  job_id: string;
  node: string;
  type: string;
  at: number;
  busy_s: number;
  /** The price agreed for the job: not money paid to anyone. */
  value_usd: number;
  who: Who;
}

export interface LiveMachine {
  node: string;
  label: string | null;
  class: string | null;
  online: boolean;
  paused: boolean | null;
  verified: boolean;
  version: string | null;
  last_seen_s: number | null;
  /** Working: finished a job in the last ACTIVE_MS. */
  working: boolean;
  last_job_at: number | null;
  last_type: string | null;
  jobs_15m: number;
  jobs_1h: number;
  value_1h_usd: number;
  /** Share of the last hour spent on jobs, 0..1 (several at once can pass 1). */
  busy_1h: number;
  jobs_24h: number;
  value_24h_usd: number;
  /** Who its job money came from; null when the ledger could not be read. */
  money_1h: Money | null;
  money_24h: Money | null;
  /** What it costs to run, $/hour: the cost set for it, else a power estimate from its hardware. */
  cost_1h_usd: number;
  cost_estimated: boolean;
}

/** Electricity price behind the hardware estimate, $/kWh. */
export const POWER_USD_PER_KWH = 0.15;

/**
 * A machine's running cost per hour. The cost the operator set (rent includes
 * power) when there is one; otherwise an estimate of its power draw from its
 * hardware (25 W base, 3 W a core, 120 W for a GPU; 15 W for an Apple chip) at POWER_USD_PER_KWH, and
 * nothing for an offline machine that has no cost set.
 */
export function costPerHour(n: Pick<FleetNode, "cost_usd_per_hour" | "cores" | "class" | "online">): { usd: number; estimated: boolean } {
  if (n.cost_usd_per_hour != null && Number.isFinite(n.cost_usd_per_hour)) return { usd: Math.max(0, n.cost_usd_per_hour), estimated: false };
  if (!n.online) return { usd: 0, estimated: true };
  const watts = n.class === "gpu:apple" ? 15 : 25 + 3 * (n.cores ?? 4) + (n.class?.startsWith("gpu") ? 120 : 0);
  return { usd: (watts / 1000) * POWER_USD_PER_KWH, estimated: true };
}

/** The id one of the account's machines or gateways buys jobs with, tagged `buyer`: the machine itself is listed under its own id. */
export interface LiveBuyer {
  node: string;
  label: string | null;
  /** Jobs it bought in the last hour, on any node, and their agreed value. */
  jobs_1h: number;
  value_1h_usd: number;
}

/** The fleet tag that marks a buying key instead of a machine. */
export const BUYER_TAG = "buyer";

export interface Live {
  now: number;
  window_ms: number;
  totals: {
    machines: number;
    online: number;
    working: number;
    paused: number;
    jobs_1h: number;
    value_1h_usd: number;
    jobs_24h: number;
    value_24h_usd: number;
    /** Running cost: per hour now, and that rate over a day. */
    cost_1h_usd: number;
    cost_24h_usd: number;
    /** Machines whose cost is a hardware estimate, not one the operator set. */
    cost_estimated: number;
    /** Customer income, own use and unpaid jobs per window; null when the ledger could not be read. */
    money_1h: Money | null;
    money_24h: Money | null;
    /** Customer income minus cost: the real profit or loss. */
    profit_1h_usd: number | null;
    profit_24h_usd: number | null;
  };
  by_type: { type: string; jobs: number; value_usd: number; busy_s: number }[];
  by_who: { kind: Who["kind"]; jobs: number; value_usd: number }[];
  per_minute: { t: number; jobs: number }[];
  machines: LiveMachine[];
  /** Buying keys (tagged `buyer`): kept out of machines and totals. */
  buyers: LiveBuyer[];
  feed: LiveJob[];
  /** Money the account's machines earned that it can spend: null when billing could not be asked. */
  earned_usd: number | null;
  /** False when no aggregator answered: the numbers are then the last ones seen, or empty. */
  fresh: boolean;
  /** Web fetch on these machines in the last 24 h, by buyer and how it settled. */
  web_fetch?: WebFetchRow[];
  /** Jobs other people bought, last hour and day; absent when the ledger could not be read. */
  others?: OtherJobs[];
  /** What the machines are buying and selling on outside marketplaces. */
  trading?: Trading;
}

export interface WebFetchRow {
  who: Who;
  jobs: number;
  charged_jobs: number;
  charged_usd: number;
  unpaid_jobs: number;
  unpaid_usd: number;
  open_jobs: number;
  own_jobs: number;
  /** The most common reason a job closed unpaid. */
  unpaid_reason: string | null;
}

export const SETTLE_STATE: Record<number, Paid["state"]> = { 0: "open", 1: "charged", 2: "unpaid", 3: "own" };

/** One row per buyer from (buyer, state, reason) groups. */
export function webFetchRows(
  groups: { buyer_peer: string; state: number; reason: string | null; jobs: number; usd: number }[],
  whoOf: (buyerPeer: string) => Who,
): WebFetchRow[] {
  const rows = new Map<string, WebFetchRow & { reasons: Map<string, number> }>();
  for (const g of groups) {
    const r = rows.get(g.buyer_peer) ?? { who: whoOf(g.buyer_peer), jobs: 0, charged_jobs: 0, charged_usd: 0, unpaid_jobs: 0, unpaid_usd: 0, open_jobs: 0, own_jobs: 0, unpaid_reason: null, reasons: new Map() };
    r.jobs += g.jobs;
    if (g.state === 1) (r.charged_jobs += g.jobs), (r.charged_usd += g.usd);
    else if (g.state === 3 || (g.state === 2 && r.who.kind === "yours" && isHouseReason(g.reason))) r.own_jobs += g.jobs;
    else if (g.state === 2) {
      r.unpaid_jobs += g.jobs;
      r.unpaid_usd += g.usd;
      if (g.reason) r.reasons.set(g.reason, (r.reasons.get(g.reason) ?? 0) + g.jobs);
    } else r.open_jobs += g.jobs;
    rows.set(g.buyer_peer, r);
  }
  return [...rows.values()]
    .map(({ reasons, ...r }) => ({ ...r, charged_usd: round(r.charged_usd), unpaid_usd: round(r.unpaid_usd), unpaid_reason: [...reasons].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null }))
    .sort((a, b) => b.jobs - a.jobs);
}

const round = (n: number) => Math.round(n * 1e6) / 1e6;
const addMoney = (a: Money, b: Money): Money => ({ jobs: a.jobs + b.jobs, customer_usd: a.customer_usd + b.customer_usd, own_usd: a.own_usd + b.own_usd, unpaid_usd: a.unpaid_usd + b.unpaid_usd, own_jobs: a.own_jobs + b.own_jobs, if_paid_usd: a.if_paid_usd + b.if_paid_usd });
const roundMoney = (m: Money): Money => ({ jobs: m.jobs, customer_usd: round(m.customer_usd), own_usd: round(m.own_usd), unpaid_usd: round(m.unpaid_usd), own_jobs: m.own_jobs, if_paid_usd: round(m.if_paid_usd) });

export function whoFor(j: AggregatorJob, own: Map<string, { node: string; label: string | null }>, ownerOf: OwnerOf, userId: string): Who {
  if (!j.buyer) return j.billed_elsewhere ? { kind: "chat" } : { kind: "unknown" };
  const mine = own.get(j.buyer);
  if (mine) return { kind: "yours", node: mine.node, label: mine.label };
  const owner = ownerOf(j.buyer);
  if (owner === userId) return { kind: "yours", node: j.buyer.slice(-8), label: null };
  if (owner) return { kind: "account", peer: j.buyer.slice(-8) };
  if (j.billed_elsewhere || CHAT_TYPES.has(j.type)) return { kind: "chat" };
  // Linked to nobody, or not looked up yet: never claimed to be another account.
  return { kind: "unlinked", peer: j.buyer.slice(-8) };
}

/** Job money over a window, by who it came from. Only `customer_usd` is income. */
export interface Money {
  jobs: number;
  /** What other accounts were charged, after the market fee: income. */
  customer_usd: number;
  /** Jobs the viewer (or, for a house account, any of our accounts and gateways) bought, at market price: usage, not income. */
  own_usd: number;
  /** Jobs others bought that were not charged (or not yet), at market price. */
  unpaid_usd: number;
  /** How many of `jobs` are own use. */
  own_jobs: number;
  /** Income if every job, our own included, had been paid by a customer: after the fee. */
  if_paid_usd: number;
}
export type MoneyByNode = Map<string, Money>;
const noMoney = (): Money => ({ jobs: 0, customer_usd: 0, own_usd: 0, unpaid_usd: 0, own_jobs: 0, if_paid_usd: 0 });
/** What a node keeps of a job price after the market fee. */
const KEEP = 1 - MARKET_FEE_PCT / 100;

/** Whether a settlement reason says one of our own accounts was the buyer. */
export const isHouseReason = (reason: string | null | undefined) => (reason ?? "").startsWith(HOUSE_BUYER_REASON);

type Viewer = { id: string; house: boolean };
type BuyerOf = (peer: string) => { user_id: string | null; house: boolean } | null | undefined;

/** Whether the viewer bought this job itself: its own account, or for a house account any of ours. */
export function isOwnJob(g: BuyerOutcome, viewer: Viewer, buyerOf: BuyerOf): boolean {
  const buyer = g.buyer_peer ? buyerOf(g.buyer_peer) : null;
  // A customer who paid through one of our gateways is not us.
  if (g.market_state === MARKET_CHARGED && g.buyer_user && buyer && g.buyer_user !== buyer.user_id) return g.buyer_user === viewer.id;
  return g.market_state === MARKET_OWN_NODE || (g.buyer_user ?? buyer?.user_id) === viewer.id || (viewer.house && (!!buyer?.house || isHouseReason(g.market_reason)));
}

/** Jobs somebody else bought, by job type and buyer. */
export interface OtherJobs {
  type: string;
  who: Who;
  jobs_1h: number;
  jobs_24h: number;
  /** Charged, after the fee. */
  income_1h_usd: number;
  income_24h_usd: number;
  /** At market price, not charged or still settling. */
  unpaid_1h_usd: number;
  unpaid_24h_usd: number;
}

export function otherJobs(groups: TypeBuyerGroup[], viewer: Viewer, buyerOf: BuyerOf, whoOf: (peer: string | null, type: string) => Who): OtherJobs[] {
  const out = new Map<string, OtherJobs>();
  for (const g of groups) {
    if (isOwnJob(g, viewer, buyerOf)) continue;
    const key = `${g.type}|${g.buyer_peer}`;
    const r = out.get(key) ?? { type: g.type, who: whoOf(g.buyer_peer, g.type), jobs_1h: 0, jobs_24h: 0, income_1h_usd: 0, income_24h_usd: 0, unpaid_1h_usd: 0, unpaid_24h_usd: 0 };
    r.jobs_1h += g.recent_jobs;
    r.jobs_24h += g.jobs;
    if (g.market_state === MARKET_CHARGED) (r.income_1h_usd += g.recent_usd * KEEP), (r.income_24h_usd += g.usd * KEEP);
    else (r.unpaid_1h_usd += g.recent_usd), (r.unpaid_24h_usd += g.usd);
    out.set(key, r);
  }
  return [...out.values()]
    .map((r) => ({ ...r, income_1h_usd: round(r.income_1h_usd), income_24h_usd: round(r.income_24h_usd), unpaid_1h_usd: round(r.unpaid_1h_usd), unpaid_24h_usd: round(r.unpaid_24h_usd) }))
    .sort((a, b) => b.income_24h_usd - a.income_24h_usd || b.jobs_24h - a.jobs_24h);
}

/**
 * Sort every job on the ledger into customer money, own use and not charged.
 * For a house viewer all house accounts and gateways are "own"; for anyone
 * else a house account is a customer like any other.
 */
export function splitLedger(
  groups: LedgerGroup[],
  viewer: Viewer,
  buyerOf: BuyerOf,
): MoneyByNode {
  const out: MoneyByNode = new Map();
  for (const g of groups) {
    const m = out.get(g.node) ?? noMoney();
    out.set(g.node, m);
    m.jobs += g.jobs;
    if (isOwnJob(g, viewer, buyerOf)) (m.own_usd += g.usd), (m.own_jobs += g.jobs);
    else if (g.market_state === MARKET_CHARGED) m.customer_usd += (g.charged_usd ?? g.usd) * KEEP;
    else m.unpaid_usd += g.usd;
  }
  for (const m of out.values()) m.if_paid_usd = m.customer_usd + (m.own_usd + m.unpaid_usd) * KEEP;
  return out;
}

export function buildLive(input: {
  nodes: FleetNode[];
  jobs: AggregatorJob[];
  now: number;
  since?: number;
  earnedUsd: number | null;
  /** Job money per node for the last hour and day (splitLedger); null when the ledger could not be read. */
  money?: { h1: MoneyByNode; h24: MoneyByNode } | null;
  fresh: boolean;
  userId?: string;
  ownerOf?: OwnerOf;
}): Live {
  const { nodes, now } = input;
  const mine = new Map(nodes.map((n) => [n.node, n]));
  const own = new Map<string, { node: string; label: string | null }>();
  for (const n of nodes) if (n.peer_id) own.set(n.peer_id, { node: n.node, label: n.label });
  const from = now - LIVE_WINDOW_MS;
  // Only this account's machines, inside the window, one row per job, newest first.
  const seen = new Set<string>();
  const jobs = input.jobs
    .filter((j) => mine.has(j.node) && j.completed_at_ms >= from && j.completed_at_ms <= now + 60_000 && !seen.has(j.job_id) && seen.add(j.job_id))
    .sort((a, b) => b.completed_at_ms - a.completed_at_ms);
  const live = jobs.map(
    (j): LiveJob => ({ job_id: j.job_id, node: j.node, type: j.type, at: j.completed_at_ms, busy_s: j.busy_s, value_usd: j.paid_usd, who: whoFor(j, own, input.ownerOf ?? (() => undefined), input.userId ?? "") }),
  );

  const isBuyer = (n: FleetNode) => n.tags.includes(BUYER_TAG);
  const buyers = nodes
    .filter((n) => !n.archived && isBuyer(n))
    .map((n): LiveBuyer => {
      const bought = n.peer_id ? input.jobs.filter((j) => j.buyer === n.peer_id && j.completed_at_ms >= from && j.completed_at_ms <= now + 60_000) : [];
      return { node: n.node, label: n.label, jobs_1h: bought.length, value_1h_usd: round(bought.reduce((s, j) => s + j.paid_usd, 0)) };
    })
    .sort((a, b) => b.jobs_1h - a.jobs_1h || (a.label ?? a.node).localeCompare(b.label ?? b.node));

  const machines = nodes
    .filter((n) => !n.archived && !isBuyer(n))
    .map((n): LiveMachine => {
      const js = live.filter((j) => j.node === n.node);
      const last = js[0];
      const cost = costPerHour(n);
      return {
        node: n.node,
        label: n.label,
        class: n.class,
        online: n.online,
        paused: n.paused,
        verified: n.verified,
        version: n.version,
        last_seen_s: n.last_seen_s,
        working: !!last && now - last.at <= ACTIVE_MS,
        last_job_at: last?.at ?? null,
        last_type: last?.type ?? null,
        jobs_15m: js.filter((j) => now - j.at <= 15 * 60_000).length,
        // The aggregators keep these counts in memory and start over with every deploy; the ledger does not.
        jobs_1h: Math.max(js.length, input.money?.h1.get(n.node)?.jobs ?? 0),
        value_1h_usd: round(js.reduce((s, j) => s + j.value_usd, 0)),
        busy_1h: Math.round((js.reduce((s, j) => s + j.busy_s, 0) / (LIVE_WINDOW_MS / 1000)) * 1000) / 1000,
        jobs_24h: Math.max(n.jobs_24h, input.money?.h24.get(n.node)?.jobs ?? 0),
        value_24h_usd: n.earned_usd.h24,
        money_1h: input.money && n.verified ? roundMoney(input.money.h1.get(n.node) ?? noMoney()) : null,
        money_24h: input.money && n.verified ? roundMoney(input.money.h24.get(n.node) ?? noMoney()) : null,
        cost_1h_usd: round(cost.usd),
        cost_estimated: cost.estimated,
      };
    })
    // Working first, then online, then by jobs in the hour.
    .sort((a, b) => Number(b.working) - Number(a.working) || Number(b.online) - Number(a.online) || b.jobs_1h - a.jobs_1h || (a.label ?? a.node).localeCompare(b.label ?? b.node));

  const group = <K extends string>(key: (j: LiveJob) => K) => {
    const m = new Map<K, { jobs: number; value_usd: number; busy_s: number }>();
    for (const j of live) {
      const g = m.get(key(j)) ?? { jobs: 0, value_usd: 0, busy_s: 0 };
      g.jobs++;
      g.value_usd += j.value_usd;
      g.busy_s += j.busy_s;
      m.set(key(j), g);
    }
    return [...m].map(([k, g]) => ({ k, ...g, value_usd: round(g.value_usd) })).sort((a, b) => b.jobs - a.jobs);
  };
  const minute = 60_000;
  const start = Math.floor(from / minute) * minute;
  const counts = new Map<number, number>();
  for (const j of live) counts.set(Math.floor(j.at / minute) * minute, (counts.get(Math.floor(j.at / minute) * minute) ?? 0) + 1);
  const per_minute = Array.from({ length: Math.ceil((now - start) / minute) }, (_, i) => ({ t: start + i * minute, jobs: counts.get(start + i * minute) ?? 0 }));

  const since = input.since ?? 0;
  const cost1h = machines.reduce((s, m) => s + m.cost_1h_usd, 0);
  const value24h = machines.reduce((s, m) => s + m.value_24h_usd, 0);
  const total = (pick: (m: LiveMachine) => Money | null): Money | null =>
    input.money ? roundMoney(machines.reduce((t, m) => addMoney(t, pick(m) ?? noMoney()), noMoney())) : null;
  const money1h = total((m) => m.money_1h);
  const money24h = total((m) => m.money_24h);
  return {
    now,
    window_ms: LIVE_WINDOW_MS,
    totals: {
      machines: machines.length,
      online: machines.filter((m) => m.online).length,
      working: machines.filter((m) => m.working).length,
      paused: machines.filter((m) => m.paused).length,
      jobs_1h: machines.reduce((s, m) => s + m.jobs_1h, 0),
      value_1h_usd: round(live.reduce((s, j) => s + j.value_usd, 0)),
      jobs_24h: machines.reduce((s, m) => s + m.jobs_24h, 0),
      value_24h_usd: round(value24h),
      cost_1h_usd: round(cost1h),
      cost_24h_usd: round(cost1h * 24),
      cost_estimated: machines.filter((m) => m.cost_estimated && m.cost_1h_usd > 0).length,
      money_1h: money1h,
      money_24h: money24h,
      profit_1h_usd: money1h && round(money1h.customer_usd - cost1h),
      profit_24h_usd: money24h && round(money24h.customer_usd - cost1h * 24),
    },
    by_type: group((j) => j.type).map(({ k, ...g }) => ({ type: k, ...g })),
    by_who: group((j) => j.who.kind).map(({ k, jobs, value_usd }) => ({ kind: k, jobs, value_usd })),
    per_minute,
    machines,
    buyers,
    feed: live.filter((j) => j.at > since).slice(0, FEED_MAX),
    earned_usd: input.earnedUsd,
    fresh: input.fresh,
  };
}

// ── the shared live job list ─────────────────────────────────────────────────

export interface JobSource {
  /** Jobs an aggregator credited after `since` (its seen_at, ms), and its cursor for the next ask. */
  page(base: string, since: number): Promise<{ jobs: AggregatorJob[]; next: number; more: boolean } | null>;
}

/**
 * Every job the aggregators credited in the last window, kept in memory and
 * topped up at most every `everyMs`: one set of requests serves every operator
 * looking at /fleet, however many there are.
 */
export function createLiveJobs(o: { urls: () => string[]; source: JobSource; everyMs?: number; now?: () => number; maxPages?: number }) {
  const clock = o.now ?? Date.now;
  const every = o.everyMs ?? 3_000;
  const jobs = new Map<string, AggregatorJob>();
  const cursors = new Map<string, number>();
  let at = 0;
  let fresh = false;
  let running: Promise<void> | null = null;

  async function pull() {
    const now = clock();
    let answered = 0;
    await Promise.all(
      o.urls().map(async (base) => {
        let since = cursors.get(base) ?? now - LIVE_WINDOW_MS;
        for (let i = 0; i < (o.maxPages ?? 10); i++) {
          const p = await o.source.page(base, since).catch(() => null);
          if (!p) return;
          if (i === 0) answered++;
          for (const j of p.jobs) jobs.set(j.job_id, j);
          // An aggregator that restarted starts its window over: ask from the window's start.
          since = p.next < since && p.jobs.length === 0 ? now - LIVE_WINDOW_MS : Math.max(since, p.next);
          cursors.set(base, since);
          if (!p.more) return;
        }
      }),
    );
    for (const [id, j] of jobs) if (j.completed_at_ms < now - LIVE_WINDOW_MS - 60_000) jobs.delete(id);
    fresh = answered > 0;
    at = now;
  }

  return {
    /** The current list, refreshed first when it is older than `everyMs`. */
    async read(): Promise<{ jobs: AggregatorJob[]; fresh: boolean }> {
      if (clock() - at >= every) await (running ??= pull().finally(() => (running = null)));
      return { jobs: [...jobs.values()], fresh };
    },
  };
}
