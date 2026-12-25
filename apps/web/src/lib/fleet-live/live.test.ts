import { describe, expect, test } from "bun:test";
import type { FleetNode } from "../accounts/fleet";
import type { AggregatorJob } from "../earnings/store";
import { ACTIVE_MS, buildLive, createLiveJobs, LIVE_WINDOW_MS, webFetchRows } from "./live";

const NOW = 1_800_000_000_000;
const node = (n: string, o: Partial<FleetNode> = {}): FleetNode =>
  ({ node: n, peer_id: `12D3KooW${"x".repeat(40)}${n}`, label: null, tags: [], verified: true, via: "signed", online: true, last_seen_s: 5, version: "0.3.219", class: "cpu", cores: 8, ram_bytes: 1, storage: null, info: null, jobs_24h: 0, earned_usd: { h24: 0, d30: 0, all: 0 }, cost_usd_per_hour: null, paused: false, pending_commands: 0, linked_at: "", node_state: null, state_at: null, last_active_at: "", archived: false, ...o }) as FleetNode;
const job = (id: string, n: string, agoMs: number, o: Partial<AggregatorJob> = {}): AggregatorJob => ({ job_id: id, node: n, type: "crawl.fetch", completed_at_ms: NOW - agoMs, seen_at_ms: NOW - agoMs, busy_s: 2, paid_usd: 0.001, ...o });

describe("buildLive", () => {
  const a = node("aaaaaaaa", { label: "garage", jobs_24h: 40, earned_usd: { h24: 0.5, d30: 1, all: 1 } });
  const b = node("bbbbbbbb", { online: false, last_seen_s: 9000 });
  const live = buildLive({
    nodes: [a, b, node("cccccccc", { archived: true })],
    jobs: [
      job("1", "aaaaaaaa", 30_000, { buyer: a.peer_id! }),
      job("2", "aaaaaaaa", 10 * 60_000, { buyer: "12D3KooWsomeoneelse11111111111111111111111zzzzzzzz" }),
      job("3", "aaaaaaaa", 20 * 60_000, { billed_elsewhere: true, type: "infernet.inference", busy_s: 30 }),
      job("4", "aaaaaaaa", LIVE_WINDOW_MS + 1000),
      job("5", "dddddddd", 1000),
      job("1", "aaaaaaaa", 30_000),
    ],
    now: NOW,
    earnedUsd: 1.25,
    fresh: true,
  });

  test("only this account's machines, inside the hour, once each, newest first", () => {
    expect(live.feed.map((j) => j.job_id)).toEqual(["1", "2", "3"]);
    expect(live.totals.jobs_1h).toBe(3);
  });

  test("with no owner looked up, another node is never called another account", () => {
    expect(live.feed.map((j) => j.who.kind)).toEqual(["yours", "unlinked", "chat"]);
    expect(live.feed[1].who).toEqual({ kind: "unlinked", peer: "zzzzzzzz" });
  });

  test("who each job was for, from the buyer's account link", () => {
    const other = "12D3KooWsomeoneelse11111111111111111111111zzzzzzzz";
    const gateway = "12D3KooWgateway1111111111111111111111111111gggggggg";
    const myOther = "12D3KooWmyothernode1111111111111111111111111mmmmmmmm";
    const owners: Record<string, string | null> = { [other]: "u_other", [gateway]: null, [myOther]: "u_me" };
    const l = buildLive({
      nodes: [a],
      jobs: [
        job("1", "aaaaaaaa", 1000, { buyer: other }),
        job("2", "aaaaaaaa", 2000, { buyer: gateway, type: "infernet.inference" }),
        job("3", "aaaaaaaa", 3000, { buyer: gateway, type: "crawl.fetch" }),
        job("4", "aaaaaaaa", 4000, { buyer: myOther }),
        job("5", "aaaaaaaa", 5000),
      ],
      now: NOW,
      earnedUsd: null,
      fresh: true,
      userId: "u_me",
      ownerOf: (p) => owners[p],
    });
    expect(l.feed.map((j) => j.who.kind)).toEqual(["account", "chat", "unlinked", "yours", "unknown"]);
    expect(l.by_who.find((w) => w.kind === "account")?.jobs).toBe(1);
  });

  test("what each machine is doing", () => {
    expect(live.machines.map((m) => m.node)).toEqual(["aaaaaaaa", "bbbbbbbb"]);
    const [g, off] = live.machines;
    expect(g.working).toBe(true);
    expect(g.jobs_15m).toBe(2);
    expect(g.busy_1h).toBeCloseTo(34 / 3600, 3);
    expect(g.jobs_24h).toBe(40);
    expect(off.working).toBe(false);
    expect(live.totals).toMatchObject({ machines: 2, online: 1, working: 1, value_24h_usd: 0.5 });
    expect(live.earned_usd).toBe(1.25);
  });

  test("a machine whose last job is older than ACTIVE_MS is waiting, not working", () => {
    const l = buildLive({ nodes: [a], jobs: [job("9", "aaaaaaaa", ACTIVE_MS + 1)], now: NOW, earnedUsd: null, fresh: true });
    expect(l.machines[0].working).toBe(false);
  });

  test("per minute covers the hour and since trims the feed", () => {
    expect(live.per_minute.length).toBeGreaterThanOrEqual(60);
    expect(live.per_minute.reduce((s, m) => s + m.jobs, 0)).toBe(3);
    const l = buildLive({ nodes: [a], jobs: [job("1", "aaaaaaaa", 30_000), job("2", "aaaaaaaa", 90_000)], now: NOW, since: NOW - 60_000, earnedUsd: null, fresh: true });
    expect(l.feed.map((j) => j.job_id)).toEqual(["1"]);
    expect(l.totals.jobs_1h).toBe(2);
  });
});

