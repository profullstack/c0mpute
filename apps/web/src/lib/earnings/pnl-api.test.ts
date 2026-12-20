// /api/v1/earnings: auth and tenant isolation, on the real stores over an
// in-memory SQLite, with Infernet stood in for. One account must never read or
// set another account's nodes, costs or spend.
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { Sql } from "../chat/store";
import { createMarketStore } from "../market/settle";
import type { EarningsDoc } from "./pnl";
import { getCosts, getEarnings, putCosts, type EarningsApiDeps } from "./pnl-api";
import { createEarningsService } from "./pnl-service";
import { createPnlStore } from "./pnl-store";
import type { InfernetInput } from "./report";
import { createSpendStore } from "./spend";
import { createEarningsStore, nodeKey } from "./store";

const H = 3_600_000;
const NOW = Date.UTC(2026, 11, 20, 12);
const peer = (tail: string) => `12D3KooWSFxwveBjrGy4n1Djg3vpQD5aHPCXYCQHZWruf${tail}`;
const PA = peer("AAAAAAAA"); // alice's node
const PB = peer("BBBBBBBB"); // bob's node
const PG = peer("GGGGGGGG"); // the house gateway
const PC = peer("CCCCCCCC"); // a customer's node
const NA = nodeKey(PA)!.node;
const NB = nodeKey(PB)!.node;

const USERS = {
  alice: { id: "u_alice", coinpay_sub: "sub_alice" },
  bob: { id: "u_bob", coinpay_sub: "sub_bob" },
  house: { id: "u_house", coinpay_sub: "sub_house" },
  cust: { id: "u_cust", coinpay_sub: "sub_cust" },
} as const;
const TOKENS: Record<string, (typeof USERS)[keyof typeof USERS]> = { "c0k_alice": USERS.alice, "c0k_bob": USERS.bob };

function memSql(): Sql {
  const db = new Database(":memory:");
  return {
    all: async (q, p = []) => db.query(q).all(...(p as never[])) as Record<string, unknown>[],
    run: async (q, p = []) => {
      db.query(q).run(...(p as never[]));
    },
  };
}

async function world(opts: { infernet?: (sub: string, nodes: string[]) => InfernetInput | null } = {}) {
  const sql = memSql();
  const earnings = createEarningsStore(sql);
  const market = createMarketStore(sql);
  const spend = createSpendStore(sql);
  const pnl = createPnlStore(sql);
  // The tables the accounts module owns, as ownerLookup reads them.
  await sql.run(`CREATE TABLE chat_users (id TEXT PRIMARY KEY, coinpay_sub TEXT)`);
  await sql.run(`CREATE TABLE fleet_node_meta (user_id TEXT NOT NULL, node TEXT NOT NULL, peer_id TEXT NOT NULL, PRIMARY KEY (user_id, node))`);
  for (const u of Object.values(USERS)) await sql.run(`INSERT INTO chat_users (id, coinpay_sub) VALUES (?, ?)`, [u.id, u.coinpay_sub]);
  const link = async (userId: string, p: string) => {
    await earnings.claim(userId, { node: nodeKey(p)!.node, peer_id: p, label: null, via: "signed" });
    await sql.run(`INSERT INTO fleet_node_meta (user_id, node, peer_id) VALUES (?, ?, ?)`, [userId, nodeKey(p)!.node, p]);
  };
  await link(USERS.alice.id, PA);
  await link(USERS.bob.id, PB);
  await link(USERS.house.id, PG);
  await link(USERS.cust.id, PC);

  const settledCalls: { sub: string; nodes: string[] }[] = [];
  const balanceCalls: string[] = [];
  const service = createEarningsService({
    earnings,
    pnl,
    spend,
    nodes: (userId) => earnings.claims(userId),
    settled: async (sub, _since, nodes) => {
      settledCalls.push({ sub, nodes });
      return opts.infernet ? opts.infernet(sub, nodes) : { linked: true, hours: [], providers: [] };
    },
    balance: async (sub) => {
      balanceCalls.push(sub);
      return { linked: true, total_spendable_usd: sub === "sub_alice" ? "11.000000" : "22.000000", earned_spendable_usd: "0.000000", recent: [] };
    },
    houseSubs: () => ["sub_house"],
    marketSettlementLive: () => true,
    now: () => NOW,
  });
  const deps: EarningsApiDeps = {
    currentUser: async (req) => TOKENS[(req.headers.get("authorization") ?? "").replace(/^Bearer /, "")] ?? null,
    sameOrigin: (req) => req.headers.get("x-test-cross-site") !== "1",
    doc: (user, window) => service.doc(user, window),
    costs: (userId) => service.costs(userId),
    setCosts: (userId, body) => service.setCosts(userId, body),
  };
  return { sql, earnings, market, spend, service, deps, settledCalls, balanceCalls };
}

