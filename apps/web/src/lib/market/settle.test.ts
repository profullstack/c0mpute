import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { Sql } from "../chat/store";
import { cleanJob, type AggregatorJob } from "../earnings/store";
import type { Charge } from "../live/settle";
import { CHARGED, createMarketStore, fileMarketJobs, MAX_BUYER_USD_PER_HOUR, MAX_JOB_USD, MAX_OPEN_MS, OWN_NODE, ownerLookup, settledElsewhere, settleMarketPass, UNPAID } from "./settle";

// Market settlement: the buyer of an auction job is charged and the node that ran it is paid.

function memSql(): Sql {
  const db = new Database(":memory:");
  return {
    all: async (q, p = []) => db.query(q).all(...(p as never[])) as Record<string, unknown>[],
    run: async (q, p = []) => {
      db.query(q).run(...(p as never[]));
    },
  };
}

const NODE = "12D3KooWSFxwveBjrGy4n1Djg3vpQD5aHPCXYCQHZWruffig7P4J";
const BUYER = "12D3KooWRBhwfeP2Y7TCx1SM6s8rWoXGvYUiYqfGNs6S1ujzBn7m";
const OTHER = "12D3KooWK9tFibPXoRih5r66qatAQL59vj5SWD53PJTLAmaKBdpB";
const T0 = Date.parse("2026-12-06T12:00:00Z");

const job = (over: Partial<AggregatorJob> & { job_id: string }): AggregatorJob => ({
  node: NODE.slice(-8),
  peer: NODE,
  type: "ffmpeg.transcode",
  completed_at_ms: T0,
  seen_at_ms: T0,
  busy_s: 12,
  paid_usd: 1.25,
  buyer: BUYER,
  ...over,
});

/** Accounts and node links as the site keeps them: who owns which node, and their CoinPay subject. */
async function world(links: { peer: string; user: string; sub: string | null }[]) {
  const sql = memSql();
  await sql.run(`CREATE TABLE fleet_node_meta (node TEXT, user_id TEXT, peer_id TEXT)`, []);
  await sql.run(`CREATE TABLE chat_users (id TEXT PRIMARY KEY, coinpay_sub TEXT)`, []);
  const seen = new Set<string>();
  for (const l of links) {
    await sql.run(`INSERT INTO fleet_node_meta (node, user_id, peer_id) VALUES (?, ?, ?)`, [l.peer.slice(-8), l.user, l.peer]);
    if (!seen.has(l.user)) await sql.run(`INSERT INTO chat_users (id, coinpay_sub) VALUES (?, ?)`, [l.user, l.sub]);
    seen.add(l.user);
  }
  const charges: { subject: string; idem_key: string; kind: string; cost_usd: number; provider: string }[] = [];
  let mode: "ok" | "broke" | "down" = "ok";
  const keys = new Set<string>();
  const charge: Charge = async (subject, body) => {
    if (mode === "down") throw new Error("infernet usage-charge: 503");
    if (mode === "broke") return { charged: false, reason: "insufficient_balance" };
    // Idempotent per key, like Infernet.
    if (!keys.has(body.idem_key)) charges.push({ subject, idem_key: body.idem_key, kind: body.kind, cost_usd: body.cost_usd, provider: body.provider });
    keys.add(body.idem_key);
    return { charged: true };
  };
  return { store: createMarketStore(sql), ownerOf: ownerLookup(sql), charge, charges, set: (m: typeof mode) => (mode = m) };
}

const buyerAndSeller = () =>
  world([
    { peer: BUYER, user: "u_buyer", sub: "cp_buyer" },
    { peer: NODE, user: "u_seller", sub: "cp_seller" },
  ]);

