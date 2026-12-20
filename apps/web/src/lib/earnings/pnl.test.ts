import { describe, expect, test } from "bun:test";
import {
  buildBuyer,
  buildOperator,
  classify,
  combine,
  HOUSE_BUYER_REASON,
  LEDGER_RECENT_LIMIT,
  MARKET_CHARGED,
  MARKET_OPEN,
  MARKET_OWN_NODE,
  MARKET_UNPAID,
  parseWindow,
  serviceOf,
  splitFee,
  windowCost,
  type BuyerIdentity,
  type LedgerGroup,
  type PnlNodeInput,
} from "./pnl";
import { spendFromCharge } from "./spend";

const H = 3_600_000;
const NOW = Date.UTC(2026, 11, 20);
const FROM = NOW - 30 * 24 * H;
const ME = "u_me";

const group = (o: Partial<LedgerGroup>): LedgerGroup => ({ node: "nodeAAAA", jobs: 1, busy_s: 60, usd: 1, market_state: null, market_reason: null, buyer_user: null, buyer_peer: null, billed_elsewhere: false, ...o });
const node = (o: Partial<PnlNodeInput> = {}): PnlNodeInput => ({ node: "nodeAAAA", label: "a", verified: true, via: "signed", monthly_usd: 73, hourly_usd: null, note: null, cost_from_ms: FROM, ...o });
const none = () => undefined;
const ctx = (verified = true, buyerOf: (p: string) => BuyerIdentity | undefined = none) => ({ viewerId: ME, verified, buyerOf });

describe("classify: who bought the job", () => {
  test("a job market settlement charged to another account is customer revenue", () => {
    expect(classify(group({ market_state: MARKET_CHARGED, buyer_user: "u_other", buyer_peer: "P1" }), ctx())).toEqual({ class: "customer" });
  });

  test("your own account is never revenue, whatever settlement recorded", () => {
    expect(classify(group({ market_state: MARKET_OWN_NODE, buyer_user: ME }), ctx()).class).toBe("own");
    // Even a charged row: money from your own account is a transfer, not income.
    expect(classify(group({ market_state: MARKET_CHARGED, buyer_user: ME }), ctx()).class).toBe("own");
    // No settlement row, but the buyer's node is linked to this account.
    expect(classify(group({ buyer_peer: "P1" }), ctx(true, () => ({ user_id: ME, house: false }))).class).toBe("own");
    // Billed elsewhere and bought by this account: still own.
    expect(classify(group({ buyer_peer: "P1", billed_elsewhere: true }), ctx(true, () => ({ user_id: ME, house: false }))).class).toBe("own");
  });

  test("a house account is house usage, never revenue", () => {
    expect(classify(group({ market_state: MARKET_UNPAID, market_reason: `${HOUSE_BUYER_REASON}: the house does not pay`, buyer_user: "u_house" }), ctx()).class).toBe("house");
    expect(classify(group({ buyer_peer: "PH" }), ctx(true, () => ({ user_id: "u_house", house: true }))).class).toBe("house");
    // A house buyer is ruled out before a charged state could count as revenue.
    expect(classify(group({ market_state: MARKET_CHARGED, buyer_peer: "PH", buyer_user: "u_house" }), ctx(true, () => ({ user_id: "u_house", house: true }))).class).toBe("house");
  });

  test("unsettled and refused jobs are not called paid", () => {
    expect(classify(group({ market_state: MARKET_OPEN, buyer_peer: "P1" }), ctx()).class).toBe("pending");
    expect(classify(group({ market_state: MARKET_UNPAID, market_reason: "insufficient_balance", buyer_user: "u_other" }), ctx()).class).toBe("not_payable");
  });

  test("what the data cannot attribute stays unattributed, with the reason", () => {
    expect(classify(group({ buyer_peer: null, billed_elsewhere: null }), ctx())).toEqual({ class: "unattributed", reason: "buyer_not_recorded" });
    expect(classify(group({ buyer_peer: null, billed_elsewhere: false }), ctx())).toEqual({ class: "unattributed", reason: "buyer_not_recorded" });
    expect(classify(group({ buyer_peer: "P1", billed_elsewhere: true }), ctx())).toEqual({ class: "unattributed", reason: "billed_on_infernet" });
    // Another account bought it, nothing settled it: known buyer, no proof of payment.
    expect(classify(group({ buyer_peer: "P1" }), ctx(true, () => ({ user_id: "u_other", house: false })))).toEqual({ class: "unattributed", reason: "not_settled" });
  });

  test("a node whose link is not proven shows no buyer classes at all", () => {
    expect(classify(group({ market_state: MARKET_CHARGED, buyer_user: "u_other" }), ctx(false))).toEqual({ class: "unattributed", reason: "node_not_verified" });
    expect(classify(group({ market_state: MARKET_OWN_NODE, buyer_user: "u_owner" }), ctx(false)).class).toBe("unattributed");
  });
});

