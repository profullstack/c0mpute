import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { Sql } from "../chat/store";
import { createAppUsageStore, type UsageReport } from "../disk/apps";
import { billableMicros, createBillingStore, createDbBilling, HOUSE_RATES, idemKeyFor, RETRY_DAYS, type ChargeResult } from "./billing";
import { createDbService, createDbStore, DbError, METER_NOTE, MIN_NODE_VERSION } from "./service";

function memSql(): Sql {
  const db = new Database(":memory:");
  return {
    all: async (q, p = []) => db.query(q).all(...(p as never[])) as Record<string, unknown>[],
    run: async (q, p = []) => {
      db.query(q).run(...(p as never[]));
    },
  };
}

const APP = "0123456789abcdef0123";
const OTHER_APP = "fedcba98765432100000";
const P1 = "12D3KooWS4GCJ6c46n3yN6vKTAmQ2Faqx1Yufvkhob6bJxgFtvuX";
const P2 = "12D3KooWK9tFibPXoRih5r66qatAQL59vj5SWD53PJTLAmaKBdpB";
const ROGUE = "12D3KooWRoGUE111111111111111111111111111111111111111";
const SINCE = Date.parse("2026-12-04T18:00:00Z");
const H0 = SINCE / 1000; // first charged hour, unix seconds

/** A 512 MiB, 0.5 CPU database busy all hour at the house rates: $0.005 CPU + $0.001 RAM. */
const report = (o: Partial<UsageReport> = {}): UsageReport => ({
  app_id: APP,
  owner: "a".repeat(64),
  holder: P1,
  hour: H0,
  secs: 3600,
  cpu_s: 1800,
  ram_gib_h: 0.5,
  disk_gib_h: 0,
  rx_bytes: 0,
  tx_bytes: 0,
  rates: { ...HOUSE_RATES },
  ...o,
});

async function setup(o: { sub?: string | null; holders?: string[] | null } = {}) {
  const sql = memSql();
  const clock = { now: SINCE + 2 * 3_600_000 };
  await sql.run(`CREATE TABLE chat_users (id TEXT PRIMARY KEY, coinpay_sub TEXT)`);
  await sql.run(`INSERT INTO chat_users (id, coinpay_sub) VALUES ('u1', ?)`, [o.sub === undefined ? "cp_sub_1" : o.sub]);
  const store = createBillingStore(sql, () => new Date(clock.now));
  await store.ensure();
  await sql.run(
    `INSERT INTO c0_databases (id, user_id, name, app_name, node_id, memory_mb, millicpus, replicas, status, app_id, created_at, updated_at)
     VALUES ('db1', 'u1', 'shop', 'db-aaaaaaaa-shop', 'n_cloud', 512, 500, 3, 'ready', ?, 'x', 'x')`,
    [APP],
  );
  const usage = createAppUsageStore(sql);
  const calls: { subject: string; body: Record<string, unknown> }[] = [];
  const answer: { next: ChargeResult } = { next: { charged: true, balance_usd: 9 } };
  const state = { holders: o.holders === undefined ? [P1, P2] : o.holders };
  const billing = createDbBilling({
    store,
    charge: async (subject, body) => {
      calls.push({ subject, body });
      return answer.next;
    },
    holders: async () => state.holders,
    now: () => clock.now,
    sinceMs: SINCE,
  });
  const rows = () => sql.all(`SELECT * FROM c0_database_charges ORDER BY hour, holder`);
  return { sql, store, usage, billing, calls, answer, clock, state, rows };
}

describe("billableMicros", () => {
  const size = { memory_mb: 512, millicpus: 500 };
  test("a busy 512 MiB, 0.5 CPU hour at the house rates is $0.006", () => {
    expect(billableMicros(report(), size)).toBe(6000);
  });
  test("an idle hour pays RAM and disk only", () => {
    expect(billableMicros(report({ cpu_s: 0 }), size)).toBe(1000);
  });
  test("usage is cut to what the database was sized for, rates to the house rates", () => {
    const greedy = report({ cpu_s: 64 * 3600, ram_gib_h: 1024, rates: { cpu_hour: 1e9, ram_gib_hour: 1e9, disk_gib_month: 1e9, egress_gib: 1e9 } });
    expect(billableMicros(greedy, size)).toBe(6000);
    // 4 GiB of disk and 20 GiB out an hour at most.
    expect(billableMicros(report({ cpu_s: 0, ram_gib_h: 0, disk_gib_h: 9999, tx_bytes: 2 ** 50 }), size)).toBe(Math.floor((4 / 720) * 4000 + 20 * 10_000));
  });
  test("a cheaper node is paid its own rate", () => {
    expect(billableMicros(report({ rates: { ...HOUSE_RATES, cpu_hour: 5000 } }), size)).toBe(3500);
  });
  test("garbage is nothing", () => {
    expect(billableMicros(report({ cpu_s: NaN, ram_gib_h: -1 }), size)).toBe(0);
  });
});

