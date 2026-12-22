import { describe, expect, test } from "bun:test";
import { canAdvance, createReceiptStore, maxPlatformFee, toCsv, type ReceiptInput } from "./receipts";
import { memSql, usd } from "./harness.test";

const sale = (id: string, more: Partial<ReceiptInput> = {}): ReceiptInput => ({
  id,
  node: "node-a",
  resource: "gpu:rtx3060",
  market: "vast",
  route: "c0mpute->vast",
  external_account: "acct-77",
  offer_ref: "offer-1",
  contract_ref: "contract-1",
  asset: "USD",
  amount_raw: "10.00",
  gross_micros: usd("10"),
  external_commission_micros: usd("1"),
  c0mpute_fee_micros: usd("0.50"),
  cost_micros: usd("2"),
  status: "accrued",
  payee: "pooled",
  ...more,
});

function world() {
  const clock = { t: 1_800_000_000 };
  const s = createReceiptStore({ sql: memSql(), now: () => clock.t });
  return { clock, s };
}

describe("auto-earn receipts", () => {
  test("a receipt is written once, however often it is delivered", async () => {
    const { clock, s } = world();
    const first = await s.record("a", sale("vast:acct-77:r1"));
    expect(first.ok && first.duplicate).toBe(false);
    expect(first.ok && first.receipt).toMatchObject({ direction: "export", kind: "receipt", operator_net_micros: usd("6.50"), status: "accrued", payable_micros: 0 });
    clock.t += 60;
    // The same id again, even with other numbers: nothing is edited.
    const again = await s.record("a", sale("vast:acct-77:r1", { gross_micros: usd("99"), c0mpute_fee_micros: usd("4.95") }));
    expect(again.ok && again.duplicate).toBe(true);
    expect(again.ok && again.receipt.gross_micros).toBe(usd("10"));
    expect((await s.list("a")).length).toBe(1);
    expect((await s.summary("a")).totals.estimated.gross).toBe(usd("10"));
    // Two deliveries at once write one row.
    await Promise.all([s.record("a", sale("vast:acct-77:r2")), s.record("a", sale("vast:acct-77:r2"))]);
    expect((await s.list("a")).length).toBe(2);
    // The same id on another account is a different receipt, not a duplicate.
    const other = await s.record("b", sale("vast:acct-77:r1", { gross_micros: usd("3"), external_commission_micros: 0, c0mpute_fee_micros: 0, cost_micros: 0 }));
    expect(other.ok && other.duplicate).toBe(false);
    expect((await s.get("a", "vast:acct-77:r1"))!.gross_micros).toBe(usd("10"));
    expect((await s.list("b")).length).toBe(1);
  });

  test("status only moves forward, or to reversed", async () => {
    expect(canAdvance("estimate", "accrued")).toBe(true);
    expect(canAdvance("accrued", "paid")).toBe(true);
    expect(canAdvance("paid", "confirmed")).toBe(false);
    expect(canAdvance("confirmed", "held")).toBe(false);
    expect(canAdvance("paid", "reversed")).toBe(true);
    expect(canAdvance("reversed", "paid")).toBe(false);
    expect(canAdvance("held", "held")).toBe(false);
    const { s } = world();
    await s.record("a", sale("r1", { status: "estimate" }));
    expect((await s.advance("a", "r1", "claimable")) as unknown).toMatchObject({ ok: true, changed: true, receipt: { status: "claimable", payable_micros: usd("6.50") } });
    expect((await s.advance("a", "r1", "accrued")) as unknown).toMatchObject({ ok: true, changed: false, receipt: { status: "claimable" } });
    // A redelivery carrying a later status moves it forward; an earlier one does not move it back.
    expect((await s.record("a", sale("r1", { status: "confirmed" }))) as unknown).toMatchObject({ duplicate: true, receipt: { status: "confirmed" } });
    expect((await s.record("a", sale("r1", { status: "estimate" }))) as unknown).toMatchObject({ duplicate: true, receipt: { status: "confirmed" } });
    expect((await s.advance("a", "r1", "paid", "payout-9")) as unknown).toMatchObject({ changed: true, receipt: { status: "paid", payout_ref: "payout-9", payable_micros: 0 } });
    expect((await s.advance("a", "r1", "reversed")) as unknown).toMatchObject({ changed: true, receipt: { status: "reversed" } });
    expect((await s.advance("a", "r1", "paid")) as unknown).toMatchObject({ changed: false, receipt: { status: "reversed" } });
    expect((await s.advance("a", "nope", "paid")) as unknown).toMatchObject({ ok: false, error: { code: "unknown_receipt" } });
    expect((await s.advance("b", "r1", "paid")) as unknown).toMatchObject({ ok: false, error: { code: "unknown_receipt" } });
  });

  test("a correction is a new row with signed amounts; totals are not double counted", async () => {
    const { s } = world();
    await s.record("a", sale("r1", { status: "confirmed" }));
    // The market clawed back 4.00 of the 10.00; the fee on that part goes back too.
    const fix = await s.record(
      "a",
      sale("r1:c1", { kind: "correction", corrects: "r1", status: "confirmed", gross_micros: -usd("4"), external_commission_micros: -usd("0.40"), c0mpute_fee_micros: -usd("0.20"), cost_micros: 0 }),
    );
    expect(fix.ok && fix.receipt).toMatchObject({ kind: "correction", corrects: "r1", operator_net_micros: -usd("3.40") });
    // The original row is untouched.
    expect((await s.get("a", "r1"))!.gross_micros).toBe(usd("10"));
    const sum = await s.summary("a");
    expect(sum.totals.realized).toEqual({ gross: usd("6"), external_commissions: usd("0.60"), platform_fees: usd("0.30"), costs: usd("2"), operator_net: usd("3.10") });
    expect(sum.totals.receipts).toBe(1);
    expect(sum.status_counts.confirmed).toBe(1);
    expect(sum.fee_bps).toBe(500);
    // A correction must name a receipt of this account; a plain receipt cannot be negative.
    expect((await s.record("a", sale("r9:c1", { kind: "correction", corrects: "r9", gross_micros: -1, external_commission_micros: 0, c0mpute_fee_micros: 0, cost_micros: 0 }))) as unknown).toMatchObject({
      ok: false,
      error: { code: "unknown_receipt" },
    });
    expect((await s.record("b", sale("r1:c2", { kind: "correction", corrects: "r1", gross_micros: -1, external_commission_micros: 0, c0mpute_fee_micros: 0, cost_micros: 0 }))) as unknown).toMatchObject({
      ok: false,
      error: { code: "unknown_receipt" },
    });
    expect(((await s.record("a", sale("r2", { gross_micros: -1 }))) as { ok: boolean }).ok).toBe(false);
  });

  test("the platform fee is recorded once and never above the one market fee", async () => {
    expect(maxPlatformFee(usd("10"))).toBe(usd("0.50"));
    expect(maxPlatformFee(1)).toBe(1);
    const { s } = world();
    const over = await s.record("a", sale("r1", { c0mpute_fee_micros: usd("0.500001") }));
    expect(over as unknown).toMatchObject({ ok: false, error: { code: "bad_receipt" } });
    // A net that does not add up is refused rather than stored.
    expect(((await s.record("a", sale("r1", { operator_net_micros: usd("7") }))) as { ok: boolean }).ok).toBe(false);
    expect(((await s.record("a", sale("r1", { operator_net_micros: usd("6.50") }))) as { ok: boolean }).ok).toBe(true);
    // A direction that contradicts the route, an unknown market, a self route.
    expect(((await s.record("a", sale("r2", { direction: "import" }))) as { ok: boolean }).ok).toBe(false);
    expect(((await s.record("a", sale("r2", { market: "aws" }))) as { ok: boolean }).ok).toBe(false);
    expect(((await s.record("a", sale("r2", { route: "vast->vast" }))) as { ok: boolean }).ok).toBe(false);
    expect(((await s.record("a", sale("r2", { gross_micros: 1.5 }))) as { ok: boolean }).ok).toBe(false);
  });

  test("the summary keeps realized, estimates and unpaid balances apart", async () => {
    const { clock, s } = world();
    const t0 = clock.t;
    await s.record("a", sale("e1", { status: "estimate" }));
    await s.record("a", sale("h1", { status: "held", node: "node-b" }));
    await s.record("a", sale("c1", { status: "claimable" }));
    await s.record("a", sale("p1", { status: "paid", payout_ref: "po-1" }));
    await s.record("a", sale("d1", { status: "confirmed", payee: "operator_direct" }));
    await s.record("a", sale("x1", { status: "reversed" }));
    await s.record("a", sale("i1", { status: "confirmed", market: "vast", route: "vast->c0mpute", gross_micros: usd("4"), external_commission_micros: 0, c0mpute_fee_micros: usd("0.20"), cost_micros: usd("3") }));
    clock.t += 3600;
    await s.record("a", sale("late", { status: "confirmed" }));
    await s.record("b", sale("other", { status: "confirmed", gross_micros: usd("1000"), external_commission_micros: 0, c0mpute_fee_micros: 0, cost_micros: 0 }));

    const sum = await s.summary("a", { sinceUtc: t0, untilUtc: t0 + 1 });
    expect(sum.totals.realized.gross).toBe(usd("24")); // p1 + d1 + i1
    expect(sum.totals.realized.operator_net).toBe(usd("13.80"));
    expect(sum.totals.realized.platform_fees).toBe(usd("1.20"));
    expect(sum.totals.estimated.gross).toBe(usd("10"));
    expect(sum.totals.unpaid.gross).toBe(usd("20"));
    expect(sum.totals.receipts).toBe(7);
    expect(sum.status_counts).toEqual({ estimate: 1, accrued: 0, held: 1, claimable: 1, confirmed: 2, reversed: 1, paid: 1 });
    // Only pooled money that is claimable or confirmed is owed: c1 and i1. The operator_direct receipt d1 creates no payable.
    expect(sum.totals.payable).toBe(usd("7.30"));
    expect((await s.get("a", "d1"))!.payable_micros).toBe(0);
    expect((await s.get("a", "c1"))!.payable_micros).toBe(usd("6.50"));
    expect(sum.by_direction.export.realized.gross).toBe(usd("20"));
    expect(sum.by_direction.import.realized).toEqual({ gross: usd("4"), external_commissions: 0, platform_fees: usd("0.20"), costs: usd("3"), operator_net: usd("0.80") });
    expect(sum.by_direction.cross_market.receipts).toBe(0);
    expect(sum.by_node["node-b"].unpaid.gross).toBe(usd("10"));
    expect(sum.by_node["node-a"].receipts).toBe(6);
    expect(Object.keys(sum.by_route).sort()).toEqual(["c0mpute->vast", "vast->c0mpute"]);
    expect(sum.by_market.vast.receipts).toBe(7);
    // The later receipt is outside the window; the other account never shows.
    expect((await s.summary("a")).totals.realized.gross).toBe(usd("34"));
  });

  test("unmatched funds are kept apart and written once", async () => {
    const { s } = world();
    expect(await s.recordUnmatched("a", { id: "vast:tx-1", market: "vast", asset: "USDC", amount_raw: "12.5", usd_micros: usd("12.5"), note: "no contract" })).toEqual({ ok: true });
    await s.recordUnmatched("a", { id: "vast:tx-1", market: "vast", asset: "USDC", amount_raw: "99" });
    const rows = await s.unmatched("a");
    expect(rows.length).toBe(1);
    expect(rows[0]).toMatchObject({ id: "vast:tx-1", amount_raw: "12.5", usd_micros: usd("12.5") });
    expect((await s.summary("a")).totals.realized.gross).toBe(0);
    expect(await s.unmatched("b")).toEqual([]);
  });

  test("CSV has a header row and escapes commas, quotes and formulas", async () => {
    const { s } = world();
    await s.record("a", sale("r1", { resource: 'gpu, "fast" one', offer_ref: "=HYPERLINK(1)", contract_ref: "line\nbreak", status: "confirmed" }));
    const csv = toCsv(await s.list("a"));
    const [head, row] = csv.split("\r\n");
    expect(head.startsWith("id,created_at,updated_at,node,resource,market,route,direction")).toBe(true);
    expect(head.split(",").length).toBe(26);
    expect(row).toContain('"gpu, ""fast"" one"');
    expect(csv).toContain("'=HYPERLINK(1)");
    expect(csv).toContain('"line\nbreak"');
    expect(csv).toContain(`,${usd("10")},${usd("1")},${usd("0.50")},${usd("2")},${usd("6.50")},${usd("6.50")},`);
    expect(toCsv([])).toBe(head + "\r\n");
  });
});