describe("webFetchRows", () => {
  test("one row per buyer: paid, not paid with the main reason, settling, own", () => {
    const rows = webFetchRows(
      [
        { buyer_peer: "B1", state: 2, reason: "the buyer's node is not linked to an account", jobs: 140, usd: 0.14 },
        { buyer_peer: "B1", state: 2, reason: "over the buyer's hourly cap", jobs: 3, usd: 0.003 },
        { buyer_peer: "B1", state: 0, reason: null, jobs: 9, usd: 0.009 },
        { buyer_peer: "B2", state: 1, reason: null, jobs: 20, usd: 0.02 },
        { buyer_peer: "B3", state: 3, reason: "the buyer's own node ran it", jobs: 5, usd: 0.005 },
      ],
      (p) => ({ kind: "unlinked", peer: p }),
    );
    expect(rows.map((r) => [r.who, r.jobs])).toEqual([[{ kind: "unlinked", peer: "B1" }, 152], [{ kind: "unlinked", peer: "B2" }, 20], [{ kind: "unlinked", peer: "B3" }, 5]]);
    expect(rows[0]).toMatchObject({ unpaid_jobs: 143, unpaid_usd: 0.143, open_jobs: 9, charged_jobs: 0, unpaid_reason: "the buyer's node is not linked to an account" });
    expect(rows[1]).toMatchObject({ charged_jobs: 20, charged_usd: 0.02 });
    expect(rows[2].own_jobs).toBe(5);
  });
});

describe("createLiveJobs", () => {
  test("one pull serves many readers, follows each cursor, and drops old jobs", async () => {
    let t = NOW;
    const asked: [string, number][] = [];
    const pages = new Map<string, AggregatorJob[]>([["a", [job("1", "n", 1000)]], ["b", [job("1", "n", 1000), job("2", "n", 2000)]]]);
    const live = createLiveJobs({
      urls: () => ["a", "b", "down"],
      now: () => t,
      everyMs: 3000,
      source: {
        async page(base, since) {
          asked.push([base, since]);
          if (base === "down") throw new Error("no");
          const jobs = (pages.get(base) ?? []).filter((j) => j.seen_at_ms > since);
          return { jobs, next: jobs.reduce((m, j) => Math.max(m, j.seen_at_ms), since), more: false };
        },
      },
    });
    const [r1, r2] = await Promise.all([live.read(), live.read()]);
    expect(r1.jobs.map((j) => j.job_id).sort()).toEqual(["1", "2"]);
    expect(r1.fresh).toBe(true);
    expect(r2.jobs.length).toBe(2);
    expect(asked.length).toBe(3);
    expect(asked[0][1]).toBe(NOW - LIVE_WINDOW_MS);
    await live.read();
    expect(asked.length).toBe(3);
    t += 2 * LIVE_WINDOW_MS;
    expect((await live.read()).jobs).toEqual([]);
  });

  test("not fresh when no aggregator answers", async () => {
    const live = createLiveJobs({ urls: () => ["x"], source: { page: async () => null } });
    expect((await live.read()).fresh).toBe(false);
  });
});

test("buying keys are not machines: kept out of the list and totals, counted as buyers", () => {
  const now = 1_800_000_000_000;
  const gw = node("GATEWAY1", { tags: ["buyer"], label: "dev2 web gateway", online: false });
  const m = node("MACHINE1");
  const jobs = [
    { job_id: "j1", node: "MACHINE1", type: "crawl.fetch", completed_at_ms: now - 1000, busy_s: 1, paid_usd: 0.001, buyer: gw.peer_id! },
    { job_id: "j2", node: "MACHINE1", type: "crawl.fetch", completed_at_ms: now - 2000, busy_s: 1, paid_usd: 0.001, buyer: "someone-else" },
  ] as unknown as AggregatorJob[];
  const live = buildLive({ nodes: [gw, m], jobs, now, earnedUsd: null, fresh: true });
  expect(live.machines.map((x) => x.node)).toEqual(["MACHINE1"]);
  expect(live.totals.machines).toBe(1);
  expect(live.buyers).toEqual([{ node: "GATEWAY1", label: "dev2 web gateway", jobs_1h: 1, value_1h_usd: 0.001 }]);
});

