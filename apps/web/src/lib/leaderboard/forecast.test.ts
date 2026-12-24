import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { Sql } from "../chat/store";
import { createEarningsStore } from "../earnings/store";
import { CHARGED, createMarketStore } from "../market/settle";
import { WINDOW_KEYS, buildLeaderboard, type LeaderboardInputs, type Window } from "./build";
import { CSV_COLUMNS, csvCell, leaderboardCsv } from "./csv";
import { DAY_MS, FORECAST_DAYS, HOUR_MS, buildActivity, buildForecast, hourlyFromCumulative, type HourInput } from "./forecast";
import { createLeaderboardStore, jobsByHour } from "./store";

const FROM = Date.parse("2026-12-24T18:30:00Z");
const hour = (ms: number) => Math.floor(ms / HOUR_MS);

describe("activity", () => {
  test("quiet hours and days are zeros, and own spend is not revenue", () => {
    const now = FROM + 30 * HOUR_MS;
    const a = buildActivity([{ hour: hour(FROM), jobs: 5, house_usd: 4.99 }, { hour: hour(now), sales: 1, revenue_usd: 2 }], FROM, now);
    expect(a.daily.map((d) => d.start.slice(0, 10))).toEqual(["2026-12-24", "2026-12-25", "2026-12-26"]);
    expect(a.daily.map((d) => d.revenue_usd)).toEqual([0, 0, 2]);
    expect(a.daily[0].house_usd).toBe(4.99);
    expect(a.hourly).toHaveLength(24);
    expect(a.hourly.at(-1)!.revenue_usd).toBe(2);
  });

  test("a running total becomes hourly amounts; a later lower reading wins", () => {
    const rows = hourlyFromCumulative([{ hour: 1, usd: 1, jobs: 1 }, { hour: 2, usd: 9, jobs: 9 }, { hour: 3, usd: 3, jobs: 3 }]);
    expect(rows.map((r) => r.revenue_usd)).toEqual([1, 2, 0]);
    expect(rows.reduce((s, r) => s + r.sales!, 0)).toBe(3);
  });
});

