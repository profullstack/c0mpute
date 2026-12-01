import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { Sql } from "../chat/store";
import { createHouseSpend, HOUSE_SPEND_CAP_USD, houseSpendCap, houseSpendKeyMatches, withHouseSpend } from "./house-spend";

describe("house spend key", () => {
  const key = "hsk_" + "a".repeat(40);
  test("matches only the configured key as a bearer", () => {
    expect(houseSpendKeyMatches(`Bearer ${key}`, key)).toBe(true);
    expect(houseSpendKeyMatches(`bearer ${key}`, key)).toBe(true);
    expect(houseSpendKeyMatches(`Bearer ${key}x`, key)).toBe(false);
    expect(houseSpendKeyMatches(key, key)).toBe(false);
    expect(houseSpendKeyMatches(null, key)).toBe(false);
  });
  test("off when unset or shorter than 32 characters", () => {
    expect(houseSpendKeyMatches("Bearer ", "")).toBe(false);
    expect(houseSpendKeyMatches("Bearer short", "short")).toBe(false);
    expect(houseSpendKeyMatches(`Bearer ${key}`, undefined)).toBe(false);
  });
});

function memSql(): Sql {
  const db = new Database(":memory:");
  return {
    all: async (q, p = []) => db.query(q).all(...(p as never[])) as Record<string, unknown>[],
    run: async (q, p = []) => {
      db.query(q).run(...(p as never[]));
    },
  };
}

function setup(cap?: number) {
  let t = Date.parse("2026-12-01T00:00:00Z");
  let n = 0;
  const lines: string[] = [];
  const sql = memSql();
  const guard = createHouseSpend({
    sql,
    cap: cap === undefined ? undefined : () => cap,
    now: () => new Date(t),
    id: () => `s${++n}`,
    log: (l) => lines.push(l),
  });
  return { guard, sql, lines, advance: (ms: number) => (t += ms) };
}

const order = (id: string, cost: number, cleared = cost) => ({ order_id: id, purpose: "vast:test", cost_usd: cost, cleared_usd: cleared, payment_ref: `charge:${id}` });

