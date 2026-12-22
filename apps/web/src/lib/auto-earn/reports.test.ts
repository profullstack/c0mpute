import { describe, expect, test } from "bun:test";
import { createReportStore, MAX_DECISIONS_PER_NODE } from "./reports";
import { memSql } from "./harness.test";

describe("auto-earn node reports", () => {
  test("a snapshot is replaced, decisions are added once and bounded per node", async () => {
    const clock = { t: 1000 };
    const s = createReportStore({ sql: memSql(), now: () => clock.t });
    await s.saveReport("a", "n1", { mode: "shadow", state: { v: 1 }, decisions: [{ id: "d1", at: 900, action: "skip", reason_code: "budget_no_policy", detail: { x: 1 } }] });
    clock.t = 2000;
    const r = await s.saveReport("a", "n1", {
      mode: "live",
      state: { v: 2 },
      decisions: [
        { id: "d1", at: 900, action: "changed", reason_code: "other" },
        { id: "d2", at: 1900, action: "rent", route: "vast->c0mpute", resource: "gpu0" },
      ],
    });
    expect(r.decisions_saved).toBe(2);
    expect(await s.reports("a")).toEqual([{ node: "n1", reported_at: 2000, mode: "live", state: { v: 2 } }]);
    const ds = await s.decisions("a");
    expect(ds.map((d) => [d.id, d.action, d.reason_code])).toEqual([
      ["d2", "rent", ""],
      ["d1", "skip", "budget_no_policy"],
    ]);
    // An unknown mode reads as shadow; an oversized state is not stored.
    await s.saveReport("a", "n2", { mode: "turbo", state: { big: "x".repeat(70_000) } });
    expect((await s.reports("a"))[1]).toMatchObject({ node: "n2", mode: "shadow", state: { truncated: true } });
    expect(await s.reports("b")).toEqual([]);
    expect(await s.decisions("b")).toEqual([]);
  });

  test("each node keeps its newest decisions only", async () => {
    const s = createReportStore({ sql: memSql(), now: () => 5000 });
    for (let batch = 0; batch < 5; batch++) {
      await s.saveReport("a", "n1", { decisions: Array.from({ length: 500 }, (_, i) => ({ id: `d${batch * 500 + i}`, at: batch * 500 + i, action: "skip" })) });
    }
    await s.saveReport("a", "n2", { decisions: [{ id: "other", at: 1, action: "skip" }] });
    const all = await s.decisions("a", 500);
    expect(all[0].id).toBe("d2499");
    const sql = memSql();
    const t = createReportStore({ sql, now: () => 5000 });
    for (let batch = 0; batch < 5; batch++) {
      await t.saveReport("a", "n1", { decisions: Array.from({ length: 500 }, (_, i) => ({ id: `d${batch * 500 + i}`, at: batch * 500 + i, action: "skip" })) });
    }
    await t.saveReport("a", "n2", { decisions: [{ id: "other", at: 1, action: "skip" }] });
    const rows = await sql.all(`SELECT node, COUNT(*) AS n, MIN(at) AS oldest FROM ae_decisions GROUP BY node ORDER BY node`);
    expect(rows).toEqual([
      { node: "n1", n: MAX_DECISIONS_PER_NODE, oldest: 500 },
      { node: "n2", n: 1, oldest: 1 },
    ]);
  });
});
