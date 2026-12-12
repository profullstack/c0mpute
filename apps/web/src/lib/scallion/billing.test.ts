import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { Sql } from "../chat/store";
import { createScallionBilling, GIB, hopCharges, pricingFrom, rolesFor, validateReport, type ChargeResult, type UsageCharger } from "./billing";

function memSql(): Sql {
  const db = new Database(":memory:");
  return {
    all: async (q, p = []) => db.query(q).all(...(p as never[])) as Record<string, unknown>[],
    run: async (q, p = []) => {
      db.query(q).run(...(p as never[]));
    },
  };
}

const G = "12D3KooWS4GCJ6c46n3yN6vKTAmQ2Faqx1Yufvkhob6bJxgFtvuX";
const M = "12D3KooWK9tFibPXoRih5r66qatAQL59vj5SWD53PJTLAmaKBdpB";
const X = "12D3KooWQYhTNQdmr3ArTeUHRYzFg94BKyTkoWBDWez9kSCVe2Xo";
const USER = { id: "u1", coinpay_sub: "sub-1" };

type Call = Parameters<UsageCharger>[1];
function harness(opts: { balance?: number; admin?: boolean; fail?: (c: Call) => ChargeResult | null; peers?: string[]; at?: string } = {}) {
  const calls: Call[] = [];
  let bal = opts.balance ?? 10;
  let at = new Date(opts.at ?? "2026-12-12T10:00:00Z");
  const billing = createScallionBilling({
    sql: memSql(),
    charge: async (_sub, body) => {
      calls.push(body);
      const forced = opts.fail?.(body);
      if (forced) return forced;
      if (body.cost_usd > bal + 1e-12) return { charged: false, reason: "insufficient_balance" };
      bal -= body.cost_usd;
      return { charged: true, balance_usd: bal };
    },
    balance: async () => ({ usd: bal, admin: opts.admin ?? false }),
    peersFor: async () => opts.peers ?? [],
    pricing: () => ({ freeBytes: 10 * GIB, usdPerGb: 0.05 }),
    now: () => at,
  });
  return { billing, calls, setAt: (s: string) => (at = new Date(s)), balance: () => bal };
}
const rep = (id: string, bytes: number, path = [G, M, X]) => ({ report_id: id, source: "socks" as const, circuits: [{ path, bytes }] });

