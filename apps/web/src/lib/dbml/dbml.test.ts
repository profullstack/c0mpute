import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { runOp } from "@c0mpute/dbml-engine";
import type { Sql } from "../chat/store";
import { dbmlTool, DBML_TOOL_NAMES } from "./mcp";
import {
  BAN_MS,
  CHECK_FIRST,
  createDbmlService,
  DbmlError,
  ENGINE,
  FREE_PER_DAY,
  KIND,
  parseCall,
  parseNodeState,
  PRICE_USD,
  priceCard,
  QUEUE_TIMEOUT_MS,
  type Charger,
  type NodeState,
} from "./service";
import { createFreeStore } from "./store";

function memSql(): Sql {
  const db = new Database(":memory:");
  return {
    all: async (q, p = []) => db.query(q).all(...(p as never[])) as Record<string, unknown>[],
    run: async (q, p = []) => {
      db.query(q).run(...(p as never[]));
    },
  };
}

const NODE = "12D3KooWRBhwfeP2Y7TCx1SM6s8rWoXGvYUiYqfGNs6S1ujzBn7m";
const LIAR = "12D3KooWK9tFibPXoRih5r66qatAQL59vj5SWD53PJTLAmaKBdpB";
const buyer = { id: "u1", coinpay_sub: "cp_sub_1" };
const GOOD = "Table users {\n  id int [pk]\n  email varchar [unique, not null]\n  created_at timestamp\n}";

const state = (over: Partial<NodeState> = {}): NodeState => ({ ready: true, reason: null, engine: ENGINE, runtime: "node 24.0.0", free: 8, version: "0.3.137", results: [], ...over });

function setup(opts: { balance?: number | null; funds?: number; admin?: boolean; billingDown?: boolean; random?: number } = {}) {
  let t = Date.parse("2026-12-01T00:00:00Z");
  const charges: { subject: string; idem_key: string; kind: string; cost_usd: number; provider: string }[] = [];
  let funds = opts.funds ?? 100;
  const charge: Charger = async (subject, body) => {
    if (opts.billingDown) return { error: "billing did not answer" };
    if (funds < body.cost_usd) return { charged: false, reason: "insufficient_balance", balance_usd: funds };
    funds -= body.cost_usd;
    charges.push({ subject, ...body });
    return { charged: true, balance_usd: funds };
  };
  const free = createFreeStore(memSql());
  const logs: string[] = [];
  const svc = createDbmlService({
    charge,
    balance: async () => (opts.balance === undefined ? 10 : opts.balance),
    isAdmin: async () => opts.admin === true,
    free,
    local: runOp,
    topUpUrl: "https://c0mpute.com/checkout",
    now: () => t,
    random: () => opts.random ?? 0.5,
    log: (m) => logs.push(m),
  });
  return { svc, charges, free, logs, advance: (ms: number) => (t += ms) };
}

/** A node that polls until stopped and answers with `answer` (the real engine by default). */
function runNode(svc: ReturnType<typeof setup>["svc"], peer: string, answer = (op: string, body: unknown) => runOp(op, body)) {
  let stop = false;
  let results: NodeState["results"] = [];
  const loop = (async () => {
    while (!stop) {
      const r = await svc.nodePoll(peer, state({ results }), { holdMs: 30 });
      results = results.filter((x) => !r.ack.includes(x.id));
      for (const j of r.jobs) {
        const a = answer(j.op, j.body);
        results.push({ id: j.id, ran: true, status: a.status, body_json: JSON.stringify(a.body), ms: 1, error: null });
      }
      await new Promise((res) => setTimeout(res, 2));
    }
  })();
  return async () => {
    stop = true;
    await loop;
  };
}

