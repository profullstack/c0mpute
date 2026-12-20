// Builds the earnings document for one account and saves node costs. Every
// read is scoped to the account passed in: its nodes, its billing subjects,
// its balance. No "server-only" import and no globals, so the API tests run it
// on bun:sqlite with stand-ins for Infernet (./pnl-server.ts wires the real ones).

import { billingSubject } from "../chat/billed-subject";
import { MARKET_FEE_PCT } from "../market";
import { buildBuyer, buildOperator, combine, WINDOWS, type BuyerPnl, type EarningsDoc, type LedgerRow, type PnlNodeInput, type SettledNode, type WindowKey } from "./pnl";
import type { PnlStore } from "./pnl-store";
import type { InfernetInput } from "./report";
import type { SpendStore } from "./spend";
import { MAX_COST_PER_HOUR, MAX_COST_PER_MONTH, nodeKey, type EarningsStore, type OperatorNode } from "./store";

export type Viewer = { id: string; coinpay_sub: string | null };

export interface EarningsServiceDeps {
  earnings: EarningsStore;
  pnl: PnlStore;
  spend: SpendStore;
  /** The account's nodes: claimed, linked, or linked for hosting (./operators.ts). */
  nodes: (userId: string) => Promise<OperatorNode[]>;
  /** Infernet's settled credits for these nodes of this person; null when unreadable. */
  settled: (coinpaySub: string, sinceMs: number, nodes: string[]) => Promise<InfernetInput | null>;
  /** The person's balance as Infernet reports it; null when unreadable or not linked. */
  balance: (coinpaySub: string) => Promise<Record<string, unknown> | null>;
  /** CoinPay subjects of our own (house) accounts. */
  houseSubs: () => string[];
  marketSettlementLive: () => boolean;
  now?: () => number;
}

/** Infernet keeps at most this much history in its earnings series. */
const INFERNET_MAX_DAYS = 31;
const DAY = 86_400_000;