describe("house spend guard", () => {
  test("the cap is $5/day and the env can only lower it", () => {
    expect(HOUSE_SPEND_CAP_USD).toBe(5);
    expect(houseSpendCap(undefined)).toBe(5);
    expect(houseSpendCap("")).toBe(5);
    expect(houseSpendCap("2")).toBe(2);
    expect(houseSpendCap("0")).toBe(0);
    expect(houseSpendCap("25")).toBe(5);
    expect(houseSpendCap("-1")).toBe(5);
    expect(houseSpendCap("abc")).toBe(5);
  });

  test("a cap passed above $5 is still held to $5", async () => {
    const { guard } = setup(25);
    const d = await guard.authorize(order("o1", 6));
    expect(d.allowed).toBe(false);
    expect(d.allowed === false && d.reason).toBe("daily_cap");
    expect(d.cap_usd).toBe(5);
  });

  test("a spend over $5 is refused, dry run or not, and the dry run writes nothing", async () => {
    const { guard, sql } = setup();
    const dry = await guard.authorize(order("big", 5.01), { dry_run: true });
    expect(dry.allowed).toBe(false);
    expect(dry.allowed === false && dry.reason).toBe("daily_cap");
    expect(dry.dry_run).toBe(true);
    expect((await sql.all(`SELECT * FROM house_spend`)).length).toBe(0);
    const real = await guard.authorize(order("big", 5.01));
    expect(real.allowed === false && real.reason).toBe("daily_cap");
    // The refusal is logged as a row.
    expect((await sql.all(`SELECT status, reason FROM house_spend`))[0]).toEqual({ status: "refused", reason: "daily_cap" });
  });

  test("a spend needs a cleared customer payment covering it", async () => {
    const { guard } = setup();
    const d = await guard.authorize(order("o1", 1, 0.99));
    expect(d.allowed === false && d.reason).toBe("uncleared");
    expect((await guard.authorize(order("o1", 1, 0))).allowed).toBe(false);
    expect((await guard.authorize(order("o1", 1, 1))).allowed).toBe(true);
  });

  test("spends add up over 24h, then the window rolls", async () => {
    const { guard, advance } = setup();
    expect((await guard.authorize(order("a", 2))).allowed).toBe(true);
    expect((await guard.authorize(order("b", 2))).allowed).toBe(true);
    const c = await guard.authorize(order("c", 1.5));
    expect(c.allowed === false && c.reason).toBe("daily_cap");
    expect(c.spent_24h_usd).toBe(4);
    expect((await guard.authorize(order("d", 1))).allowed).toBe(true); // exactly $5
    expect((await guard.authorize(order("e", 0.01))).allowed).toBe(false);
    advance(24 * 3600_000 + 1);
    expect((await guard.authorize(order("e", 0.01))).allowed).toBe(true);
  });

  test("one live spend per order: a retry is a replay, not a second spend", async () => {
    const { guard } = setup();
    const a = await guard.authorize(order("o1", 3));
    const b = await guard.authorize(order("o1", 3));
    expect(a.allowed && b.allowed).toBe(true);
    expect(b.allowed && b.replay).toBe(true);
    expect(await guard.spent24h()).toBe(3);
  });

  test("a released spend frees the cap; settle and release only move a reservation", async () => {
    const { guard } = setup();
    const a = await guard.authorize(order("o1", 4));
    if (!a.allowed) throw new Error("expected allowed");
    expect((await guard.authorize(order("o2", 4))).allowed).toBe(false);
    expect(await guard.release(a.id, "boot failed")).toBe(true);
    expect(await guard.settle(a.id)).toBe(false);
    const b = await guard.authorize(order("o2", 4));
    if (!b.allowed) throw new Error("expected allowed");
    expect(await guard.settle(b.id)).toBe(true);
    expect(await guard.release(b.id, "late")).toBe(false);
    expect(await guard.spent24h()).toBe(4);
  });

  test("invalid requests are refused", async () => {
    const { guard } = setup();
    for (const bad of [order("", 1), order("x", 0), order("x", -1), order("x", Number.NaN), { ...order("x", 1), cleared_usd: -1 }]) {
      const d = await guard.authorize(bad);
      expect(d.allowed === false && d.reason).toBe("invalid");
    }
  });

  test("every decision is logged", async () => {
    const { guard, lines } = setup();
    await guard.authorize(order("o1", 1));
    await guard.authorize(order("o2", 9));
    await guard.authorize(order("o3", 1, 0));
    expect(lines.length).toBe(3);
    expect(lines[0]).toContain("allowed");
    expect(lines[1]).toContain("refused daily_cap");
    expect(lines[2]).toContain("refused uncleared");
  });

  test("withHouseSpend: buys only when allowed, refunds and releases when the start fails", async () => {
    const { guard } = setup();
    const refunds: string[] = [];
    let bought = 0;
    const ok = await withHouseSpend(guard, order("o1", 2), async () => ++bought, async (r) => void refunds.push(r));
    expect(ok.ok).toBe(true);
    const failed = await withHouseSpend(
      guard,
      order("o2", 2),
      async () => {
        throw new Error("no gpu");
      },
      async (r) => void refunds.push(r),
    );
    expect(failed.ok).toBe(false);
    expect(refunds).toEqual(["no gpu"]);
    expect(await guard.spent24h()).toBe(2); // the failed one was released
    const over = await withHouseSpend(guard, order("o3", 3.5), async () => ++bought, async (r) => void refunds.push(r));
    expect(over.ok).toBe(false);
    expect(bought).toBe(1); // refused: buy never ran
    expect(refunds.length).toBe(1); // nothing to refund: the buyer was never charged for a refused spend's purchase
  });

  test("status reports the cap, the 24h total and the house wallet", async () => {
    const { guard } = setup();
    await guard.authorize(order("o1", 1.25));
    const s = await guard.status();
    expect(s.cap_usd).toBe(5);
    expect(s.spent_24h_usd).toBe(1.25);
    expect(s.remaining_usd).toBe(3.75);
    expect(s.wallet.address).toBe("0x387266C0992C365060fb8D697013ED23FCDE3389");
    expect(s.recent.length).toBe(1);
  });
});