describe("database billing pass", () => {
  test("one filed hour becomes one charge: kind apps.usage, the holder as provider, key = app + holder + hour", async () => {
    const t = await setup();
    await t.usage.record([report()]);
    expect(await t.billing.pass()).toMatchObject({ charged: 1, charged_micros: 6000, unpaid: 0, refused: 0 });
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0].subject).toBe("cp_sub_1");
    expect(t.calls[0].body).toMatchObject({ idem_key: `apps.usage:${APP}:${P1}:${H0}`, kind: "apps.usage", cost_usd: 0.006, provider: `c0mpute:${P1}` });
    expect(t.calls[0].body.meta).toMatchObject({ app_id: APP, database: "shop", hour: "2026-12-04T18:00:00.000Z" });
    expect(idemKeyFor(APP, P1, H0 * 1000)).toBe(`apps.usage:${APP}:${P1}:${H0}`);
    // A second pass charges nothing again.
    expect(await t.billing.pass()).toMatchObject({ charged: 0 });
    expect(t.calls).toHaveLength(1);
    expect(await t.billing.summary("u1", APP)).toMatchObject({ charged_usd: 0.006, unpaid_usd: 0, hours_charged: 1, last_charged_hour: "2026-12-04T18:00:00.000Z" });
  });

  test("hours metered before the launch are never charged", async () => {
    const t = await setup();
    await t.usage.record([report({ hour: H0 - 3600 }), report({ hour: H0 - 24 * 3600 })]);
    expect(await t.billing.pass()).toMatchObject({ charged: 0, unpaid: 0, deferred: 0 });
    expect(t.calls).toHaveLength(0);
  });

  test("an app that is not an account database is left alone", async () => {
    const t = await setup();
    await t.usage.record([report({ app_id: OTHER_APP })]);
    expect(await t.billing.pass()).toMatchObject({ charged: 0 });
    expect(t.calls).toHaveLength(0);
  });

  test("a node the gateway does not list as a holder is never paid", async () => {
    const t = await setup();
    await t.usage.record([report({ holder: ROGUE }), report({ holder: P2 })]);
    expect(await t.billing.pass()).toMatchObject({ charged: 1, refused: 1 });
    expect(t.calls.map((c) => c.body.provider)).toEqual([`c0mpute:${P2}`]);
    const rows = await t.rows();
    expect(rows.find((r) => r.holder === ROGUE)).toMatchObject({ status: "refused" });
    // Refused is final.
    expect(await t.billing.pass()).toMatchObject({ charged: 0, refused: 0 });
  });

  test("when the gateway cannot say who holds it, the hour waits", async () => {
    const t = await setup({ holders: null });
    await t.usage.record([report()]);
    expect(await t.billing.pass()).toMatchObject({ charged: 0, deferred: 1 });
    expect(await t.rows()).toHaveLength(0);
    t.state.holders = [P1];
    expect(await t.billing.pass()).toMatchObject({ charged: 1 });
  });

  test("an empty balance leaves the hour unpaid, retried with the same key and amount, then charged", async () => {
    const t = await setup();
    await t.usage.record([report()]);
    t.answer.next = { charged: false, reason: "insufficient_balance" };
    expect(await t.billing.pass()).toMatchObject({ charged: 0, unpaid: 1 });
    expect(await t.billing.owedMicros("u1")).toBe(6000);
    // The report is filed again with other numbers (a late duplicate): the amount first priced stands.
    await t.usage.record([report({ cpu_s: 900 })]);
    t.answer.next = { charged: true, balance_usd: 5 };
    expect(await t.billing.pass()).toMatchObject({ charged: 1, charged_micros: 6000 });
    expect(t.calls).toHaveLength(2);
    expect(t.calls[1].body).toMatchObject({ idem_key: t.calls[0].body.idem_key, cost_usd: 0.006 });
    expect(await t.billing.owedMicros("u1")).toBe(0);
    expect((await t.rows())[0]).toMatchObject({ status: "charged", tries: 2, amount_micros: 6000 });
  });

  test("an empty balance costs one billing call a pass, however many hours are unpaid; a top-up then pays them all", async () => {
    const t = await setup();
    await t.usage.record([report(), report({ hour: H0 + 3600 }), report({ hour: H0 + 7200 })]);
    t.answer.next = { charged: false, reason: "insufficient_balance" };
    expect(await t.billing.pass()).toMatchObject({ charged: 0, unpaid: 3 });
    expect(t.calls).toHaveLength(1);
    expect(await t.billing.owedMicros("u1")).toBe(18000);
    expect(await t.billing.pass()).toMatchObject({ unpaid: 3 });
    expect(t.calls).toHaveLength(2);
    // Only the hour that was sent counts a try.
    expect((await t.rows()).map((r) => r.tries)).toEqual([2, 1, 1]);
    t.answer.next = { charged: true, balance_usd: 1 };
    expect(await t.billing.pass()).toMatchObject({ charged: 3, charged_micros: 18000, unpaid: 0 });
    expect(t.calls).toHaveLength(5);
    expect(await t.billing.owedMicros("u1")).toBe(0);
  });

  test("an unpaid hour is written off after the retry window", async () => {
    const t = await setup();
    await t.usage.record([report()]);
    t.answer.next = { charged: false, reason: "insufficient_balance" };
    await t.billing.pass();
    t.clock.now += (RETRY_DAYS + 1) * 24 * 3_600_000;
    expect(await t.billing.pass()).toMatchObject({ charged: 0, unpaid: 0 });
    expect((await t.rows())[0]).toMatchObject({ status: "written_off" });
    expect(await t.billing.owedMicros("u1")).toBe(0);
    expect(t.calls).toHaveLength(1);
  });

  test("an account with no CoinPay subject is unpaid (no_account), billing is never called", async () => {
    const t = await setup({ sub: null });
    await t.usage.record([report()]);
    expect(await t.billing.pass()).toMatchObject({ unpaid: 1 });
    expect(t.calls).toHaveLength(0);
    expect((await t.rows())[0]).toMatchObject({ status: "unpaid", reason: "no_account" });
  });

  test("billing down: nothing is filed, the same key goes out next pass; a reused key is refused for good", async () => {
    const t = await setup();
    await t.usage.record([report()]);
    t.answer.next = { error: "timeout" };
    expect(await t.billing.pass()).toMatchObject({ deferred: 1 });
    expect(await t.rows()).toHaveLength(0);
    t.answer.next = { conflict: "idem_key reused" };
    expect(await t.billing.pass()).toMatchObject({ refused: 1 });
    expect(await t.billing.pass()).toMatchObject({ refused: 0, charged: 0 });
    expect(t.calls).toHaveLength(2);
  });

  test("an hour that costs under a micro-dollar is waived", async () => {
    const t = await setup();
    await t.usage.record([report({ cpu_s: 0, ram_gib_h: 0 })]);
    expect(await t.billing.pass()).toMatchObject({ waived: 1, charged: 0 });
    expect(t.calls).toHaveLength(0);
  });
});

describe("databases service with billing", () => {
  const sealer = { seal: (p: string) => p, open: (s: string) => s };
  function svc(owed: number) {
    return createDbService({
      store: createDbStore(memSql()),
      sealer,
      cloudNode: async () => ({ id: "n_cloud", user_id: "house", version: MIN_NODE_VERSION, last_seen_at: null }),
      gateway: "https://gw.example",
      live: async () => null,
      info: async () => null,
      maxPerAccount: 3,
      regions: {},
      billing: { owedMicros: async () => owed, summary: async () => ({ charged_usd: 0.012, unpaid_usd: 0 }) },
    });
  }

  test("the view says the meter is charged", async () => {
    const v = await svc(0).create("u1", { name: "shop" });
    expect(v.meter.note).toBe(METER_NOTE);
    expect(v.meter.note).not.toContain("not charged");
  });

  test("an account with unpaid usage cannot create another database (402)", async () => {
    const e = await svc(6000)
      .create("u1", { name: "shop" })
      .then(
        () => null,
        (x) => x,
      );
    expect(e).toBeInstanceOf(DbError);
    expect([e.status, e.code]).toEqual([402, "unpaid"]);
    expect(e.message).toContain("$0.0060");
  });
});