describe("cost", () => {
  test("the monthly figure is prorated over the whole window, busy or not", () => {
    expect(windowCost({ monthly_usd: 730, hourly_usd: null }, NOW - 24 * H, NOW)).toBeCloseTo(24, 9);
    expect(windowCost({ monthly_usd: 730, hourly_usd: null }, NOW - 730 * H, NOW)).toBeCloseTo(730, 9);
    expect(windowCost({ monthly_usd: 63, hourly_usd: null }, NOW - 7 * 24 * H, NOW)).toBeCloseTo((63 / 730) * 168, 9);
  });
  test("the hourly rate is added on top", () => {
    expect(windowCost({ monthly_usd: 730, hourly_usd: 0.5 }, NOW - 10 * H, NOW)).toBeCloseTo(15, 9);
    expect(windowCost({ monthly_usd: null, hourly_usd: 0.1 }, NOW - 10 * H, NOW)).toBeCloseTo(1, 9);
  });
  test("no cost entered is null, never 0; an entered 0 is 0", () => {
    expect(windowCost({ monthly_usd: null, hourly_usd: null }, FROM, NOW)).toBeNull();
    expect(windowCost({ monthly_usd: 0, hourly_usd: null }, FROM, NOW)).toBe(0);
  });
});

describe("buildOperator: the profit and loss", () => {
  const base = { fromMs: FROM, toMs: NOW, viewerId: ME, buyers: new Map<string, BuyerIdentity>(), settled: null, marketSettlementLive: true, coinpayConnected: true, earnedSpendableUsd: null };

  test("house-lane credits do not become revenue: a busy fleet with no customers is a loss", () => {
    const op = buildOperator({
      ...base,
      nodes: [node({ monthly_usd: 63 })],
      groups: [
        group({ usd: 380, jobs: 4000, market_state: MARKET_UNPAID, market_reason: `${HOUSE_BUYER_REASON}: no customer payment`, buyer_user: "u_house" }),
        group({ usd: 10, jobs: 50, market_state: MARKET_OWN_NODE, buyer_user: ME }),
        group({ usd: 0.8, jobs: 3, market_state: MARKET_CHARGED, buyer_user: "u_cust" }),
      ],
    });
    expect(op.totals.credited_usd).toBeCloseTo(390.8, 6);
    expect(op.pnl.customer_revenue_usd).toBeCloseTo(0.8, 6);
    expect(op.pnl.own_house_usage_usd).toBeCloseTo(390, 6);
    expect(op.pnl.fee_usd).toBeCloseTo(0.04, 6);
    expect(op.pnl.revenue_net_usd).toBeCloseTo(0.76, 6);
    const cost = (63 / 730) * 720;
    expect(op.pnl.cost_usd).toBeCloseTo(cost, 6);
    expect(op.pnl.net_usd).toBeCloseTo(0.76 - cost, 6);
    expect(op.pnl.result).toBe("loss");
    expect(op.totals.by_buyer.house_usd).toBeCloseTo(380, 6);
    expect(op.totals.by_buyer.own_usd).toBeCloseTo(10, 6);
  });

  test("revenue is what the buyer was charged, not the agreed price, when they differ", () => {
    const op = buildOperator({ ...base, nodes: [node()], groups: [group({ usd: 40, charged_usd: 25, market_state: MARKET_CHARGED, buyer_user: "u_cust" })] });
    expect(op.pnl.customer_revenue_usd).toBe(25);
    expect(op.totals.credited_usd).toBe(40);
  });

  test("a node with no cost is left out of profit and loss, and said so; it is not $0", () => {
    const op = buildOperator({
      ...base,
      nodes: [node({ node: "nodeAAAA", monthly_usd: 73 }), node({ node: "nodeBBBB", monthly_usd: null })],
      groups: [group({ node: "nodeAAAA", usd: 100, market_state: MARKET_CHARGED, buyer_user: "u_c" }), group({ node: "nodeBBBB", usd: 200, market_state: MARKET_CHARGED, buyer_user: "u_c" })],
    });
    expect(op.pnl.nodes_counted).toEqual(["nodeAAAA"]);
    expect(op.pnl.nodes_without_cost).toEqual(["nodeBBBB"]);
    expect(op.pnl.customer_revenue_usd).toBe(100);
    expect(op.pnl.excluded_revenue_net_usd).toBeCloseTo(190, 6);
    expect(op.pnl.cost_usd).toBeCloseTo(72, 6);
    expect(op.pnl.net_usd).toBeCloseTo(95 - 72, 6);
    expect(op.pnl.result).toBe("profit");
    const b = op.nodes.find((n) => n.node === "nodeBBBB")!;
    expect(b.cost).toMatchObject({ set: false, window_usd: null });
    expect(b.profit_loss_usd).toBeNull();
    // The revenue is still visible in the totals.
    expect(op.totals.by_buyer.customer_usd).toBe(300);
  });

  test("no cost anywhere: the net is not known, not the revenue", () => {
    const op = buildOperator({ ...base, nodes: [node({ monthly_usd: null })], groups: [group({ usd: 5, market_state: MARKET_CHARGED, buyer_user: "u_c" })] });
    expect(op.pnl).toMatchObject({ cost_usd: null, net_usd: null, result: "cost_not_set" });
    expect(op.break_even.customer_revenue_per_month_needed_usd).toBeNull();
  });

  test("fee: charged when settlement is live, 'not charged yet' when it is off and nothing was charged", () => {
    const off = buildOperator({ ...base, marketSettlementLive: false, nodes: [node()], groups: [group({ usd: 9, market_state: MARKET_OPEN, buyer_peer: "P1" })] });
    expect(off.fee).toMatchObject({ pct: 5, live: false, status: "not charged yet", charged_usd: 0 });
    expect(off.pnl.customer_revenue_usd).toBe(0);
    expect(off.payout.pending_usd).toBe(9);
    const on = buildOperator({ ...base, nodes: [node()], groups: [group({ usd: 20, market_state: MARKET_CHARGED, buyer_user: "u_c" })] });
    expect(on.fee).toMatchObject({ live: true, status: "charged", charged_usd: 1 });
    expect(splitFee(20)).toEqual({ fee_usd: 1, net_usd: 19 });
    expect(splitFee(20, 0)).toEqual({ fee_usd: 0, net_usd: 20 });
  });

  test("break even is the customer revenue a month that covers the cost after the fee", () => {
    const op = buildOperator({ ...base, nodes: [node({ monthly_usd: 95 })], groups: [] });
    expect(op.break_even.monthly_cost_usd).toBe(95);
    expect(op.break_even.customer_revenue_per_month_needed_usd).toBeCloseTo(100, 6);
    expect(op.pnl.result).toBe("loss");
  });

  test("settled credits: own-paid is usage, the rest has no reported payer and is not revenue", () => {
    const op = buildOperator({
      ...base,
      nodes: [node({ monthly_usd: 0 })],
      groups: [group({ usd: 10, market_state: MARKET_CHARGED, buyer_user: "u_c" })],
      // 9.5 of the 30 is the market job above (10 less 5%), 12 own, the rest unknown.
      settled: [{ node: "nodeAAAA", jobs: 9, net_usd: 30, fee_usd: 1.5, own_usd: 12 }],
    });
    expect(op.totals.settled).toEqual({ net_usd: 30, fee_usd: 1.5, gross_usd: 31.5, own_usd: 12, payer_not_reported_usd: 8.5 });
    expect(op.pnl.customer_revenue_usd).toBe(10);
    expect(op.pnl.own_house_usage_usd).toBe(12);
    expect(op.pnl.net_usd).toBeCloseTo(9.5, 6);
    expect(op.pnl.net_if_unreported_is_revenue_usd).toBeCloseTo(18, 6);
  });

  test("an unverified node contributes nothing but its public credited sum", () => {
    const op = buildOperator({
      ...base,
      nodes: [node({ verified: false, via: "web" })],
      groups: [group({ usd: 50, market_state: MARKET_CHARGED, buyer_user: "u_c" })],
      settled: [{ node: "nodeAAAA", jobs: 1, net_usd: 99, fee_usd: 5, own_usd: 0 }],
    });
    expect(op.nodes[0]).toMatchObject({ credited_usd: 50, settled: null, profit_loss_usd: null });
    expect(op.totals.by_buyer).toMatchObject({ customer_usd: 0, unattributed_usd: 50 });
    expect(op.totals.unattributed_reasons).toEqual({ node_not_verified: 50 });
    expect(op.pnl.nodes_not_verified).toEqual(["nodeAAAA"]);
    expect(op.totals.settled).toMatchObject({ net_usd: 0 });
  });

  test("nothing is stated as paid out", () => {
    const op = buildOperator({ ...base, earnedSpendableUsd: 4.2, nodes: [node()], groups: [group({ usd: 3, market_state: MARKET_UNPAID, market_reason: "insufficient_balance", buyer_user: "u_c" })] });
    expect(op.payout).toMatchObject({ settled_to_coinpay_usd: null, credited_not_paid_out_usd: 4.2, not_payable_usd: 3, not_payable_reasons: { insufficient_balance: 3 } });
  });

  test("an account with no nodes is not an operator", () => {
    expect(buildOperator({ ...base, nodes: [], groups: [] }).active).toBe(false);
  });
});