describe("30-day projection", () => {
  const forecast = (rows: HourInput[], now: number) => buildForecast(buildActivity(rows, FROM, now), now);

  test("two hours are never scaled up to a full day", () => {
    const f = forecast([{ hour: hour(FROM), revenue_usd: 5, sales: 10 }], FROM + 2 * HOUR_MS);
    expect(f.method).toBe("run_rate");
    expect(f.metrics.revenue_usd.total).toBe(150);
    expect(f.metrics.revenue_usd.low).toBeNull();
    expect(f.metrics.revenue_usd.days).toHaveLength(FORECAST_DAYS);
    expect(f.metrics.revenue_usd.days[0].day).toBe("2026-12-25");
  });

  test("spend by our own accounts projects to nothing", () => {
    const f = forecast([{ hour: hour(FROM), house_usd: 4.997 }], FROM + 2 * HOUR_MS);
    expect(f.metrics.revenue_usd.total).toBe(0);
    expect(f.metrics.sales.total).toBe(0);
  });

  const midnight = Date.parse("2026-12-25T00:00:00Z");
  const days = (v: (i: number) => number, n: number) => Array.from({ length: n }, (_, i) => ({ hour: hour(midnight + i * DAY_MS), revenue_usd: v(i) }));

  test("a steady climb carries on in a straight line; today's part day is left out", () => {
    const f = forecast([...days((i) => 10 + i, 10), { hour: hour(midnight + 10 * DAY_MS), revenue_usd: 0.01 }], midnight + 10 * DAY_MS + HOUR_MS);
    expect(f.method).toBe("trend");
    expect(f.full_days).toBe(10);
    expect(f.metrics.revenue_usd.per_day_change).toBeCloseTo(1, 5);
    expect(f.metrics.revenue_usd.days[0].value).toBeCloseTo(21, 5); // day 10 (today) would be 20
  });

  test("a falling trend stops at zero, and noise widens the range", () => {
    const down = forecast(days((i) => 10 - i, 10), midnight + 10 * DAY_MS).metrics.revenue_usd;
    expect(Math.min(...down.days.map((d) => d.value))).toBe(0);
    const noisy = forecast(days((i) => (i % 2 ? 20 : 5), 10), midnight + 10 * DAY_MS).metrics.revenue_usd;
    expect(noisy.low!).toBeLessThan(noisy.total);
    expect(noisy.high!).toBeGreaterThan(noisy.total);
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

test("queries: jobs and charges per hour, one billed total per hour", async () => {
  const sql = memSql();
  await sql.run(`CREATE TABLE chat_users (id TEXT PRIMARY KEY, coinpay_sub TEXT)`);
  await sql.run(`INSERT INTO chat_users VALUES ('u1', 'sub-1')`);
  const e = createEarningsStore(sql);
  await e.recordJobs(["a", "b"].map((id) => ({ job_id: id, node: "n1", type: "exec", completed_at_ms: FROM, seen_at_ms: FROM, busy_s: 1, paid_usd: 1 })));
  expect(await jobsByHour(sql, 0)).toEqual([{ hour: hour(FROM), jobs: 2 }]);

  const m = createMarketStore(sql);
  for (const id of ["a", "b", "c"]) await m.file({ job_id: id, type: "exec", node: "n1", peer: "p", buyer_peer: "b", cost_usd: 1, at: FROM });
  await m.close("a", CHARGED, null, "u1");
  await m.close("b", 2, "no balance", "u1");
  expect(await m.chargedByHour(0)).toEqual([{ hour: hour(FROM), coinpay_sub: "sub-1", jobs: 1, usd: 1 }]);

  const s = createLeaderboardStore(sql);
  await s.recordBilled(1, 1, FROM);
  await s.recordBilled(2, 3, FROM + 60_000);
  expect(await s.billedHours()).toEqual([{ hour: hour(FROM), usd: 2, jobs: 3 }]);
});

describe("csv", () => {
  const perWindow = <T,>(v: T) => Object.fromEntries(WINDOW_KEYS.map((w) => [w, v])) as Record<Window, T>;
  const inp: LeaderboardInputs = {
    generatedAt: new Date(FROM + HOUR_MS).toISOString(),
    secret: null,
    workersOnline: 2,
    nodes: [{ id: "ffig7P4J", class: "cpu", bench_score: 900, name: "solo", last_seen_s: 1 }],
    referralHandles: [{ ref: "solo", nodes: 1 }],
    nodeStats: perWindow([]),
    infernet: null,
    usage: perWindow([]),
    money: null,
    hiddenTokens: new Set(),
    hiddenNodes: new Set(),
    history: { node_jobs_from: null, usage_from: null },
    hours: { from_ms: FROM, now_ms: FROM + HOUR_MS, rows: [{ hour: hour(FROM), jobs: 7 }] },
  };

  test("cells are quoted, and formulas are disarmed", () => {
    expect(csvCell('a,"b"')).toBe('"a,""b"""');
    expect(csvCell("=HYPERLINK(1)")).toBe("'=HYPERLINK(1)");
    expect(csvCell(-2)).toBe("-2");
    expect(csvCell(null)).toBe("");
  });

  test("holds every section, for one window or all, with a full row each time", () => {
    const lb = buildLeaderboard(inp);
    const all = leaderboardCsv(lb).trimEnd().split("\r\n");
    expect(all[0].split(",")).toEqual([...CSV_COLUMNS]);
    const sections = new Set(all.slice(1).map((l) => l.split(",")[0]));
    for (const s of ["summary", "nodes", "earners", "affiliates", "users", "api_models", "api_callers", "mcp_tools", "agents", "referral_handles", "hourly", "daily", "projection_total", "projection"]) expect(sections).toContain(s);
    const windowOf = (csv: string) => new Set(csv.split("\r\n").slice(1).map((l) => l.split(",")[1]).filter(Boolean));
    expect(windowOf(leaderboardCsv(lb))).toEqual(new Set(WINDOW_KEYS));
    expect(windowOf(leaderboardCsv(lb, ["7d"]))).toEqual(new Set(["7d"]));
    expect(all.find((l) => l.startsWith("nodes,24h"))).toContain(",ffig7P4J,");
  });

  test("no ledger, no chart: activity and projection are null, never zero", () => {
    const lb = buildLeaderboard({ ...inp, hours: null });
    expect(lb.activity).toBeNull();
    expect(lb.forecast).toBeNull();
    expect(leaderboardCsv(lb)).not.toContain("projection");
  });
});
