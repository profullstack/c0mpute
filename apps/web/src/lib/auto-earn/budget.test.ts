// The budget authority against an in-memory SQLite. These mirror the tests of
// node/crates/c0mpute-auto-earn/src/budget.rs: same scenarios, same reason codes.
import { describe, expect, test } from "bun:test";
import type { Sql } from "../chat/store";
import { createBudgetAuthority, type BudgetPolicyInput, type ChargeLine, type Fence, type ReserveRequest } from "./budget";
import { bucketsAt } from "./calendar";
import { AUTO_EARN_FEE_BPS, formatUsd, parseUsd } from "./money";
import { memSql, usd, utc } from "./harness.test";

const ACCT = "acct-1";
const LA = "America/Los_Angeles";

const policy = (daily: string | null, weekly: string | null, monthly: string | null, more: Partial<BudgetPolicyInput> = {}): BudgetPolicyInput => ({
  timezone: LA,
  week_starts: "monday",
  daily: daily === null ? null : usd(daily),
  weekly: weekly === null ? null : usd(weekly),
  monthly: monthly === null ? null : usd(monthly),
  ...more,
});

const prepaid = (op: string, amount: string, more: Partial<ReserveRequest> = {}): ReserveRequest => ({
  op_id: op,
  trade_id: `trade-${op}`,
  route: "vast->c0mpute",
  node: "node-a",
  lines: [{ at_utc: 0, amount: usd(amount), kind: "prepaid" }],
  collateral: 0,
  available_cash: usd("100000"),
  ...more,
});

function world(start: number, sql: Sql = memSql()) {
  const clock = { t: start };
  const b = createBudgetAuthority({ sql, now: () => clock.t });
  return { sql, clock, b };
}

async function fenceFor(b: ReturnType<typeof createBudgetAuthority>, holder = "authority", lease = 3600): Promise<Fence> {
  const f = await b.acquire(ACCT, holder, lease);
  if (!f.ok) throw new Error(`acquire refused: ${f.refusal.code}`);
  return { holder: f.holder, epoch: f.epoch };
}
const code = (r: { ok: boolean; refusal?: { code: string } }) => (r.ok ? "ok" : r.refusal!.code);
const period = (s: Awaited<ReturnType<ReturnType<typeof createBudgetAuthority>["status"]>>, p: string) => s.periods.find((x) => x.period === p)!;

/** Metered lines for a rental, one per local day it touches (what the node sends). */
function meteredLines(start: number, end: number, ratePerHour: number): ChargeLine[] {
  const byDay = new Map<number, number>();
  for (let t = start; t < end; t += 3600) {
    const day = Math.max(bucketsAt(LA, "monday", t).daily.start_utc, start);
    byDay.set(day, (byDay.get(day) ?? 0) + ratePerHour);
  }
  return [...byDay].map(([at_utc, amount]) => ({ at_utc, amount, kind: "metered" as const }));
}

describe("money", () => {
  test("the one platform fee is the market fee", () => {
    expect(AUTO_EARN_FEE_BPS).toBe(500);
  });
  test("USD strings parse strictly to micro-USD", () => {
    expect(parseUsd("25")).toBe(25_000_000);
    expect(parseUsd("0.50")).toBe(500_000);
    expect(parseUsd("0.000001")).toBe(1);
    expect(parseUsd("0")).toBe(0);
    for (const bad of ["", " ", "-1", "+1", "1e3", "1.", ".5", "1.0000001", "1,000", "0x10", "NaN", "99999999999999999999"]) expect(parseUsd(bad)).toBeNull();
    expect(parseUsd(25 as unknown)).toBeNull();
    expect(formatUsd(usd("1.40"))).toBe("1.40");
    expect(formatUsd(usd("0.004"))).toBe("0.004");
    expect(formatUsd(usd("12"))).toBe("12.00");
  });
});