describe("market settlement", () => {
  test("a job with a proven buyer charges that buyer once and credits the node", async () => {
    const w = await buyerAndSeller();
    expect(await fileMarketJobs([job({ job_id: "j1" })], w.store)).toBe(1);
    // The same job from a second aggregator is not filed again.
    expect(await fileMarketJobs([job({ job_id: "j1" })], w.store)).toBe(0);
    expect(await settleMarketPass(w.store, w.ownerOf, w.charge, T0)).toEqual({ charged: 1, unpaid: 0, own: 0, retry: 0 });
    expect(w.charges).toEqual([{ subject: "cp_buyer", idem_key: "mkt:j1", kind: "market.ffmpeg.transcode", cost_usd: 1.25, provider: `c0mpute:${NODE}` }]);
    expect(await w.store.get("j1")).toMatchObject({ state: CHARGED, buyer_user: "u_buyer" });
    // Settled: a second pass has nothing to do.
    expect(await settleMarketPass(w.store, w.ownerOf, w.charge, T0)).toEqual({ charged: 0, unpaid: 0, own: 0, retry: 0 });
    expect(w.charges).toHaveLength(1);
    expect(await w.store.totals()).toMatchObject({ charged_jobs: 1, charged_usd: 1.25, open_jobs: 0 });
  });

  test("nothing is filed without a proven buyer, for a job billed elsewhere, a free job, chat or a live relay", async () => {
    const w = await buyerAndSeller();
    const skipped = [
      job({ job_id: "no-buyer", buyer: undefined }),
      job({ job_id: "bridged", billed_elsewhere: true }),
      job({ job_id: "free", paid_usd: 0 }),
      job({ job_id: "chat", type: "infernet.inference" }),
      job({ job_id: "relay", type: "live.relay" }),
      job({ job_id: "no-peer", peer: undefined }),
    ];
    expect(await fileMarketJobs(skipped, w.store)).toBe(0);
    expect(await settleMarketPass(w.store, w.ownerOf, w.charge, T0)).toEqual({ charged: 0, unpaid: 0, own: 0, retry: 0 });
    expect(w.charges).toHaveLength(0);
    expect(settledElsewhere("infernet.inference")).toBe(true);
    expect(settledElsewhere("call.relay")).toBe(true);
    expect(settledElsewhere("ffmpeg.transcode")).toBe(false);
  });

  test("adapter jobs (LoRA training, answers from an adapter) settle here", async () => {
    const w = await buyerAndSeller();
    expect(settledElsewhere("infernet.text.train")).toBe(false);
    expect(settledElsewhere("infernet.text.infer")).toBe(false);
    expect(settledElsewhere("infernet.temporal.train")).toBe(true);
    const jobs = [job({ job_id: "train", type: "infernet.text.train" }), job({ job_id: "ask", type: "infernet.text.infer" }), job({ job_id: "bridged-ask", type: "infernet.text.infer", billed_elsewhere: true })];
    expect(await fileMarketJobs(jobs, w.store)).toBe(2);
    expect(await settleMarketPass(w.store, w.ownerOf, w.charge, T0)).toMatchObject({ charged: 2 });
    expect(w.charges.map((c) => c.kind)).toEqual(["market.infernet.text.train", "market.infernet.text.infer"]);
  });

  test("the aggregator's feed row keeps the buyer only when it is a peer id", () => {
    const row = { job_id: "j", node: NODE.slice(-8), type: "ffmpeg.transcode", completed_at_ms: T0, seen_at_ms: T0, busy_s: 1, paid_usd: 1, peer: NODE };
    expect(cleanJob({ ...row, buyer: BUYER })?.buyer).toBe(BUYER);
    expect(cleanJob({ ...row, buyer: "u_someone" })?.buyer).toBeUndefined();
    expect(cleanJob(row)?.buyer).toBeUndefined();
    expect(cleanJob({ ...row, billed_elsewhere: true })?.billed_elsewhere).toBe(true);
    expect(cleanJob({ ...row, billed_elsewhere: "yes" })?.billed_elsewhere).toBeUndefined();
  });

  test("a buyer whose node is not linked to an account is never charged", async () => {
    const w = await world([{ peer: NODE, user: "u_seller", sub: "cp_seller" }]);
    await fileMarketJobs([job({ job_id: "j1" })], w.store);
    expect(await settleMarketPass(w.store, w.ownerOf, w.charge, T0)).toEqual({ charged: 0, unpaid: 1, own: 0, retry: 0 });
    expect(w.charges).toHaveLength(0);
    expect(await w.store.get("j1")).toMatchObject({ state: UNPAID, reason: "the buyer's node is not linked to an account" });
  });

  test("a short board id that collides with another peer does not prove a link", async () => {
    // OTHER is linked; a different peer that shares its last 8 characters is the buyer.
    const impostor = `12D3KooWImpostorImpostorImpostorImpostorImp${OTHER.slice(-8)}`;
    const w = await world([
      { peer: OTHER, user: "u_victim", sub: "cp_victim" },
      { peer: NODE, user: "u_seller", sub: "cp_seller" },
    ]);
    await fileMarketJobs([job({ job_id: "j1", buyer: impostor })], w.store);
    expect(await settleMarketPass(w.store, w.ownerOf, w.charge, T0)).toMatchObject({ charged: 0, unpaid: 1 });
    expect(w.charges).toHaveLength(0);
  });

  test("buying from your own node moves no money", async () => {
    const w = await world([
      { peer: BUYER, user: "u_same", sub: "cp_same" },
      { peer: NODE, user: "u_same", sub: "cp_same" },
    ]);
    await fileMarketJobs([job({ job_id: "j1" })], w.store);
    expect(await settleMarketPass(w.store, w.ownerOf, w.charge, T0)).toEqual({ charged: 0, unpaid: 0, own: 1, retry: 0 });
    expect(w.charges).toHaveLength(0);
    expect(await w.store.get("j1")).toMatchObject({ state: OWN_NODE });
  });

  test("a node nobody linked is still paid: Infernet credits it by peer id", async () => {
    const w = await world([{ peer: BUYER, user: "u_buyer", sub: "cp_buyer" }]);
    await fileMarketJobs([job({ job_id: "j1" })], w.store);
    expect(await settleMarketPass(w.store, w.ownerOf, w.charge, T0)).toMatchObject({ charged: 1 });
    expect(w.charges[0]!.provider).toBe(`c0mpute:${NODE}`);
  });

  test("no CoinPay account or no balance closes the job unpaid, with the reason", async () => {
    const a = await world([
      { peer: BUYER, user: "u_buyer", sub: null },
      { peer: NODE, user: "u_seller", sub: "cp_seller" },
    ]);
    await fileMarketJobs([job({ job_id: "j1" })], a.store);
    expect(await settleMarketPass(a.store, a.ownerOf, a.charge, T0)).toMatchObject({ unpaid: 1, charged: 0 });
    expect((await a.store.get("j1"))!.reason).toBe("the buyer has no CoinPay account to pay from");

    const b = await buyerAndSeller();
    b.set("broke");
    await fileMarketJobs([job({ job_id: "j2" })], b.store);
    expect(await settleMarketPass(b.store, b.ownerOf, b.charge, T0)).toMatchObject({ unpaid: 1, charged: 0 });
    expect(await b.store.get("j2")).toMatchObject({ state: UNPAID, reason: "insufficient_balance" });
  });

  test("a billing outage leaves the job open to retry, then gives up after a week", async () => {
    const w = await buyerAndSeller();
    w.set("down");
    await fileMarketJobs([job({ job_id: "j1" })], w.store);
    expect(await settleMarketPass(w.store, w.ownerOf, w.charge, T0)).toEqual({ charged: 0, unpaid: 0, own: 0, retry: 1 });
    expect((await w.store.get("j1"))!.state).toBe(0);
    w.set("ok");
    expect(await settleMarketPass(w.store, w.ownerOf, w.charge, T0 + 120_000)).toMatchObject({ charged: 1 });

    w.set("down");
    await fileMarketJobs([job({ job_id: "j2" })], w.store);
    expect(await settleMarketPass(w.store, w.ownerOf, w.charge, T0 + MAX_OPEN_MS + 1)).toMatchObject({ unpaid: 1, retry: 0 });
    expect((await w.store.get("j2"))!.reason).toBe("billing could not be reached for 7 days");
  });

  test("a house account is never charged, and an unknown one waits instead of being charged", async () => {
    const w = await buyerAndSeller();
    await fileMarketJobs([job({ job_id: "j1" })], w.store);
    expect(await settleMarketPass(w.store, w.ownerOf, w.charge, T0, async () => true)).toEqual({ charged: 0, unpaid: 1, own: 0, retry: 0 });
    expect(w.charges).toHaveLength(0);
    expect((await w.store.get("j1"))!.reason).toContain("house account");

    // Billing cannot say whether the buyer is one of ours: the job stays open, then expires unpaid.
    await fileMarketJobs([job({ job_id: "j2" })], w.store);
    const unknown = async () => {
      throw new Error("balance unavailable");
    };
    expect(await settleMarketPass(w.store, w.ownerOf, w.charge, T0, unknown)).toEqual({ charged: 0, unpaid: 0, own: 0, retry: 1 });
    expect((await w.store.get("j2"))!.state).toBe(0);
    expect(await settleMarketPass(w.store, w.ownerOf, w.charge, T0 + MAX_OPEN_MS + 1, unknown)).toMatchObject({ unpaid: 1, retry: 0 });
    expect(w.charges).toHaveLength(0);
    // Once it can be told the buyer is a customer, a fresh job is charged as usual.
    await fileMarketJobs([job({ job_id: "j3" })], w.store);
    expect(await settleMarketPass(w.store, w.ownerOf, w.charge, T0, async () => false)).toMatchObject({ charged: 1 });
  });

  test("the house pays an outside node for the work, up to a daily cap", async () => {
    const w = await buyerAndSeller();
    const house = async (sub: string) => sub === "cp_buyer";
    await fileMarketJobs([job({ job_id: "j1", paid_usd: 1.5 })], w.store);
    expect(await settleMarketPass(w.store, w.ownerOf, w.charge, T0, house)).toMatchObject({ charged: 1 });
    await fileMarketJobs([job({ job_id: "j2", paid_usd: 1.5 })], w.store);
    expect(await settleMarketPass(w.store, w.ownerOf, w.charge, T0, house)).toMatchObject({ charged: 0, unpaid: 1 });
    expect((await w.store.get("j2"))!.reason).toContain("in a day");
    expect(w.charges).toHaveLength(1);
  });

  test("one job is capped, and so is what a buyer is charged in an hour", async () => {
    const w = await buyerAndSeller();
    await fileMarketJobs([job({ job_id: "huge", paid_usd: 900 })], w.store);
    expect((await w.store.get("huge"))!.cost_usd).toBe(MAX_JOB_USD);
    await settleMarketPass(w.store, w.ownerOf, w.charge, T0);
    expect(w.charges[0]!.cost_usd).toBe(MAX_JOB_USD);
    // Fill the hour to the cap, then one more job goes unpaid.
    const more = Math.floor(MAX_BUYER_USD_PER_HOUR / MAX_JOB_USD) - 1;
    await fileMarketJobs(
      Array.from({ length: more + 1 }, (_, i) => job({ job_id: `n${i}`, paid_usd: MAX_JOB_USD })),
      w.store,
    );
    const r = await settleMarketPass(w.store, w.ownerOf, w.charge, T0);
    expect(r.charged).toBe(more);
    expect(r.unpaid).toBe(1);
    expect((await w.store.get(`n${more}`))!.reason).toContain("hourly cap");
    // An hour later the cap has room again.
    await fileMarketJobs([job({ job_id: "later", completed_at_ms: T0 + 3_700_000 })], w.store);
    expect(await settleMarketPass(w.store, w.ownerOf, w.charge, T0 + 3_700_000)).toMatchObject({ charged: 1 });
  });
});