describe("buildBuyer and the combined position", () => {
  const PEER = "12D3KooWSFxwveBjrGy4n1Djg3vpQD5aHPCXYCQHZWruffig7P4J";
  const bal = { linked: true, total_spendable_usd: 9, prepaid_available_usd: 5, earned_spendable_usd: 4, held_usd: 0 };

  test("spend by service, and what went to the account's own nodes", () => {
    const b = buildBuyer({
      fromMs: FROM,
      toMs: NOW,
      spend: [
        { kind: "rent.desktop", provider: "house", charges: 2, usd: 3 },
        { kind: "market.diffusion.txt2img", provider: `c0mpute:${PEER}`, charges: 4, usd: 2 },
        { kind: "scallion.relay", provider: "c0mpute:someoneElse", charges: 1, usd: 0.5 },
      ],
      ownPeers: new Set([PEER]),
      balance: bal,
      ledger: [
        { kind: "charge", amount_usd: 7, at: NOW - H },
        { kind: "topup", amount_usd: 20, at: NOW - 2 * H },
        { kind: "charge", amount_usd: 100, at: FROM - H },
      ],
      recordedSinceMs: FROM,
      free: [],
    });
    expect(b.active).toBe(true);
    expect(b.spend.recorded_usd).toBe(5.5);
    expect(b.spend.to_own_nodes_usd).toBe(2);
    expect(b.spend.by_service.map((s) => [s.service, s.usd])).toEqual([["rentals", 3], ["jobs", 2], ["scallion", 0.5]]);
    // The ledger has fewer rows than Infernet's page size, so it covers the window.
    expect(b.total_spend_usd).toBe(7);
    expect(b.unitemised_usd).toBe(1.5);
    expect(b.topups_usd).toBe(20);
  });

  test("a truncated ledger does not speak for the window", () => {
    const ledger = Array.from({ length: LEDGER_RECENT_LIMIT }, (_, i) => ({ kind: "charge", amount_usd: 1, at: NOW - i * 60_000 }));
    const b = buildBuyer({ fromMs: FROM, toMs: NOW, spend: [], ownPeers: new Set(), balance: bal, ledger, recordedSinceMs: null, free: [] });
    expect(b.ledger).toMatchObject({ covers_window: false });
    expect(b.total_spend_usd).toBeNull();
    expect(b.unitemised_usd).toBeNull();
  });

  test("buying from your own node nets out, except the fee", () => {
    const op = buildOperator({
      fromMs: FROM, toMs: NOW, viewerId: ME, buyers: new Map(), settled: null, marketSettlementLive: true, coinpayConnected: true, earnedSpendableUsd: null,
      nodes: [node({ monthly_usd: 0 })],
      groups: [group({ usd: 100, market_state: MARKET_CHARGED, buyer_user: "u_c" })],
    });
    const b = buildBuyer({
      fromMs: FROM, toMs: NOW, ownPeers: new Set([PEER]), balance: bal, ledger: null, recordedSinceMs: FROM, free: [],
      spend: [{ kind: "apps.usage", provider: `c0mpute:${PEER}`, charges: 1, usd: 20 }, { kind: "rent.gpu", provider: "house", charges: 1, usd: 30 }],
    });
    const c = combine(op, b)!;
    expect(c.own_node_spend_usd).toBe(20);
    expect(c.own_node_fee_usd).toBe(1);
    expect(c.external_spend_usd).toBe(31);
    expect(c.net_usd).toBeCloseTo(95 - 31, 6);
    expect(c.spend_complete).toBe(false);
  });

  test("someone who only buys, or only operates, has no combined position", () => {
    const op = buildOperator({ fromMs: FROM, toMs: NOW, viewerId: ME, buyers: new Map(), settled: null, marketSettlementLive: true, coinpayConnected: false, earnedSpendableUsd: null, nodes: [], groups: [] });
    const b = buildBuyer({ fromMs: FROM, toMs: NOW, spend: [{ kind: "rent.shell", provider: "house", charges: 1, usd: 5 }], ownPeers: new Set(), balance: null, ledger: null, recordedSinceMs: FROM, free: [] });
    expect(combine(op, b)).toBeNull();
    const idle = buildBuyer({ fromMs: FROM, toMs: NOW, spend: [], ownPeers: new Set(), balance: null, ledger: null, recordedSinceMs: null, free: [] });
    expect(idle.active).toBe(false);
  });
});

