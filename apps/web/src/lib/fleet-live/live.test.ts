import { describe, expect, test } from "bun:test";
import type { LedgerGroup } from "../earnings/pnl";
import type { FleetNode } from "../accounts/fleet";
import type { AggregatorJob } from "../earnings/store";
import { ACTIVE_MS, buildLive, createLiveJobs, LIVE_WINDOW_MS, otherJobs, splitLedger, webFetchRows } from "./live";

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
  const g = (o: Partial<LedgerGroup>): LedgerGroup => ({ node: "aaaaaaaa", jobs: 1, busy_s: 1, usd: 1, charged_usd: null, market_state: null, market_reason: null, buyer_user: null, buyer_peer: null, billed_elsewhere: null, ...o });
  const buyers = (p: string) => (p === "crawler" ? { user_id: "h", house: true } : p === "gateway" ? { user_id: null, house: true } : p === "cust" ? { user_id: "c", house: false } : undefined);
  const groups = [
    g({ buyer_peer: "crawler", usd: 50, jobs: 50, market_state: 2, market_reason: "a house account bought it: no" }),
    g({ buyer_peer: "crawler", usd: 5, jobs: 5, charged_usd: 5, market_state: 1, buyer_user: "h" }),
    g({ buyer_peer: "gateway", usd: 2 }),
    g({ buyer_peer: "cust", usd: 20, charged_usd: 20, market_state: 1, buyer_user: "c" }),
    g({ buyer_peer: "nobody", usd: 3, market_state: 2, market_reason: "the buyer's node is not linked to an account" }),
  ];

  test("only a customer's charge is income; our accounts and gateways are own use", () => {
    expect(splitLedger(groups, { id: "me", house: true }, buyers).get("aaaaaaaa")).toMatchObject({ jobs: 58, own_jobs: 56, customer_usd: 19, own_usd: 57, unpaid_usd: 3, if_paid_usd: 76 });
    // To an outside operator a house account that was charged is a customer, and one that was not is unpaid.
    expect(splitLedger(groups, { id: "me", house: false }, buyers).get("aaaaaaaa")).toMatchObject({ jobs: 58, own_jobs: 0, customer_usd: 23.75, own_usd: 0, unpaid_usd: 55, if_paid_usd: 76 });
  });

  test("jobs that are not ours: read from the ledger by type and buyer, our own left out", async () => {
    const { Database } = await import("bun:sqlite");
    const { createPnlStore } = await import("../earnings/pnl-store");
    const { createMarketStore } = await import("../market/settle");
    const { createEarningsStore } = await import("../earnings/store");
    const db = new Database(":memory:");
    const sql = { all: async (q: string, a: unknown[] = []) => db.query(q).all(...(a as never[])) as Record<string, unknown>[], run: async (q: string, a: unknown[] = []) => void db.query(q).run(...(a as never[])) };
    const market = createMarketStore(sql);
    const e = createEarningsStore(sql);
    const jobs = [job("1", "aaaaaaaa", 60_000, { buyer: "cust", paid_usd: 2 }), job("2", "aaaaaaaa", 7_200_000, { buyer: "cust", paid_usd: 4 }), job("3", "aaaaaaaa", 60_000, { buyer: "crawler", paid_usd: 9 })];
    await e.recordJobs(jobs);
    for (const j of jobs) {
      await market.file({ job_id: j.job_id, type: j.type, node: j.node, peer: "p", buyer_peer: j.buyer!, cost_usd: j.paid_usd, at: j.completed_at_ms });
      await market.close(j.job_id, j.buyer === "cust" ? 1 : 2, j.buyer === "cust" ? null : "a house account bought it", j.buyer === "cust" ? "c" : "h");
    }
    const rows = await createPnlStore(sql).byTypeAndBuyer(["aaaaaaaa"], NOW - 86_400_000, NOW - 3_600_000);
    expect(otherJobs(rows, { id: "me", house: true }, buyers, (peer) => ({ kind: "account", peer: peer! }))).toEqual([
      { type: "crawl.fetch", who: { kind: "account", peer: "cust" }, jobs_1h: 1, jobs_24h: 2, income_1h_usd: 1.9, income_24h_usd: 5.7, unpaid_1h_usd: 0, unpaid_24h_usd: 0 },
    ]);
  });

  test("a customer who paid through our gateway is a customer", () => {
    const paid = [g({ buyer_peer: "gateway", usd: 1, charged_usd: 1, market_state: 1, buyer_user: "c" }), g({ buyer_peer: "gateway", usd: 1, charged_usd: 1, market_state: 1, buyer_user: "me" })];
    expect(splitLedger(paid, { id: "me", house: true }, buyers).get("aaaaaaaa")).toMatchObject({ customer_usd: 0.95, own_usd: 1 });
  });

  test("totals, profit and job counts come from the ledger, for the hour and the day", () => {
    const n = node("aaaaaaaa", { cost_usd_per_hour: 0.5, jobs_24h: 2 });
    const input = { nodes: [n], jobs: [job("1", "aaaaaaaa", 1000)], now: NOW, earnedUsd: null, fresh: true };
    const h24 = splitLedger(groups, { id: "me", house: true }, buyers);
    const live = buildLive({ ...input, money: { h1: new Map(), h24 } });
    expect(live.totals).toMatchObject({ profit_1h_usd: -0.5, profit_24h_usd: 7, jobs_1h: 1, jobs_24h: 58 });
    expect(live.machines[0]!.money_24h).toMatchObject({ customer_usd: 19, own_usd: 57 });
    // The ledger did not answer: unknown, never zero.
    expect(buildLive({ ...input, money: null }).totals).toMatchObject({ money_24h: null, profit_24h_usd: null, profit_1h_usd: null });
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