const num = (v: unknown): number | null => {
  const n = typeof v === "string" ? Number.parseFloat(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(n) ? n : null;
};

/** A node counts as proven only when its own identity key signed the link to this account. */
export const isVerified = (c: OperatorNode) => c.via === "signed" && !!c.peer_id;

export type CostInput = { node: string; monthly_usd: number | null; hourly_usd: number | null; note: string | null };

/** Read one cost entry from a request body. A string is the reason it is not valid. */
export function parseCostEntry(raw: unknown): CostInput | string {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "each entry: {node, monthly_usd, hourly_usd?, note?}";
  const r = raw as Record<string, unknown>;
  const k = nodeKey(r.node);
  if (!k) return "node: a peer id or the 8-character id on /nodes";
  const money = (v: unknown, max: number, name: string): number | null | string => {
    if (v === undefined || v === null || v === "") return null;
    const n = typeof v === "number" ? v : Number(String(v).trim().replace(/^\$/, ""));
    if (!Number.isFinite(n) || n < 0 || n > max) return `${name}: a dollar amount from 0 to ${max}, or null to clear it`;
    return n;
  };
  const monthly = money(r.monthly_usd, MAX_COST_PER_MONTH, "monthly_usd");
  if (typeof monthly === "string") return monthly;
  const hourly = money(r.hourly_usd, MAX_COST_PER_HOUR, "hourly_usd");
  if (typeof hourly === "string") return hourly;
  if (r.note !== undefined && r.note !== null && typeof r.note !== "string") return "note: text, at most 200 characters";
  const note = typeof r.note === "string" && r.note.trim() ? r.note.trim() : null;
  if (note && note.length > 200) return "note: text, at most 200 characters";
  return { node: k.node, monthly_usd: monthly, hourly_usd: hourly, note };
}

export class CostError extends Error {
  constructor(
    message: string,
    public status: number,
    public code: string,
  ) {
    super(message);
  }
}

export function createEarningsService(d: EarningsServiceDeps) {
  const clock = () => (d.now ? d.now() : Date.now());

  const costView = (c: OperatorNode) => ({
    node: c.node,
    label: c.label,
    monthly_usd: c.cost_usd_per_month ?? null,
    hourly_usd: c.cost_usd_per_hour ?? null,
    note: c.cost_note ?? null,
    set: (c.cost_usd_per_month ?? null) !== null || (c.cost_usd_per_hour ?? null) !== null,
  });

  return {
    /** What each of this account's nodes is said to cost. */
    async costs(userId: string) {
      return (await d.nodes(userId)).map(costView);
    },

    /**
     * Save costs for nodes on this account. All or nothing: one entry that is
     * malformed, or names a node that is not on the account, and nothing is written.
     */
    async setCosts(userId: string, body: unknown) {
      const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
      const list = Array.isArray(b.nodes) ? b.nodes : "node" in b ? [b] : null;
      if (!list || list.length === 0) throw new CostError('send {"nodes":[{"node":"...","monthly_usd":63,"hourly_usd":null,"note":"..."}]}', 400, "bad_request");
      if (list.length > 500) throw new CostError("at most 500 nodes in one request", 400, "bad_request");
      const entries: CostInput[] = [];
      for (const raw of list) {
        const e = parseCostEntry(raw);
        if (typeof e === "string") throw new CostError(e, 400, "bad_request");
        entries.push(e);
      }
      const mine = new Map((await d.nodes(userId)).map((c) => [c.node, c]));
      for (const e of entries) {
        if (!mine.has(e.node)) throw new CostError(`node ${e.node} is not on this account`, 404, "not_your_node");
      }
      for (const e of entries) {
        const cost = { monthly_usd: e.monthly_usd, hourly_usd: e.hourly_usd, note: e.note };
        if (await d.earnings.setCost(userId, e.node, cost)) continue;
        // A node linked for hosting has no row of its own yet: give it one, then set the cost.
        const c = mine.get(e.node)!;
        await d.earnings.claim(userId, { node: c.node, peer_id: c.peer_id, label: c.label, class: c.class, via: c.via });
        await d.earnings.setCost(userId, e.node, cost);
      }
      const after = new Map((await d.nodes(userId)).map((c) => [c.node, c]));
      return entries.map((e) => costView(after.get(e.node)!));
    },

    /** The earnings document for `user` over `window`. */
    async doc(user: Viewer, window: WindowKey): Promise<EarningsDoc> {
      const now = clock();
      const claims = await d.nodes(user.id);
      const ids = claims.map((c) => c.node);
      const span = WINDOWS[window].ms;
      const notes: string[] = [];

      // "all" starts, per node, when it joined the account or first worked, whichever is earlier.
      const firstJobs = span === null ? await d.pnl.firstJobs(ids) : new Map<string, number>();
      const startOf = (c: OperatorNode) => {
        if (span !== null) return now - span;
        const linked = Date.parse(c.created_at);
        return Math.min(Number.isFinite(linked) ? linked : now, firstJobs.get(c.node) ?? now, now);
      };
      const recordedSince = await d.spend.recordedSince().catch(() => null);
      const fromMs = span !== null ? now - span : Math.min(now, recordedSince ?? now, ...claims.map(startOf));
      const ledgerSince = span !== null ? fromMs : 0;

      const houseSubs = new Set(d.houseSubs().filter(Boolean));
      const [groups, balanceRaw] = await Promise.all([
        d.pnl.ledgerGroups(ids, ledgerSince),
        user.coinpay_sub ? d.balance(user.coinpay_sub).catch(() => null) : Promise.resolve(null),
      ]);
      const house = (!!user.coinpay_sub && houseSubs.has(user.coinpay_sub)) || balanceRaw?.admin === true;
      const buyers = await d.pnl.buyers(
        groups.map((g) => g.buyer_peer).filter((p): p is string => !!p),
        (sub) => houseSubs.has(sub),
      );

      // Settled credits: only for nodes whose link is proven, and only with CoinPay connected.
      const verified = claims.filter(isVerified);
      let settled: SettledNode[] | null = null;
      if (user.coinpay_sub && verified.length) {
        const inf = await d.settled(user.coinpay_sub, fromMs, verified.map((c) => c.node)).catch(() => null);
        if (inf) {
          const mine = new Set(verified.map((c) => c.node));
          const by = new Map<string, SettledNode>();
          let elsewhere = 0;
          for (const h of inf.hours) {
            if (h.at + 3_600_000 <= fromMs || h.at > now) continue;
            if (!h.c0mpute_node || !mine.has(h.c0mpute_node)) {
              elsewhere += h.earned_usd;
              continue;
            }
            const s = by.get(h.c0mpute_node) ?? { node: h.c0mpute_node, jobs: 0, net_usd: 0, fee_usd: 0, own_usd: 0 };
            s.jobs += h.jobs;
            s.net_usd += h.earned_usd;
            s.fee_usd += h.fee_usd ?? 0;
            s.own_usd += h.own_usd;
            by.set(h.c0mpute_node, s);
          }
          settled = [...by.values()];
          if (elsewhere > 0) notes.push("Credits to Infernet providers that are not c0mpute nodes are not included here.");
          if (now - fromMs > INFERNET_MAX_DAYS * DAY) notes.push(`Settled credits are read from Infernet, which keeps ${INFERNET_MAX_DAYS} days of history. Older settled credits are not included.`);
        } else {
          notes.push("Settled credits could not be read from Infernet right now.");
        }
      } else if (verified.length && !user.coinpay_sub) {
        notes.push("Connect CoinPay on your account page to see settled credits and get paid.");
      }

      const inputs: PnlNodeInput[] = claims.map((c) => ({
        node: c.node,
        label: c.label,
        verified: isVerified(c),
        via: c.via,
        monthly_usd: c.cost_usd_per_month ?? null,
        hourly_usd: c.cost_usd_per_hour ?? null,
        note: c.cost_note ?? null,
        cost_from_ms: startOf(c),
      }));
      const operator = buildOperator({
        fromMs,
        toMs: now,
        viewerId: user.id,
        nodes: inputs,
        groups,
        buyers,
        settled,
        marketSettlementLive: d.marketSettlementLive(),
        feePct: MARKET_FEE_PCT,
        coinpayConnected: !!user.coinpay_sub,
        earnedSpendableUsd: balanceRaw ? num(balanceRaw.earned_spendable_usd) : null,
      });

      // The buyer side: this account's billing subjects only.
      const subjects = [...new Set([user.coinpay_sub, billingSubject(user)].filter((s): s is string => !!s))];
      const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
      const [spend, free] = await Promise.all([
        d.spend.groups(subjects, ledgerSince),
        d.pnl.freeUsed({ userId: user.id, subject: billingSubject(user) }, day(fromMs), day(now)).catch(() => []),
      ]);
      const balance: BuyerPnl["balance"] = balanceRaw
        ? {
            linked: balanceRaw.linked !== false,
            total_spendable_usd: num(balanceRaw.total_spendable_usd) ?? 0,
            prepaid_available_usd: num(balanceRaw.prepaid_available_usd),
            earned_spendable_usd: num(balanceRaw.earned_spendable_usd),
            held_usd: num(balanceRaw.held_usd),
          }
        : null;
      const ledger: LedgerRow[] | null =
        balanceRaw && Array.isArray(balanceRaw.recent)
          ? (balanceRaw.recent as Record<string, unknown>[])
              .map((r) => ({ kind: String(r.kind ?? ""), amount_usd: num(r.amount_usd) ?? 0, at: Date.parse(String(r.at ?? "")) }))
              .filter((r) => Number.isFinite(r.at))
          : null;
      const buyer = buildBuyer({
        fromMs,
        toMs: now,
        spend,
        ownPeers: new Set(verified.map((c) => c.peer_id as string)),
        balance,
        ledger,
        recordedSinceMs: recordedSince,
        free,
      });

      if (operator.totals.by_buyer.unattributed_usd > 0) notes.push("Some credited jobs have no proven buyer on record. They are shown as unattributed and are not counted as revenue.");
      if ((operator.totals.settled?.payer_not_reported_usd ?? 0) > 0) notes.push("Infernet does not report who paid the settled credits that your own account did not pay. They are shown, not counted as revenue.");
      if (operator.pnl.nodes_without_cost.length) notes.push(`Cost not set for ${operator.pnl.nodes_without_cost.length} node(s). They are left out of profit and loss.`);
      if (operator.pnl.nodes_not_verified.length) notes.push(`${operator.pnl.nodes_not_verified.length} node(s) are not linked with the node's own key. Run "c0mpute node link" on each to see its revenue.`);
      if (buyer.total_spend_usd === null && (buyer.active || buyer.spend.recorded_usd > 0)) notes.push("Total spend for this window could not be read from the balance ledger. Only charges recorded by kind are shown. Chat and API inference is not included.");

      return {
        window,
        from: new Date(fromMs).toISOString(),
        to: new Date(now).toISOString(),
        hours: Math.round(((now - fromMs) / 3_600_000) * 100) / 100,
        generated_at: new Date(now).toISOString(),
        account: { id: user.id, coinpay_connected: !!user.coinpay_sub, house },
        operator,
        buyer,
        combined: combine(operator, buyer, MARKET_FEE_PCT),
        notes,
      };
    },
  };
}
export type EarningsService = ReturnType<typeof createEarningsService>;