describe("cost and profit", () => {
  test("our own payments are never income, and an unreadable payer is an error", async () => {
    const { splitCharged } = await import("./live");
    const rows = [
      { buyer_user: "crawler", coinpay_sub: "house", usd: 5, recent_usd: 1 },
      { buyer_user: "cust", coinpay_sub: "cust", usd: 2, recent_usd: 0.5 },
      { buyer_user: "me", coinpay_sub: "me", usd: 3, recent_usd: 0 },
    ];
    const house = async (s: string) => s === "house" || s === "admin";
    expect(await splitCharged(rows, { id: "admin", coinpay_sub: "admin" }, house)).toEqual({ income_1h: 0.5, income_24h: 5, own_1h: 1, own_24h: 5 });
    // For an outside operator, a house account's payment is real money.
    expect(await splitCharged(rows, { id: "me", coinpay_sub: "me" }, house)).toEqual({ income_1h: 1.5, income_24h: 7, own_1h: 0, own_24h: 3 });
    expect(splitCharged(rows, { id: "x", coinpay_sub: "x" }, async () => { throw new Error("down"); })).rejects.toThrow("down");
  });

  test("chargedOn groups charges by payer, with the last hour apart", async () => {
    const { Database } = await import("bun:sqlite");
    const { createMarketStore } = await import("../market/settle");
    const db = new Database(":memory:");
    db.run("CREATE TABLE chat_users (id TEXT, coinpay_sub TEXT)");
    db.run("INSERT INTO chat_users VALUES ('u1', 's1')");
    const m = createMarketStore({ all: async (q, a = []) => db.query(q).all(...(a as never[])) as never, run: async (q, a = []) => void db.query(q).run(...(a as never[])) } as never);
    for (const [id, ago, usd] of [["a", 60_000, 1], ["b", 7_200_000, 2], ["c", 90_000_000, 4]] as const) {
      await m.file({ job_id: id, type: "crawl.fetch", node: "aaaaaaaa", peer: "p", buyer_peer: "b", cost_usd: usd, at: NOW - ago });
      await m.close(id, 1, null, "u1");
    }
    expect(await m.chargedOn(["aaaaaaaa"], NOW - 86_400_000, NOW - 3_600_000)).toEqual([{ buyer_user: "u1", coinpay_sub: "s1", usd: 3, recent_usd: 1 }]);
    expect(await m.chargedOn([], 0, 0)).toEqual([]);
  });

  test("income, cost and profit cover the same hour and the same day", () => {
    const n = node("aaaaaaaa", { cost_usd_per_hour: 0.5, earned_usd: { h24: 20, d30: 20, all: 20 } });
    const input = { nodes: [n], jobs: [job("1", "aaaaaaaa", 1000, { paid_usd: 2 })], now: NOW, earnedUsd: null, fresh: true };
    expect(buildLive({ ...input, realized1hUsd: 0.25, realized24hUsd: 15 }).totals).toMatchObject({
      cost_1h_usd: 0.5, cost_24h_usd: 12,
      income_estimate_1h_usd: 1.9, income_estimate_24h_usd: 19,
      profit_estimate_1h_usd: 1.4, profit_estimate_24h_usd: 7,
      realized_1h_usd: 0.25, realized_24h_usd: 15,
      realized_profit_1h_usd: -0.25, realized_profit_24h_usd: 3,
    });
    // Billing did not answer: unknown, never zero.
    expect(buildLive(input).totals).toMatchObject({ realized_1h_usd: null, realized_profit_1h_usd: null, realized_24h_usd: null, realized_profit_24h_usd: null });
  });
  test("a set cost wins; otherwise power from the hardware, nothing when offline", async () => {
    const { costPerHour, POWER_USD_PER_KWH } = await import("./live");
    expect(costPerHour({ cost_usd_per_hour: 0.0711, cores: 5, class: "gpu:nvidia", online: true })).toEqual({ usd: 0.0711, estimated: false });
    expect(costPerHour({ cost_usd_per_hour: null, cores: 16, class: "cpu", online: true }).usd).toBeCloseTo((25 + 48) / 1000 * POWER_USD_PER_KWH, 9);
    expect(costPerHour({ cost_usd_per_hour: null, cores: 20, class: "gpu:nvidia", online: true }).usd).toBeCloseTo((25 + 60 + 120) / 1000 * POWER_USD_PER_KWH, 9);
    expect(costPerHour({ cost_usd_per_hour: null, cores: 10, class: "gpu:apple", online: true }).usd).toBeCloseTo((15 / 1000) * POWER_USD_PER_KWH, 9);
    expect(costPerHour({ cost_usd_per_hour: 0, cores: 2, class: "cpu", online: true })).toEqual({ usd: 0, estimated: false });
    expect(costPerHour({ cost_usd_per_hour: null, cores: 16, class: "cpu", online: false })).toEqual({ usd: 0, estimated: true });
  });
});