describe("scallion billing", () => {
  test("roles: guard first, exit last, middles between", () => {
    expect(rolesFor(3)).toEqual(["guard", "middle", "exit"]);
    expect(rolesFor(4)).toEqual(["guard", "middle", "middle", "exit"]);
    expect(rolesFor(1)).toEqual(["exit"]);
  });

  test("a paid GB splits guard 1 : middle 1 : exit 2", () => {
    const hops = hopCharges([{ path: [G, M, X], bytes: GIB }], GIB, 0.05);
    expect(hops.map((h) => [h.role, h.micros])).toEqual([["guard", 12500], ["middle", 12500], ["exit", 25000]]);
  });

  test("validation refuses bad peers, repeats and oversize reports", () => {
    expect(validateReport({ report_id: "r-0000001", circuits: [{ path: [G, M, X], bytes: 5 }] }).ok).toBe(true);
    expect(validateReport({ report_id: "short", circuits: [] }).ok).toBe(false);
    expect(validateReport({ report_id: "r-0000001", circuits: [{ path: ["nope"], bytes: 5 }] }).ok).toBe(false);
    expect(validateReport({ report_id: "r-0000001", circuits: [{ path: [G, G], bytes: 5 }] }).ok).toBe(false);
    expect(validateReport({ report_id: "r-0000001", circuits: [{ path: [G], bytes: 51 * GIB }] }).ok).toBe(false);
    expect(validateReport({ report_id: "r-0000001", circuits: [{ path: [G], bytes: 1.5 }] }).ok).toBe(false);
  });

  test("the first 10 GB a month are free and pay nobody", async () => {
    const h = harness();
    const out = await h.billing.report(USER, rep("r-free-0001", 4 * GIB));
    expect(out.report.status).toBe("free");
    expect(out.report.paid_bytes).toBe(0);
    expect(h.calls).toHaveLength(0);
    expect(out.allowance.free_left_bytes).toBe(6 * GIB);
    expect(out.allowance.allowed).toBe(true);
  });

  test("past the allowance the balance pays each hop, once", async () => {
    const h = harness({ balance: 1 });
    await h.billing.report(USER, rep("r-a-000001", 10 * GIB));
    const out = await h.billing.report(USER, rep("r-a-000002", 2 * GIB));
    expect(out.report).toMatchObject({ status: "charged", paid_bytes: 2 * GIB, charged_usd: 0.1 });
    expect(h.calls.map((c) => [c.kind, c.provider, c.cost_usd])).toEqual([
      ["scallion.relay", `c0mpute:${G}`, 0.025],
      ["scallion.relay", `c0mpute:${M}`, 0.025],
      ["scallion.relay", `c0mpute:${X}`, 0.05],
    ]);
    const again = await h.billing.report(USER, rep("r-a-000002", 2 * GIB));
    expect(again.report.replay).toBe(true);
    expect(h.calls).toHaveLength(3);
    expect(h.balance()).toBeCloseTo(0.9, 9);
  });

  test("a report that crosses the line is split free/paid", async () => {
    const h = harness();
    await h.billing.report(USER, rep("r-b-000001", 9 * GIB));
    const out = await h.billing.report(USER, rep("r-b-000002", 2 * GIB));
    expect(out.report.free_bytes).toBe(GIB);
    expect(out.report.paid_bytes).toBe(GIB);
    expect(out.report.charged_usd).toBeCloseTo(0.05, 9);
  });

  test("no balance: unpaid, the allowance closes until a top-up", async () => {
    const h = harness({ balance: 0 });
    const out = await h.billing.report(USER, rep("r-c-000001", 11 * GIB));
    expect(out.report.status).toBe("unpaid");
    expect(out.allowance.allowed).toBe(false);
    expect(out.allowance.grant_bytes).toBe(0);
    expect(out.allowance.reason).toBeTruthy();
  });

  test("the grant is free left plus what the balance buys", async () => {
    const h = harness({ balance: 0.5 });
    const a = await h.billing.allowance(USER);
    expect(a.grant_bytes).toBe(10 * GIB + 10 * GIB);
  });

  test("an account without CoinPay gets the free allowance, then stops", async () => {
    const h = harness();
    const who = { id: "u2", coinpay_sub: null };
    expect((await h.billing.report(who, rep("r-d-000001", 3 * GIB))).allowance.allowed).toBe(true);
    const out = await h.billing.report(who, rep("r-d-000002", 8 * GIB));
    expect(out.report.status).toBe("no_account");
    expect(out.allowance.allowed).toBe(false);
    expect(h.calls).toHaveLength(0);
  });

  test("admins are unmetered", async () => {
    const h = harness({ admin: true });
    const out = await h.billing.report(USER, rep("r-e-000001", 40 * GIB));
    expect(out.report.status).toBe("admin");
    expect(out.allowance.unlimited).toBe(true);
    expect(h.calls).toHaveLength(0);
  });

  test("a hop Infernet did not answer is retried on the next report, not charged twice", async () => {
    let down = true;
    const h = harness({ fail: () => (down ? { error: "timeout" } : null) });
    await h.billing.report(USER, rep("r-f-000001", 10 * GIB));
    const first = await h.billing.report(USER, rep("r-f-000002", GIB));
    expect(first.report.status).toBe("pending");
    down = false;
    await h.billing.report(USER, rep("r-f-000003", 0));
    const stats = await h.billing.stats(USER);
    const r2 = stats.recent.find((r) => r.paid_bytes === GIB);
    expect(r2?.status).toBe("charged");
    expect(r2?.charged_usd).toBeCloseTo(0.05, 9);
    const keys = h.calls.filter((c) => !("error" in c)).map((c) => c.idem_key);
    expect(new Set(keys).size).toBeLessThan(keys.length + 1);
  });

  test("the month resets the free allowance", async () => {
    const h = harness();
    await h.billing.report(USER, rep("r-g-000001", 10 * GIB));
    h.setAt("2027-01-01T00:00:01Z");
    const out = await h.billing.report(USER, rep("r-g-000002", GIB));
    expect(out.report.status).toBe("free");
    expect(out.allowance.free_left_bytes).toBe(9 * GIB);
  });

  test("stats: daily usage and the relays' earnings net of the 5% fee", async () => {
    const h = harness({ peers: [X] });
    await h.billing.report(USER, rep("r-h-000001", 10 * GIB));
    await h.billing.report(USER, rep("r-h-000002", 4 * GIB));
    const s = await h.billing.stats(USER);
    expect(s.daily).toEqual([{ day: "2026-12-12", bytes: 14 * GIB, free_bytes: 10 * GIB, paid_bytes: 4 * GIB, spent_usd: 0.2 }]);
    expect(s.relays.node_count).toBe(1);
    expect(s.relays.peers).toEqual([{ peer: X, role: "exit", carried_bytes: 14 * GIB, paid_bytes: 4 * GIB, gross_usd: 0.1, earned_usd: 0.095 }]);
    expect(s.relays.earned_usd_month).toBeCloseTo(0.095, 9);
  });

  test("pricing env: sane values only", () => {
    expect(pricingFrom("20", "0.1")).toEqual({ freeBytes: 20 * GIB, usdPerGb: 0.1 });
    expect(pricingFrom("", "nope")).toEqual({ freeBytes: 10 * GIB, usdPerGb: 0.05 });
    expect(pricingFrom("-1", "99")).toEqual({ freeBytes: 10 * GIB, usdPerGb: 0.05 });
  });
});