describe("small parts", () => {
  test("window", () => {
    expect(parseWindow("7d")).toBe("7d");
    expect(parseWindow("all")).toBe("all");
    expect(parseWindow("bogus")).toBe("30d");
    expect(parseWindow("constructor")).toBe("30d");
    expect(parseWindow(null)).toBe("30d");
  });
  test("charge kinds map to services", () => {
    expect(serviceOf("rent.gpu")).toBe("rentals");
    expect(serviceOf("chat.adapter")).toBe("chat_api");
    expect(serviceOf("market.tts.synthesize")).toBe("jobs");
    expect(serviceOf("apps.usage")).toBe("hosting");
    expect(serviceOf("scallion.relay")).toBe("scallion");
    expect(serviceOf("something.new")).toBe("other");
  });
  test("only a charge Infernet confirmed is noted", () => {
    const body = JSON.stringify({ idem_key: "k1", kind: "rent.shell", cost_usd: 5, provider: "house", meta: {} });
    expect(spendFromCharge("sub1", body, { data: { charged: true } }, 7)).toEqual({ subject: "sub1", idem_key: "k1", kind: "rent.shell", provider: "house", cost_usd: 5, at: 7 });
    expect(spendFromCharge("sub1", body, { charged: true }, 7)?.cost_usd).toBe(5);
    expect(spendFromCharge("sub1", body, { data: { charged: false, reason: "insufficient_balance" } })).toBeNull();
    expect(spendFromCharge("sub1", body, { data: { charged: false, reason: "already_charged" } })).toBeNull();
    expect(spendFromCharge(null, body, { charged: true })).toBeNull();
    expect(spendFromCharge("sub1", "not json", { charged: true })).toBeNull();
    expect(spendFromCharge("sub1", JSON.stringify({ kind: "x", cost_usd: -1, idem_key: "k" }), { charged: true })).toBeNull();
  });
});