const get = (path: string, token?: string) => new Request(`https://c0mpute.com${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
const put = (body: unknown, token?: string, extra: Record<string, string> = {}) =>
  new Request("https://c0mpute.com/api/v1/earnings/costs", { method: "PUT", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...extra }, body: typeof body === "string" ? body : JSON.stringify(body) });
const job = (id: string, node: string, usd: number, buyer?: string, extra: Record<string, unknown> = {}) => ({ job_id: id, node, type: "diffusion.txt2img", completed_at_ms: NOW - H, seen_at_ms: NOW - H, busy_s: 30, paid_usd: usd, ...(buyer ? { buyer } : {}), ...extra });

describe("auth", () => {
  test("no credentials, or bad ones: 401 on every route, and nothing is read or written", async () => {
    const w = await world();
    for (const r of [await getEarnings(get("/api/v1/earnings"), w.deps), await getEarnings(get("/api/v1/earnings", "c0k_nobody"), w.deps), await getCosts(get("/api/v1/earnings/costs"), w.deps), await putCosts(put({ nodes: [{ node: NA, monthly_usd: 1 }] }), w.deps)]) {
      expect(r.status).toBe(401);
      expect(((await r.json()) as { error: { type: string } }).error.type).toBe("unauthorized");
    }
    expect(w.balanceCalls).toEqual([]);
    expect((await w.earnings.claims(USERS.alice.id))[0].cost_usd_per_month).toBeNull();
  });

  test("a cookie write from another site is refused", async () => {
    const w = await world();
    const r = await putCosts(put({ nodes: [{ node: NA, monthly_usd: 5 }] }, "c0k_alice", { "x-test-cross-site": "1" }), w.deps);
    expect(r.status).toBe(403);
    expect((await w.earnings.claims(USERS.alice.id))[0].cost_usd_per_month).toBeNull();
  });

  test("an unknown window is a 400, not a silent default", async () => {
    const w = await world();
    expect((await getEarnings(get("/api/v1/earnings?window=1y", "c0k_alice"), w.deps)).status).toBe(400);
    const ok = await getEarnings(get("/api/v1/earnings", "c0k_alice"), w.deps);
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as EarningsDoc).window).toBe("30d");
  });
});

describe("tenant isolation", () => {
  test("each account sees only its own nodes, jobs, costs, balance and spend", async () => {
    const w = await world();
    await w.earnings.recordJobs([job("a1", NA, 2, PC), job("b1", NB, 50, PC)]);
    await w.spend.record({ subject: "sub_alice", idem_key: "k1", kind: "rent.shell", provider: "house", cost_usd: 5, at: NOW - H });
    await w.spend.record({ subject: "sub_bob", idem_key: "k2", kind: "rent.gpu", provider: "house", cost_usd: 70, at: NOW - H });
    await putCosts(put({ nodes: [{ node: NB, monthly_usd: 500, note: "bob's rack" }] }, "c0k_bob"), w.deps);

    const a = (await (await getEarnings(get("/api/v1/earnings?window=24h", "c0k_alice"), w.deps)).json()) as EarningsDoc;
    expect(a.account.id).toBe("u_alice");
    expect(a.operator.nodes.map((n) => n.node)).toEqual([NA]);
    expect(a.operator.totals.credited_usd).toBe(2);
    expect(a.operator.nodes[0].cost.set).toBe(false);
    expect(a.buyer.spend.recorded_usd).toBe(5);
    expect(a.buyer.balance?.total_spendable_usd).toBe(11);
    expect(JSON.stringify(a)).not.toContain(NB);
    expect(JSON.stringify(a)).not.toContain("bob");
    expect(JSON.stringify(a)).not.toContain("rent.gpu");

    const b = (await (await getEarnings(get("/api/v1/earnings?window=24h", "c0k_bob"), w.deps)).json()) as EarningsDoc;
    expect(b.operator.nodes.map((n) => n.node)).toEqual([NB]);
    expect(b.operator.totals.credited_usd).toBe(50);
    expect(b.operator.nodes[0].cost).toMatchObject({ set: true, monthly_usd: 500, note: "bob's rack" });
    expect(b.buyer.spend.recorded_usd).toBe(70);
    expect(b.buyer.balance?.total_spendable_usd).toBe(22);

    // Infernet and the balance were only ever asked about the caller, and only about the caller's nodes.
    expect(w.settledCalls).toEqual([{ sub: "sub_alice", nodes: [NA] }, { sub: "sub_bob", nodes: [NB] }]);
    expect(new Set(w.balanceCalls)).toEqual(new Set(["sub_alice", "sub_bob"]));
  });

  test("no query parameter or body field can name another account", async () => {
    const w = await world();
    await w.earnings.recordJobs([job("b1", NB, 50, PC)]);
    const a = (await (await getEarnings(get(`/api/v1/earnings?window=24h&user=u_bob&user_id=u_bob&account=u_bob&subject=sub_bob&node=${NB}`, "c0k_alice"), w.deps)).json()) as EarningsDoc;
    expect(a.account.id).toBe("u_alice");
    expect(a.operator.totals.credited_usd).toBe(0);
    const r = await putCosts(put({ user_id: "u_bob", account: "u_bob", nodes: [{ node: NB, monthly_usd: 1, user_id: "u_bob" }] }, "c0k_alice"), w.deps);
    expect(r.status).toBe(404);
  });

  test("setting the cost of a node on another account is refused, and a mixed request writes nothing", async () => {
    const w = await world();
    const r = await putCosts(put({ nodes: [{ node: NA, monthly_usd: 10 }, { node: NB, monthly_usd: 999 }] }, "c0k_alice"), w.deps);
    expect(r.status).toBe(404);
    expect(((await r.json()) as { error: { type: string } }).error.type).toBe("not_your_node");
    expect((await w.earnings.claims(USERS.alice.id))[0].cost_usd_per_month).toBeNull();
    expect((await w.earnings.claims(USERS.bob.id))[0].cost_usd_per_month).toBeNull();
    // Nor did alice gain a claim on bob's node.
    expect((await w.earnings.claims(USERS.alice.id)).map((c) => c.node)).toEqual([NA]);

    const costs = (await (await getCosts(get("/api/v1/earnings/costs", "c0k_alice"), w.deps)).json()) as { nodes: { node: string }[] };
    expect(costs.nodes.map((n) => n.node)).toEqual([NA]);
  });

  test("claiming someone else's node id in the browser does not open its buyers or its settled credits", async () => {
    const w = await world({ infernet: () => ({ linked: true, providers: [], hours: [{ provider_id: "p", c0mpute_node: NB, at: NOW - H, jobs: 1, earned_usd: 40, own_jobs: 0, own_usd: 0 }] }) });
    await w.earnings.recordJobs([job("b1", NB, 50, PC)]);
    await w.market.file({ job_id: "b1", type: "diffusion.txt2img", node: NB, peer: PB, buyer_peer: PC, cost_usd: 50, at: NOW - H });
    await w.market.close("b1", 1, null, USERS.cust.id);
    // Anyone can add a node id to their dashboard: that is a claim, not proof.
    await w.earnings.claim(USERS.alice.id, { node: NB, via: "web" });

    const a = (await (await getEarnings(get("/api/v1/earnings?window=24h", "c0k_alice"), w.deps)).json()) as EarningsDoc;
    const row = a.operator.nodes.find((n) => n.node === NB)!;
    expect(row.verified).toBe(false);
    // The credited sum is public (it is on /nodes); who paid and what settled is not hers to see.
    expect(row.credited_usd).toBe(50);
    expect(row.by_buyer).toMatchObject({ customer_usd: 0, unattributed_usd: 50 });
    expect(row.settled).toBeNull();
    expect(a.operator.pnl.customer_revenue_usd).toBe(0);
    expect(w.settledCalls.every((c) => !c.nodes.includes(NB))).toBe(true);

    // Bob, whose node it is, sees the revenue.
    const b = (await (await getEarnings(get("/api/v1/earnings?window=24h", "c0k_bob"), w.deps)).json()) as EarningsDoc;
    expect(b.operator.totals.by_buyer.customer_usd).toBe(50);
  });
});

describe("migration", () => {
  test("an existing database gains the new columns once, keeps its rows, and a second start is a no-op", async () => {
    const sql = memSql();
    // The tables as they were before this change.
    await sql.run(`CREATE TABLE node_jobs (job_id TEXT PRIMARY KEY, node TEXT NOT NULL, type TEXT NOT NULL, completed_at INTEGER NOT NULL, busy_s REAL NOT NULL DEFAULT 0, paid_usd REAL NOT NULL DEFAULT 0)`);
    await sql.run(`CREATE TABLE operator_nodes (user_id TEXT NOT NULL, node TEXT NOT NULL, peer_id TEXT, label TEXT, class TEXT, cost_usd_per_hour REAL, via TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (user_id, node))`);
    await sql.run(`INSERT INTO node_jobs (job_id, node, type, completed_at, busy_s, paid_usd) VALUES ('old', ?, 't', 1, 1, 2)`, [NA]);
    await sql.run(`INSERT INTO operator_nodes (user_id, node, peer_id, cost_usd_per_hour, via, created_at) VALUES ('u_alice', ?, ?, 0.087, 'signed', '2026-11-01T00:00:00Z')`, [NA, PA]);
    for (let start = 0; start < 2; start++) {
      const store = createEarningsStore(sql);
      await store.init();
      await store.recordJobs([job(`new${start}`, NA, 1, PC)]);
    }
    const rows = await sql.all(`SELECT job_id, buyer_peer, billed_elsewhere FROM node_jobs ORDER BY job_id`);
    expect(rows).toEqual([
      { job_id: "new0", buyer_peer: PC, billed_elsewhere: 0 },
      { job_id: "new1", buyer_peer: PC, billed_elsewhere: 0 },
      { job_id: "old", buyer_peer: null, billed_elsewhere: null },
    ]);
    // A cost entered before the change is kept, as the hourly rate.
    const [c] = await createEarningsStore(sql).claims("u_alice");
    expect(c).toMatchObject({ cost_usd_per_hour: 0.087, cost_usd_per_month: null, cost_note: null });
  });
});

describe("the document, end to end", () => {
  test("customer, own, house, pending and unattributed jobs land where they belong", async () => {
    const w = await world();
    await w.earnings.recordJobs([
      job("cust", NA, 10, PC),
      job("own", NA, 4, PA),
      job("house", NA, 300, PG),
      job("open", NA, 3, PC),
      job("bridged", NA, 60, PG, { billed_elsewhere: true }),
      job("bridged-cust", NA, 7, PC, { billed_elsewhere: true }),
      job("nobuyer", NA, 9),
    ]);
    const file = (id: string, buyer: string, usd: number) => w.market.file({ job_id: id, type: "diffusion.txt2img", node: NA, peer: PA, buyer_peer: buyer, cost_usd: usd, at: NOW - H });
    await file("cust", PC, 10);
    await w.market.close("cust", 1, null, USERS.cust.id);
    await file("own", PA, 4);
    await w.market.close("own", 3, "the buyer's own node ran it", USERS.alice.id);
    await file("house", PG, 25);
    await w.market.close("house", 2, "a house account bought it: the house does not pay for capacity without a customer's payment", USERS.house.id);
    await file("open", PC, 3);
    await putCosts(put({ nodes: [{ node: NA, monthly_usd: 73, hourly_usd: 0.1, note: "rent and power" }] }, "c0k_alice"), w.deps);

    const d = (await (await getEarnings(get("/api/v1/earnings?window=24h", "c0k_alice"), w.deps)).json()) as EarningsDoc;
    expect(d.operator.totals.credited_usd).toBe(393);
    expect(d.operator.totals.by_buyer).toEqual({ customer_usd: 10, own_usd: 4, house_usd: 360, pending_usd: 3, not_payable_usd: 0, unattributed_usd: 16 });
    expect(d.operator.totals.unattributed_reasons).toEqual({ billed_on_infernet: 7, buyer_not_recorded: 9 });
    expect(d.operator.pnl.customer_revenue_usd).toBe(10);
    expect(d.operator.pnl.own_house_usage_usd).toBe(364);
    expect(d.operator.pnl.fee_usd).toBe(0.5);
    // 24 hours at $73 a month plus $0.10 an hour.
    expect(d.operator.pnl.cost_usd).toBeCloseTo(2.4 + 2.4, 6);
    expect(d.operator.pnl.net_usd).toBeCloseTo(9.5 - 4.8, 6);
    expect(d.operator.pnl.result).toBe("profit");
    expect(d.operator.fee.status).toBe("charged");
    expect(d.notes.some((n) => n.includes("unattributed"))).toBe(true);
  });

  test("jobs recorded before the buyer was stored are unattributed, never revenue", async () => {
    const w = await world();
    await w.earnings.init();
    // A row as the recorder wrote it before the buyer columns existed.
    await w.sql.run(`INSERT INTO node_jobs (job_id, node, type, completed_at, busy_s, paid_usd) VALUES ('old', ?, 'infernet.inference', ?, 5, 366)`, [NA, NOW - H]);
    const d = (await (await getEarnings(get("/api/v1/earnings?window=24h", "c0k_alice"), w.deps)).json()) as EarningsDoc;
    expect(d.operator.totals.credited_usd).toBe(366);
    expect(d.operator.totals.by_buyer.unattributed_usd).toBe(366);
    expect(d.operator.totals.unattributed_reasons).toEqual({ buyer_not_recorded: 366 });
    expect(d.operator.pnl.customer_revenue_usd).toBe(0);
    expect(d.operator.pnl.result).toBe("cost_not_set");
  });

  test("costs: validation, clearing, and the older single-figure API", async () => {
    const w = await world();
    for (const bad of [{ nodes: [{ node: NA, monthly_usd: -1 }] }, { nodes: [{ node: NA, monthly_usd: "abc" }] }, { nodes: [{ node: NA, hourly_usd: 5000 }] }, { nodes: [{ node: "x" }] }, { nodes: [] }, {}, { nodes: [{ node: NA, note: "n".repeat(201) }] }]) {
      expect((await putCosts(put(bad, "c0k_alice"), w.deps)).status).toBe(400);
    }
    expect((await putCosts(put("{not json", "c0k_alice"), w.deps)).status).toBe(400);
    expect((await putCosts(put({ node: PA, monthly_usd: "$63", note: " Vast 3060 " }, "c0k_alice"), w.deps)).status).toBe(200);
    expect((await w.service.costs(USERS.alice.id))[0]).toMatchObject({ node: NA, monthly_usd: 63, hourly_usd: null, note: "Vast 3060", set: true });
    // The older API states the whole cost as one hourly figure: it replaces the monthly one, it is not added to it.
    await w.earnings.update(USERS.alice.id, NA, { cost_usd_per_hour: 0.2 });
    expect((await w.service.costs(USERS.alice.id))[0]).toMatchObject({ monthly_usd: null, hourly_usd: 0.2, set: true });
    await putCosts(put({ nodes: [{ node: NA, monthly_usd: null, hourly_usd: null }] }, "c0k_alice"), w.deps);
    expect((await w.service.costs(USERS.alice.id))[0]).toMatchObject({ monthly_usd: null, hourly_usd: null, set: false });
    const d = await w.service.doc(USERS.alice, "30d");
    expect(d.operator.nodes[0].cost.window_usd).toBeNull();
  });

  test("spend to your own node is told apart from spend with others", async () => {
    const w = await world();
    await w.spend.record({ subject: "sub_alice", idem_key: "o1", kind: "apps.usage", provider: `c0mpute:${PA}`, cost_usd: 8, at: NOW - H });
    await w.spend.record({ subject: "sub_alice", idem_key: "o1", kind: "apps.usage", provider: `c0mpute:${PA}`, cost_usd: 8, at: NOW - H });
    await w.spend.record({ subject: "sub_alice", idem_key: "o2", kind: "apps.usage", provider: `c0mpute:${PB}`, cost_usd: 2, at: NOW - H });
    const d = await w.service.doc(USERS.alice, "7d");
    expect(d.buyer.spend).toMatchObject({ recorded_usd: 10, charges: 2, to_own_nodes_usd: 8 });
    expect(d.combined).toMatchObject({ own_node_spend_usd: 8, own_node_fee_usd: 0.4, external_spend_usd: 2.4, net_usd: null });
  });
});