describe("dbml on the network", () => {
  test("price card and input checks", () => {
    expect(priceCard().price_usd_per_call).toBe(PRICE_USD);
    expect(priceCard().free_calls_per_day).toBe(FREE_PER_DAY);
    expect(parseCall("nope", {})).toMatchObject({ ok: false, status: 404 });
    expect(parseCall("review", "x")).toMatchObject({ ok: false, status: 400 });
    expect(parseCall("review", { dbml: "x".repeat(1024 * 1024 + 1) })).toMatchObject({ ok: false, status: 413 });
    expect(parseCall("review", { dbml: GOOD })).toMatchObject({ ok: true, op: "review" });
    const s = parseNodeState({ ready: true, engine: "1", free: 999, results: [{ id: "dbml_abcdef", ran: true, status: 200, body_json: "{}" }, { nope: 1 }] });
    expect(s?.free).toBe(16);
    expect(s?.results.length).toBe(1);
    expect(parseNodeState("x")).toBeNull();
  });

  test("no node online: answered here, free, not counted", async () => {
    const { svc, charges, free } = setup();
    const r = await svc.call(buyer, "review", { dbml: GOOD });
    expect(r.status).toBe(200);
    expect(r.meta.served_by).toBe("c0mpute.com");
    expect(r.meta.cost_usd).toBe(0);
    expect(charges.length).toBe(0);
    expect(await free.used("u1", "2026-12-01")).toBe(0);
  });

  test("a node serves the call; the first ones are free, then each success is charged to the node's credit", async () => {
    const { svc, charges } = setup();
    const stop = runNode(svc, NODE);
    try {
      for (let i = 1; i <= FREE_PER_DAY; i++) {
        const r = await svc.call(buyer, "review", { dbml: GOOD });
        expect(r.meta.served_by).toBe(NODE);
        expect(r.meta.free).toBe(true);
        expect(r.meta.free_left).toBe(FREE_PER_DAY - i);
        expect(r.meta.verified).toBe(true);
        expect(r.body).toEqual(runOp("review", { dbml: GOOD }).body);
      }
      expect(charges.length).toBe(0);
      const paid = await svc.call(buyer, "dbml-to-sql", { dbml: GOOD, dialect: "mysql" });
      expect(paid.status).toBe(200);
      expect(paid.meta.cost_usd).toBe(PRICE_USD);
      expect(paid.meta.free).toBe(false);
      expect(charges).toEqual([{ subject: "cp_sub_1", idem_key: `dbml:${paid.meta.id}`, kind: KIND, cost_usd: PRICE_USD, provider: `c0mpute:${NODE}`, meta: expect.any(Object) } as never]);
      // A schema that does not parse is answered (422) and never charged.
      const bad = await svc.call(buyer, "parse", { dbml: "Table x {" });
      expect(bad.status).toBe(422);
      expect(bad.meta.cost_usd).toBe(0);
      expect(charges.length).toBe(1);
      expect(svc.status().nodes_online).toBe(1);
    } finally {
      await stop();
    }
  });

  test("a failed free call gives its slot back", async () => {
    const { svc, free } = setup();
    const stop = runNode(svc, NODE);
    try {
      const r = await svc.call(buyer, "parse", { dbml: "Table x {" });
      expect(r.status).toBe(422);
      expect(r.meta.free_left).toBe(FREE_PER_DAY);
      expect(await free.used("u1", "2026-12-01")).toBe(0);
    } finally {
      await stop();
    }
  });

  test("a node that lies is caught, banned, and its call is ours and free", async () => {
    const { svc, charges, logs, advance } = setup();
    const stop = runNode(svc, LIAR, (op, body) => {
      const a = runOp(op, body);
      return { status: a.status, body: { ...(a.body as object), score: 100, findings: [] } };
    });
    try {
      const r = await svc.call(buyer, "review", { dbml: "Table t { a int }" });
      expect(r.meta.served_by).toBe("c0mpute.com");
      expect(r.meta.note).toContain("differed");
      expect((r.body as { score: number }).score).toBeLessThan(100);
      expect(charges.length).toBe(0);
      expect(logs.some((l) => l.includes("banned"))).toBe(true);
      expect(svc.status().nodes_online).toBe(0);
      const again = await svc.call(buyer, "review", { dbml: GOOD });
      expect(again.meta.served_by).toBe("c0mpute.com");
      advance(BAN_MS + 1);
    } finally {
      await stop();
    }
  });

  test("answers are spot-checked once a node has a record", async () => {
    const { svc } = setup({ random: 0.99 });
    const stop = runNode(svc, NODE);
    try {
      for (let i = 0; i < CHECK_FIRST; i++) expect((await svc.call({ id: `u${i}`, coinpay_sub: null }, "format", { dbml: GOOD })).meta.verified).toBe(true);
      expect((await svc.call({ id: "ux", coinpay_sub: null }, "format", { dbml: GOOD })).meta.verified).toBe(false);
    } finally {
      await stop();
    }
  });

  test("paid calls need an account and a balance; admins are never charged", async () => {
    const used = async (s: ReturnType<typeof setup>) => {
      for (let i = 0; i < FREE_PER_DAY; i++) await s.free.take("u1", "2026-12-01");
    };
    const a = setup({ balance: 0 });
    await used(a);
    expect(a.svc.call(buyer, "review", { dbml: GOOD })).rejects.toMatchObject({ status: 402, code: "insufficient_balance" });
    const b = setup();
    await used(b);
    expect(b.svc.call({ id: "u1", coinpay_sub: null }, "review", { dbml: GOOD })).rejects.toBeInstanceOf(DbmlError);
    const c = setup({ admin: true });
    await used(c);
    const stop = runNode(c.svc, NODE);
    try {
      const r = await c.svc.call(buyer, "review", { dbml: GOOD });
      expect(r.meta.served_by).toBe(NODE);
      expect(r.meta.cost_usd).toBe(0);
      expect(c.charges.length).toBe(0);
    } finally {
      await stop();
    }
  });

  test("billing down: the answer is served uncharged", async () => {
    const s = setup({ billingDown: true });
    for (let i = 0; i < FREE_PER_DAY; i++) await s.free.take("u1", "2026-12-01");
    const stop = runNode(s.svc, NODE);
    try {
      const r = await s.svc.call(buyer, "review", { dbml: GOOD });
      expect(r.status).toBe(200);
      expect(r.meta.cost_usd).toBe(0);
      expect(r.meta.note).toContain("not charged");
    } finally {
      await stop();
    }
  });

  test("nodes on another engine version get nothing; a call nobody takes is answered here", async () => {
    const { svc, advance } = setup();
    await svc.nodePoll(NODE, state({ engine: "0" }));
    expect(svc.status().nodes_online).toBe(0);
    await svc.nodePoll(NODE, state());
    const p = svc.call({ id: "u2", coinpay_sub: null }, "validate", { dbml: GOOD });
    await new Promise((r) => setTimeout(r, 20));
    advance(QUEUE_TIMEOUT_MS + 1);
    const r = await p;
    expect(r.meta.served_by).toBe("c0mpute.com");
    expect((r.body as { valid: boolean }).valid).toBe(true);
  });

  test("MCP tools: names, free tools, a paid call", async () => {
    const { svc } = setup();
    for (const n of ["validate_dbml", "review_dbml", "dbml_to_sql", "sql_to_dbml", "scaffold_dbml", "list_review_rules", "dbml_syntax"]) expect(DBML_TOOL_NAMES.has(n)).toBe(true);
    const deps = { service: svc, rules: () => runOp("rules", null).body, syntax: () => String(runOp("syntax", null).body) };
    expect((await dbmlTool("dbml_syntax", {}, buyer, deps)).text).toContain("DBML cheat sheet");
    const r = await dbmlTool("scaffold_dbml", { schema: "CREATE TABLE users (id serial PRIMARY KEY, email text NOT NULL);" }, buyer, deps);
    expect(r.isError).toBe(false);
    const v = JSON.parse(r.text);
    expect(v.clean_room).toBe(true);
    expect(v.migrations[0].sql).toContain('CREATE TABLE IF NOT EXISTS "users"');
    expect(v.c0mpute.price_usd).toBe(PRICE_USD);
    const bad = await dbmlTool("parse_dbml", { dbml: "Table x {" }, buyer, deps);
    expect(bad.isError).toBe(false);
  });
});