describe("auto-earn budget authority", () => {
  // PRD acceptance: caps 25/100/300 with 20, 96 and 297 posted leave 3. Two
  // nodes race for 2 each and exactly one wins. Its call times out and the
  // hold stays. Confirmed at 1.60, 1.40 is left. A daily reset alone does not
  // lift the monthly limit.
  test("the PRD three-cap race", async () => {
    const now = utc(2026, 12, 23, 20, 0); // Wednesday noon in Los Angeles
    const { sql, clock, b } = world(now);
    expect((await b.setPolicy(ACCT, policy("25", "100", "300"), "operator")).ok).toBe(true);
    expect(await b.postUnreserved(ACCT, "inv-month", usd("201"), utc(2026, 12, 10, 20, 0), "history")).toEqual({ ok: true, recorded: true });
    expect(await b.postUnreserved(ACCT, "inv-week", usd("76"), utc(2026, 12, 21, 20, 0), "history")).toEqual({ ok: true, recorded: true });
    expect(await b.postUnreserved(ACCT, "inv-day", usd("20"), utc(2026, 12, 23, 18, 0), "history")).toEqual({ ok: true, recorded: true });
    expect(await b.postUnreserved(ACCT, "inv-day", usd("20"), utc(2026, 12, 23, 18, 0), "again")).toEqual({ ok: true, recorded: false });
    let s = await b.status(ACCT);
    expect(period(s, "daily").posted).toBe(usd("20"));
    expect(period(s, "weekly").posted).toBe(usd("96"));
    expect(period(s, "monthly").posted).toBe(usd("297"));
    expect(period(s, "daily").key).toBe("daily:2026-12-23");
    expect(period(s, "weekly").key).toBe("weekly:2026-12-21");
    expect(period(s, "monthly").key).toBe("monthly:2026-12");
    expect(period(s, "monthly").next_reset_utc).toBe(utc(2027, 1, 1, 8, 0));
    expect(s.remaining_authority).toBe(usd("3"));
    expect(s.purchases_enabled).toBe(true);

    // Two nodes, each with its own authority instance over the same database.
    // Each node holds its own lease: neither blocks the other, and both draw on the one ledger.
    const fenceA = await fenceFor(b, "node-a#1");
    const fenceB = await fenceFor(b, "node-b#1");
    expect([fenceA.epoch, fenceB.epoch]).toEqual([1, 1]);
    const fence = fenceA;
    const other = createBudgetAuthority({ sql, now: () => clock.t });
    const results = await Promise.all([
      b.reserve(ACCT, prepaid("op-node-a", "2", { node: "node-a" }), fenceA),
      other.reserve(ACCT, prepaid("op-node-b", "2", { node: "node-b" }), fenceB),
    ]);
    expect(results.filter((r) => r.ok).length).toBe(1);
    const lost = results.find((r) => !r.ok)!;
    expect(code(lost)).toBe("budget_monthly_exhausted");
    const winner = (results.find((r) => r.ok) as { ok: true; hold: { op_id: string } }).hold.op_id;
    expect((await b.status(ACCT)).remaining_authority).toBe(usd("1"));

    // The winner's call times out: the hold persists.
    clock.t = now + 30;
    expect(await b.markUncertain(ACCT, winner)).toEqual({ ok: true });
    s = await b.status(ACCT);
    expect(s.remaining_authority).toBe(usd("1"));
    expect(s.uncertain_holds).toBe(1);
    expect(s.open_holds).toBe(1);
    expect(s.worst_case_liability).toBe(usd("2"));
    // The loser still cannot fit 2.
    clock.t = now + 31;
    const late = await b.reserve(ACCT, prepaid("op-late", "2"), fence);
    expect(code(late)).toBe("budget_monthly_exhausted");
    expect(late.ok ? null : late.refusal).toMatchObject({ period: "monthly", key: "monthly:2026-12", cap: usd("300"), posted: usd("297"), reserved: usd("2"), requested: usd("2") });

    // Read back and confirmed at 1.60: the unused 0.40 is released.
    clock.t = now + 60;
    expect(await b.post(ACCT, winner, "charge-1", usd("1.60"), "confirmed_final")).toEqual({ ok: true, released: usd("0.40"), duplicate: false });
    expect((await b.status(ACCT)).remaining_authority).toBe(usd("1.40"));
    expect((await b.hold(ACCT, winner))!.state).toBe("closed");

    // Next day: the daily bucket is fresh, the monthly one is not.
    const tomorrow = utc(2026, 12, 24, 20, 0);
    clock.t = tomorrow;
    s = await b.status(ACCT);
    expect(period(s, "daily").remaining).toBe(usd("25"));
    expect(period(s, "monthly").remaining).toBe(usd("1.40"));
    expect(s.remaining_authority).toBe(usd("1.40"));
    const fence2 = await fenceFor(b, "node-b#1");
    expect(code(await b.reserve(ACCT, prepaid("op-next-day", "2"), fence2))).toBe("budget_monthly_exhausted");
    expect((await b.reserve(ACCT, prepaid("op-next-day-small", "1.40"), fence2)).ok).toBe(true);
    s = await b.status(ACCT);
    expect(s.remaining_authority).toBe(0);
    // The month is exactly full, never over.
    expect(period(s, "monthly").posted + period(s, "monthly").reserved).toBe(usd("300"));
  });

  test("50 concurrent reservations of 1.00 against 7.00 left: exactly 7 fit", async () => {
    const now = utc(2026, 12, 23, 20, 0);
    const { sql, clock, b } = world(now);
    await b.setPolicy(ACCT, policy("10", null, null), "operator");
    await b.postUnreserved(ACCT, "spent", usd("3"), now - 60, "history");
    // Five nodes, each with its own lease.
    const fences: Fence[] = [];
    for (let n = 0; n < 5; n++) fences.push(await fenceFor(b, `node-${n}#1`));
    // Half the callers are a second process: another authority instance on the same database.
    const b2 = createBudgetAuthority({ sql, now: () => clock.t });
    const results = await Promise.all(Array.from({ length: 50 }, (_, i) => (i % 2 ? b2 : b).reserve(ACCT, prepaid(`op-${i}`, "1", { node: `node-${i % 5}` }), fences[i % 5])));
    expect(results.filter((r) => r.ok).length).toBe(7);
    for (const r of results) if (!r.ok) expect(r.refusal.code).toBe("budget_daily_exhausted");
    const s = await b.status(ACCT);
    expect(s.periods[0].reserved).toBe(usd("7"));
    expect(s.remaining_authority).toBe(0);
    expect(s.open_holds).toBe(7);
    expect(s.authorities.map((a) => [a.scope, a.epoch])).toEqual([0, 1, 2, 3, 4].map((n) => [`node-${n}`, 1]));
    // Nothing half-made is left behind.
    expect((await sql.all(`SELECT COUNT(*) AS n FROM ae_holds`))[0].n).toBe(7);
    expect((await sql.all(`SELECT COUNT(*) AS n FROM ae_hold_lines`))[0].n).toBe(7);
  });

  test("racing orders of different sizes and collateral never pass a cap", async () => {
    const now = utc(2026, 12, 23, 20, 0);
    const { sql, clock, b } = world(now);
    await b.setPolicy(ACCT, policy("10", "12", "300", { max_locked_collateral: usd("5") }), "operator");
    const fence = await fenceFor(b);
    const b2 = createBudgetAuthority({ sql, now: () => clock.t });
    const sizes = ["3", "4", "2.50", "1", "6", "0.75", "5", "2", "3.25", "1.5"];
    const results = await Promise.all(
      Array.from({ length: 40 }, (_, i) => (i % 2 ? b2 : b).reserve(ACCT, prepaid(`op-${i}`, sizes[i % sizes.length], { collateral: usd("2"), available_cash: usd("9.5") }), fence)),
    );
    expect(results.some((r) => r.ok)).toBe(true);
    const s = await b.status(ACCT);
    expect(s.periods[0].reserved <= usd("10")).toBe(true);
    expect(s.locked_collateral <= usd("5")).toBe(true);
    expect(s.reserved_total + s.locked_collateral <= usd("9.5")).toBe(true);
    const held = results.filter((r) => r.ok).reduce((t, r) => t + (r.ok ? r.hold.request_total : 0), 0);
    expect(held).toBe(s.reserved_total);
  });

  test("no policy, no caps or unknown cash disables purchases", async () => {
    const now = utc(2026, 12, 23, 20, 0);
    {
      const { b } = world(now);
      const fence = await fenceFor(b, "a", 60);
      const r = await b.reserve(ACCT, prepaid("op", "0.01"), fence);
      expect(code(r)).toBe("budget_no_policy");
      const s = await b.status(ACCT);
      expect(s.purchases_enabled).toBe(false);
      expect(s.disabled_reason).toBe("no budget policy");
      expect(s.remaining_authority).toBeNull();
      expect(s.periods).toEqual([]);
    }
    {
      const { b } = world(now);
      await b.setPolicy(ACCT, policy(null, null, null), "operator");
      const fence = await fenceFor(b, "a", 60);
      expect(code(await b.reserve(ACCT, prepaid("op", "0.01"), fence))).toBe("budget_no_caps");
      expect((await b.status(ACCT)).remaining_authority).toBeNull();
      expect((await b.status(ACCT)).purchases_enabled).toBe(false);
      // A collateral-only order spends nothing: it needs no spend cap, only room under the collateral limit.
      expect(code(await b.reserve(ACCT, prepaid("bid", "0", { collateral: usd("1") }), fence))).toBe("collateral_cap_exhausted");
      await b.setPolicy(ACCT, policy(null, null, null, { max_locked_collateral: usd("1") }), "operator");
      expect((await b.reserve(ACCT, prepaid("bid", "0", { collateral: usd("1") }), fence)).ok).toBe(true);
      expect(code(await b.reserve(ACCT, prepaid("bid-2", "0.01", { collateral: 0 }), fence))).toBe("budget_no_caps");
    }
    {
      // An explicit zero forbids new spend; an omitted period adds no limit.
      const { b } = world(now);
      await b.setPolicy(ACCT, policy("0", null, "300"), "operator");
      const fence = await fenceFor(b, "a", 60);
      expect(code(await b.reserve(ACCT, prepaid("op", "0.01"), fence))).toBe("budget_daily_exhausted");
    }
    {
      const { b } = world(now);
      await b.setPolicy(ACCT, policy("25", null, null), "operator");
      const fence = await fenceFor(b, "a", 60);
      expect(code(await b.reserve(ACCT, prepaid("op", "1", { available_cash: null }), fence))).toBe("cash_unknown");
      expect(code(await b.reserve(ACCT, prepaid("op", "1", { available_cash: undefined }), fence))).toBe("cash_unknown");
      const short = await b.reserve(ACCT, prepaid("op", "1", { available_cash: usd("0.99") }), fence);
      expect(short.ok ? null : short.refusal).toMatchObject({ code: "cash_short", available: usd("0.99"), needed: usd("1") });
      expect((await b.reserve(ACCT, prepaid("op", "1", { available_cash: usd("1") }), fence)).ok).toBe(true);
      // Cash must cover what is already held as well.
      expect(code(await b.reserve(ACCT, prepaid("op2", "1", { available_cash: usd("1.50") }), fence))).toBe("cash_short");
    }
    {
      // A stored zone the runtime does not know: history is kept, nothing is bought.
      const { sql, b } = world(now);
      await b.setPolicy(ACCT, policy("25", null, null), "operator");
      const fence = await fenceFor(b, "a", 60);
      await sql.run(`UPDATE ae_budget_policy SET timezone = 'Mars/Olympus_Mons' WHERE account = ?`, [ACCT]);
      expect(code(await b.reserve(ACCT, prepaid("op", "1"), fence))).toBe("budget_no_policy");
      expect((await b.status(ACCT)).purchases_enabled).toBe(false);
    }
  });

  test("a retry with the same operation id holds once", async () => {
    const now = utc(2026, 12, 23, 20, 0);
    const { clock, b } = world(now);
    await b.setPolicy(ACCT, policy("25", null, null), "operator");
    const fence = await fenceFor(b, "a", 600);
    const first = await b.reserve(ACCT, prepaid("op-1", "10"), fence);
    clock.t = now + 5;
    const again = await b.reserve(ACCT, prepaid("op-1", "10"), fence);
    expect(first.ok && again.ok && again.replay).toBe(true);
    expect(first.ok && again.ok ? again.hold : null).toEqual(first.ok ? first.hold : null);
    expect((await b.status(ACCT)).reserved_total).toBe(usd("10"));
    clock.t = now + 6;
    expect(code(await b.reserve(ACCT, prepaid("op-1", "11"), fence))).toBe("op_id_reused");
    expect(code(await b.reserve(ACCT, prepaid("", "1"), fence))).toBe("op_id_empty");
    expect(code(await b.reserve(ACCT, prepaid("  ", "1"), fence))).toBe("op_id_empty");
    // The same id sent twice at once still holds once.
    const twins = await Promise.all([b.reserve(ACCT, prepaid("op-twin", "5"), fence), b.reserve(ACCT, prepaid("op-twin", "5"), fence)]);
    expect(twins.every((r) => r.ok)).toBe(true);
    expect((await b.status(ACCT)).reserved_total).toBe(usd("15"));
    // Another account cannot use, read or act on this account's operation id.
    await b.setPolicy("acct-2", policy("25", null, null), "operator");
    const f2 = await b.acquire("acct-2", "x", 600);
    expect(code(await b.reserve("acct-2", prepaid("op-1", "10"), { holder: "x", epoch: f2.ok ? f2.epoch : 0 }))).toBe("op_id_reused");
    expect(await b.hold("acct-2", "op-1")).toBeNull();
    expect(code(await b.post("acct-2", "op-1", "steal", usd("1")))).toBe("unknown_hold");
    expect(code(await b.markUncertain("acct-2", "op-1"))).toBe("unknown_hold");
    // A duplicated charge delivery posts once.
    clock.t = now + 10;
    expect(await b.post(ACCT, "op-1", "c1", usd("4"))).toEqual({ ok: true, released: 0, duplicate: false });
    clock.t = now + 11;
    expect(await b.post(ACCT, "op-1", "c1", usd("4"))).toEqual({ ok: true, released: 0, duplicate: true });
    const s = await b.status(ACCT);
    expect(s.periods[0].posted).toBe(usd("4"));
    expect(s.reserved_total).toBe(usd("11"));
    expect((await b.hold(ACCT, "op-1"))!.state).toBe("confirmed");
    // Two different charges on one hold at once both land, each once.
    await Promise.all([b.post(ACCT, "op-1", "c2", usd("1")), b.post(ACCT, "op-1", "c3", usd("2")), b.post(ACCT, "op-1", "c2", usd("1"))]);
    const h = (await b.hold(ACCT, "op-1"))!;
    expect(h.posted).toBe(usd("7"));
    expect(h.lines[0].remaining).toBe(usd("3"));
  });

  test("a charge above its hold is still posted, as an overrun", async () => {
    const now = utc(2026, 12, 23, 20, 0);
    const { b } = world(now);
    await b.setPolicy(ACCT, policy("25", null, null), "operator");
    const fence = await fenceFor(b);
    await b.reserve(ACCT, prepaid("op-1", "2"), fence);
    expect(await b.post(ACCT, "op-1", "c1", usd("3"), "confirmed_final")).toEqual({ ok: true, released: 0, duplicate: false });
    const s = await b.status(ACCT);
    expect(s.periods[0].posted).toBe(usd("3"));
    expect(s.periods[0].reserved).toBe(0);
    expect((await b.journal(ACCT)).some((j) => j.kind === "overrun" && j.amount === usd("1"))).toBe(true);
    expect(code(await b.post(ACCT, "op-1", "c2", usd("1")))).toBe("hold_closed");
    expect(code(await b.post(ACCT, "nope", "c3", usd("1")))).toBe("unknown_hold");
  });

  test("a superseded or partitioned daemon cannot create obligations", async () => {
    const now = utc(2026, 12, 23, 20, 0);
    const { clock, b } = world(now);
    await b.setPolicy(ACCT, policy("25", null, null), "operator");
    const old = await fenceFor(b, "node-a#1", 60);
    // While the first daemon's lease runs, a second instance of the SAME node cannot take over; the first renews under the same epoch.
    clock.t = now + 30;
    const refused = await b.acquire(ACCT, "node-a#2", 60);
    expect(refused.ok ? null : refused.refusal).toMatchObject({ code: "authority_not_holder", holder: "node-a#1" });
    expect((await fenceFor(b, "node-a#1", 30)).epoch).toBe(old.epoch);
    // Another node is never blocked: its scope has its own lease, starting at epoch 1.
    const nodeB = await fenceFor(b, "node-b#1", 600);
    expect(nodeB).toEqual({ holder: "node-b#1", epoch: 1 });
    expect((await b.reserve(ACCT, prepaid("op-b", "1", { node: "node-b" }), nodeB)).ok).toBe(true);
    // The first daemon is partitioned and stops renewing; its lease runs out.
    clock.t = now + 61;
    expect(code(await b.reserve(ACCT, prepaid("op-stale", "1"), old))).toBe("authority_lease_expired");
    const fresh = await fenceFor(b, "node-a#2", 60);
    expect(fresh.epoch).toBe(old.epoch + 1);
    // It comes back with its old fence: refused, and it cannot release either.
    clock.t = now + 62;
    const stale = await b.reserve(ACCT, prepaid("op-stale", "1"), old);
    expect(stale.ok ? null : stale.refusal).toMatchObject({ code: "authority_superseded", have: old.epoch, current: fresh.epoch });
    expect(code(await b.reserve(ACCT, prepaid("op-stale", "1"), { holder: "node-a#1", epoch: fresh.epoch }))).toBe("authority_not_holder");
    expect((await b.reserve(ACCT, prepaid("op-live", "1"), fresh)).ok).toBe(true);
    clock.t = now + 63;
    expect(code(await b.release(ACCT, "op-live", "confirmed_not_created", old))).toBe("authority_superseded");
    expect((await b.status(ACCT)).reserved_total).toBe(usd("2"));
    // A fence for a scope that never acquired is refused, for reserve and for release.
    const forged = await b.reserve(ACCT, prepaid("op-forged", "1"), { holder: "node-z#1", epoch: 1 });
    expect(forged.ok ? null : forged.refusal).toMatchObject({ code: "authority_superseded", have: 1, current: 0 });
    expect(code(await b.release(ACCT, "op-live", "confirmed_not_created", { holder: "node-z#1", epoch: 1 }))).toBe("authority_superseded");
    // node-b's good fence is no use with node-a's holder name.
    expect(code(await b.reserve(ACCT, prepaid("op-x", "1"), { holder: "node-a#2", epoch: 7 }))).toBe("authority_superseded");
    clock.t = now + 64;
    expect(await b.release(ACCT, "op-live", "confirmed_not_created", fresh)).toEqual({ ok: true, released: usd("1") });
    const s = await b.status(ACCT);
    expect(s.reserved_total).toBe(usd("1"));
    expect(s.authorities).toEqual([
      { scope: "node-a", epoch: fresh.epoch, holder: "node-a#2", lease_until: now + 61 + 60 },
      { scope: "node-b", epoch: 1, holder: "node-b#1", lease_until: now + 30 + 600 },
    ]);
    // A holder with no "#" is its own scope.
    expect(await fenceFor(b, "solo", 60)).toEqual({ holder: "solo", epoch: 1 });
    expect((await b.status(ACCT)).authorities.length).toBe(3);
  });

  test("a clock rollback neither reopens a period nor buys", async () => {
    const day1 = utc(2026, 12, 23, 20, 0);
    const day2 = utc(2026, 12, 24, 20, 0);
    const { clock, b } = world(day1);
    await b.setPolicy(ACCT, policy("25", null, null), "operator");
    const fence = await fenceFor(b, "a", 10 * 86_400);
    expect((await b.reserve(ACCT, prepaid("d1", "25"), fence)).ok).toBe(true);
    clock.t = day2;
    expect((await b.reserve(ACCT, prepaid("d2", "25"), fence)).ok).toBe(true);
    // The clock jumps back a day: no third purchase in "yesterday".
    clock.t = day1;
    const back = await b.reserve(ACCT, prepaid("d1-again", "1"), fence);
    expect(back.ok ? null : back.refusal).toMatchObject({ code: "clock_untrusted", now: day1, high_water: day2 });
    expect(code(await b.acquire(ACCT, "a", 60))).toBe("clock_untrusted");
    expect((await b.status(ACCT)).periods[0].key).toBe("daily:2026-12-24");
    // Facts are still recorded while the clock is wrong.
    expect(await b.markUncertain(ACCT, "d1")).toEqual({ ok: true });
    expect((await b.post(ACCT, "d1", "c-d1", usd("5"))).ok).toBe(true);
    // A small step back is tolerated but still buckets in the latest day.
    clock.t = day2 - 60;
    expect(code(await b.reserve(ACCT, prepaid("d2-more", "1"), fence))).toBe("budget_daily_exhausted");
  });

  test("the optimizer cannot raise its own limits", async () => {
    const now = utc(2026, 12, 23, 20, 0);
    const { b } = world(now);
    expect(code(await b.setPolicy(ACCT, policy("25", "100", null), "optimizer"))).toBe("not_authorized");
    expect((await b.setPolicy(ACCT, policy("25", "100", null, { max_locked_collateral: usd("5") }), "operator")).ok).toBe(true);
    expect(code(await b.setPolicy(ACCT, policy("26", "100", null), "optimizer"))).toBe("not_authorized");
    expect(code(await b.setPolicy(ACCT, policy("25", null, null), "optimizer"))).toBe("not_authorized");
    expect(code(await b.setPolicy(ACCT, policy("25", "100", null, { max_locked_collateral: usd("6") }), "optimizer"))).toBe("not_authorized");
    expect(code(await b.setPolicy(ACCT, policy("25", "100", null, { timezone: "UTC" }), "optimizer"))).toBe("not_authorized");
    expect(code(await b.setPolicy(ACCT, policy("25", "100", null, { week_starts: "sunday" }), "optimizer"))).toBe("not_authorized");
    expect((await b.policy(ACCT))!.version).toBe(1);
    // Lowering a limit, and adding one where there was none, are both allowed.
    const lower = await b.setPolicy(ACCT, policy("10", "100", "200"), "optimizer");
    expect(lower.ok && lower.version).toBe(2);
    expect((await b.policy(ACCT))!.max_locked_collateral).toBe(usd("5"));
    const raise = await b.setPolicy(ACCT, policy("50", "100", null), "operator");
    expect(raise.ok && raise.version).toBe(3);
    expect((await b.policy(ACCT))!.daily).toBe(usd("50"));
    expect((await b.policyHistory(ACCT)).map((p) => [p.version, p.updated_by, p.daily])).toEqual([
      [3, "operator", usd("50")],
      [2, "optimizer", usd("10")],
      [1, "operator", usd("25")],
    ]);
  });

  test("a policy must be valid, in USD, and ask for nothing unsupported", async () => {
    const { b } = world(utc(2026, 12, 23, 20, 0));
    expect(code(await b.setPolicy(ACCT, policy("25", null, null, { timezone: "Mars/Olympus_Mons" }), "operator"))).toBe("invalid_policy");
    expect(code(await b.setPolicy(ACCT, policy("25", null, null, { currency: "EUR" }), "operator"))).toBe("invalid_policy");
    expect(code(await b.setPolicy(ACCT, { ...policy("25", null, null), week_starts: "funday" as never }, "operator"))).toBe("invalid_policy");
    expect(code(await b.setPolicy(ACCT, { ...policy(null, null, null), daily: 1.5 }, "operator"))).toBe("invalid_policy");
    expect(code(await b.setPolicy(ACCT, { ...policy(null, null, null), monthly: -1 }, "operator"))).toBe("invalid_policy");
    expect(code(await b.setPolicy(ACCT, policy("25", null, null, { carry_forward: true }), "operator"))).toBe("unsupported");
    expect(code(await b.setPolicy(ACCT, policy("25", null, null, { reinvest_revenue: true }), "operator"))).toBe("unsupported");
    expect(await b.policy(ACCT)).toBeNull();
  });

  test("a downward edit freezes new exposure and keeps what was spent", async () => {
    const now = utc(2026, 12, 23, 20, 0);
    const { clock, b } = world(now);
    await b.setPolicy(ACCT, policy("25", null, null), "operator");
    const fence = await fenceFor(b);
    await b.reserve(ACCT, prepaid("op-1", "20"), fence);
    clock.t = now + 1;
    await b.post(ACCT, "op-1", "c1", usd("15"));
    clock.t = now + 2;
    await b.setPolicy(ACCT, policy("10", null, null), "operator");
    // Posted 15 + reserved 5 against a cap of 10: nothing new, nothing lost.
    let s = await b.status(ACCT);
    expect(s.periods[0].posted).toBe(usd("15"));
    expect(s.periods[0].reserved).toBe(usd("5"));
    expect(s.remaining_authority).toBe(0);
    clock.t = now + 3;
    expect(code(await b.reserve(ACCT, prepaid("op-2", "0.01"), fence))).toBe("budget_daily_exhausted");
    // The covered obligation is still honored and posted.
    clock.t = now + 4;
    await b.post(ACCT, "op-1", "c2", usd("5"), "confirmed_final");
    expect((await b.status(ACCT)).periods[0].posted).toBe(usd("20"));
    // Raising it back mid-period does not reset the bucket.
    clock.t = now + 5;
    await b.setPolicy(ACCT, policy("25", null, null), "operator");
    s = await b.status(ACCT);
    expect(s.remaining_authority).toBe(usd("5"));
    expect(s.policy_version).toBe(3);
  });

  test("metered charges are reserved in their service windows", async () => {
    // Rent from 22:00 to 02:00 local at 1.00 an hour: two hours today, two tomorrow.
    const start = utc(2026, 12, 24, 6, 0);
    const end = utc(2026, 12, 24, 10, 0);
    const { clock, b } = world(start);
    const lines = meteredLines(start, end, usd("1"));
    expect(lines.length).toBe(2);
    expect(lines.map((l) => l.amount)).toEqual([usd("2"), usd("2")]);
    await b.setPolicy(ACCT, policy("3", null, null), "operator");
    const fence = await fenceFor(b, "a", 5 * 86_400);
    const rent = await b.reserve(ACCT, prepaid("rent", "0", { lines }), fence);
    expect(rent.ok).toBe(true);
    // Today's bucket (Dec 23 local) holds 2 of 3; tomorrow's already holds 2 of 3.
    let s = await b.status(ACCT);
    expect(s.periods[0].key).toBe("daily:2026-12-23");
    expect(s.periods[0].reserved).toBe(usd("2"));
    // A second identical rental would put 4 in each day: refused whole.
    const again = await b.reserve(ACCT, prepaid("rent-2", "0", { lines: meteredLines(start, end, usd("1")) }), fence);
    expect(again.ok ? null : again.refusal).toMatchObject({ code: "budget_daily_exhausted", key: "daily:2026-12-23", reserved: usd("2"), requested: usd("2") });
    expect((await b.status(ACCT)).reserved_total).toBe(usd("4"));
    expect(await b.hold(ACCT, "rent-2")).toBeNull();
    // An order that fits today but not tomorrow is refused whole as well.
    const tail = await b.reserve(ACCT, prepaid("rent-3", "0", { lines: [{ at_utc: start, amount: usd("1"), kind: "metered" }, { at_utc: end - 3600, amount: usd("1.5"), kind: "metered" }] }), fence);
    expect(tail.ok ? null : tail.refusal).toMatchObject({ code: "budget_daily_exhausted", key: "daily:2026-12-24" });
    expect((await b.status(ACCT)).reserved_total).toBe(usd("4"));
    clock.t = end;
    s = await b.status(ACCT);
    expect(s.periods[0].key).toBe("daily:2026-12-24");
    expect(s.periods[0].reserved).toBe(usd("2"));
    // A late invoice for the first day posts into the first day, not "now".
    clock.t = utc(2026, 12, 27, 20, 0);
    await b.post(ACCT, "rent", "inv-1", usd("2"));
    s = await b.status(ACCT);
    expect(s.periods[0].key).toBe("daily:2026-12-27");
    expect(s.periods[0].posted).toBe(0);
    const rows = await b.posted(ACCT);
    expect(rows.map((r) => [r.id, r.day_key, r.amount])).toEqual([["inv-1", "daily:2026-12-23", usd("2")]]);
    // The next invoice spans the rest of day one (nothing) and day two.
    await b.post(ACCT, "rent", "inv-2", usd("1.5"));
    expect((await b.posted(ACCT)).find((r) => r.id === "inv-2")!.day_key).toBe("daily:2026-12-24");
    expect((await b.hold(ACCT, "rent"))!.lines.map((l) => l.remaining)).toEqual([0, usd("0.5")]);
  });

  test("collateral is capped apart from spend", async () => {
    const now = utc(2026, 12, 23, 20, 0);
    const { clock, b } = world(now);
    await b.setPolicy(ACCT, policy("25", null, null, { max_locked_collateral: usd("5") }), "operator");
    const fence = await fenceFor(b);
    expect((await b.reserve(ACCT, prepaid("bid-1", "1", { collateral: usd("4") }), fence)).ok).toBe(true);
    const bid2 = prepaid("bid-2", "1", { collateral: usd("2") });
    const r = await b.reserve(ACCT, bid2, fence);
    expect(r.ok ? null : r.refusal).toMatchObject({ code: "collateral_cap_exhausted", cap: usd("5"), locked: usd("4"), requested: usd("2") });
    let s = await b.status(ACCT);
    expect(s.locked_collateral).toBe(usd("4"));
    // Spend budget was not touched by the collateral.
    expect(s.remaining_authority).toBe(usd("24"));
    clock.t = now + 1;
    await b.release(ACCT, "bid-1", "confirmed_cancelled", fence);
    s = await b.status(ACCT);
    expect(s.locked_collateral).toBe(0);
    clock.t = now + 2;
    expect((await b.reserve(ACCT, bid2, fence)).ok).toBe(true);
    // A collateral-only order is held too.
    expect((await b.reserve(ACCT, prepaid("bid-3", "0", { collateral: usd("3") }), fence)).ok).toBe(true);
    expect((await b.status(ACCT)).locked_collateral).toBe(usd("5"));
  });

  test("a restart keeps holds, posted spend and the clock", async () => {
    const now = utc(2026, 12, 23, 20, 0);
    const { sql, clock, b } = world(now);
    await b.setPolicy(ACCT, policy("25", "100", "300"), "operator");
    const fence = await fenceFor(b);
    await b.reserve(ACCT, prepaid("op-1", "10"), fence);
    clock.t = now + 1;
    await b.post(ACCT, "op-1", "c1", usd("3"));
    clock.t = now + 2;
    await b.markUncertain(ACCT, "op-1");
    clock.t = now + 3;
    const before = await b.status(ACCT);
    // A new process: a new authority over the same database, with a clock that restarted behind.
    const back = createBudgetAuthority({ sql, now: () => clock.t });
    expect(await back.status(ACCT)).toEqual(before);
    expect((await back.hold(ACCT, "op-1"))!.state).toBe("uncertain");
    expect((await back.policy(ACCT))!.version).toBe(1);
    expect(code(await back.reserve(ACCT, prepaid("op-2", "15.01"), fence))).toBe("budget_daily_exhausted");
    expect((await back.reserve(ACCT, prepaid("op-2", "15"), fence)).ok).toBe(true);
    expect((await back.status(ACCT)).clock_high_water).toBe(now + 3);
  });

  test("a calendar change re-buckets what was already spent and held", async () => {
    const now = utc(2026, 12, 23, 20, 0); // Dec 23 12:00 in Los Angeles, Dec 24 07:00 in Sydney
    const { b } = world(now);
    await b.setPolicy(ACCT, policy("25", "100", null), "operator");
    const fence = await fenceFor(b);
    await b.postUnreserved(ACCT, "old", usd("4"), utc(2026, 12, 23, 10, 0), "Dec 23 02:00 LA, Dec 23 21:00 Sydney");
    await b.reserve(ACCT, prepaid("op-1", "6"), fence);
    let s = await b.status(ACCT);
    expect([s.periods[0].key, s.periods[0].posted, s.periods[0].reserved]).toEqual(["daily:2026-12-23", usd("4"), usd("6")]);
    // The dry run shows the same numbers the change then produces, and writes nothing.
    const sydney = policy("25", "100", null, { timezone: "Australia/Sydney", week_starts: "sunday" });
    const dry = await b.preview(ACCT, sydney, "operator");
    expect((await b.policy(ACCT))!.timezone).toBe(LA);
    await b.setPolicy(ACCT, sydney, "operator");
    s = await b.status(ACCT);
    expect(dry.ok ? dry.status : null).toEqual(s);
    expect([s.periods[0].key, s.periods[0].posted, s.periods[0].reserved]).toEqual(["daily:2026-12-24", 0, usd("6")]);
    expect([s.periods[1].key, s.periods[1].posted, s.periods[1].reserved]).toEqual(["weekly:2026-12-20", usd("4"), usd("6")]);
    expect((await b.posted(ACCT))[0].day_key).toBe("daily:2026-12-23");
    // The re-bucketed hold still counts against the new day's cap.
    expect(code(await b.reserve(ACCT, prepaid("op-2", "19.01"), fence))).toBe("budget_daily_exhausted");
    expect((await b.reserve(ACCT, prepaid("op-2", "19"), fence)).ok).toBe(true);
  });

  test("status has exactly the documented shape", async () => {
    const now = utc(2026, 12, 23, 20, 0);
    const { b } = world(now);
    await b.setPolicy(ACCT, policy("25", null, "300"), "operator");
    const s = await b.status(ACCT);
    expect(Object.keys(s)).toEqual([
      "funding_account",
      "policy_version",
      "purchases_enabled",
      "disabled_reason",
      "periods",
      "remaining_authority",
      "open_holds",
      "uncertain_holds",
      "reserved_total",
      "locked_collateral",
      "worst_case_liability",
      "authorities",
      "clock_high_water",
    ]);
    expect(s.periods.map((p) => p.period)).toEqual(["daily", "weekly", "monthly"]);
    expect(Object.keys(s.periods[0])).toEqual(["period", "key", "cap", "posted", "reserved", "remaining", "next_reset_utc"]);
    expect(s.periods[1]).toMatchObject({ cap: null, remaining: null });
    expect(s.remaining_authority).toBe(usd("25"));
  });

  test("bad requests are refused before anything is read or written", async () => {
    const { b } = world(utc(2026, 12, 23, 20, 0));
    await b.setPolicy(ACCT, policy("25", null, null), "operator");
    const fence = await fenceFor(b);
    const bad = (more: Record<string, unknown>) => b.reserve(ACCT, { ...prepaid("op", "1"), ...more } as never, fence);
    expect(code(await bad({ lines: [{ at_utc: 0, amount: 1.5, kind: "prepaid" }] }))).toBe("invalid_request");
    expect(code(await bad({ lines: [{ at_utc: 0, amount: -1, kind: "prepaid" }] }))).toBe("invalid_request");
    expect(code(await bad({ lines: [{ at_utc: 0, amount: 1, kind: "gift" }] }))).toBe("invalid_request");
    expect(code(await bad({ collateral: 0.1 }))).toBe("invalid_request");
    expect(code(await bad({ available_cash: "lots" }))).toBe("invalid_request");
    expect(code(await b.post(ACCT, "op", "c", 0.5))).toBe("invalid_request");
    expect(code(await b.post(ACCT, "op", "c", 1, "probably" as never))).toBe("invalid_request");
    expect(code(await b.release(ACCT, "op", "trust me" as never, fence))).toBe("invalid_request");
    expect((await b.status(ACCT)).open_holds).toBe(0);
  });
});
