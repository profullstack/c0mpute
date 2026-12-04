import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { Sql } from "../chat/store";
import { DBADMIN_TOOLS, dbadminTool } from "./mcp";
import { checkDbUrl, CHECKS, findings, probeJob, readProbe, redactUrl } from "./probe";
import { createDbadminService, HOUSE_FEE, OutOfBalance, runMoney, type Charger, type ExecOutcome } from "./service";
import { createDbadminStore } from "./store";

function memSql(): Sql {
  const db = new Database(":memory:");
  return {
    all: async (q, p = []) => db.query(q).all(...(p as never[])) as Record<string, unknown>[],
    run: async (q, p = []) => {
      db.query(q).run(...(p as never[]));
    },
  };
}

const URL_OK = "postgres://ro:secret@db.example.com:5432/shop?sslmode=require";
const buyer = { id: "u1", coinpay_sub: "cp_sub_1" };

const STDOUT = [
  "### server",
  JSON.stringify([{ version: "PostgreSQL 16.4", database: "shop", db_bytes: 5e9, max_connections: 100, has_pg_stat_statements: 0 }]),
  "### tables",
  JSON.stringify([
    { schema: "public", table: "orders", live_rows: 2_000_000, dead_rows: 900_000, seq_scan: 50_000, idx_scan: 100, total_bytes: 3e9, last_autovacuum: null },
    { schema: "public", table: "users", live_rows: 5000, dead_rows: 10, seq_scan: 3, idx_scan: 900, total_bytes: 1e6 },
  ]),
  "### no_primary_key",
  JSON.stringify([{ schema: "public", table: "events" }]),
  "### fk_without_index",
  JSON.stringify([{ table: "order_items", constraint: "order_items_order_id_fkey", columns: "order_id" }]),
  "### unused_indexes",
  JSON.stringify([{ schema: "public", table: "orders", index: "orders_note_idx", bytes: 50 * 1048576, idx_scan: 0 }]),
  "### cache",
  JSON.stringify([{ hits: 900_000, reads: 100_000, deadlocks: 2 }]),
  "### connections",
  JSON.stringify([{ state: "active", n: 85, oldest_secs: 3 }, { state: "idle in transaction", n: 2, oldest_secs: 1200 }]),
  "### long_queries",
  "[]",
  "### slow_statements",
  'ERROR:  relation "pg_stat_statements" does not exist',
  "### end",
].join("\n");

describe("probe", () => {
  test("the job is read-only, keeps the URL out of the command, and runs every check", () => {
    const j = probeJob(URL_OK);
    expect(j.env.DBA_URL).toBe(URL_OK);
    expect(j.cmd).not.toContain("secret");
    expect(j.cmd).toContain("default_transaction_read_only=on");
    expect(j.cmd).toContain("statement_timeout=15000");
    for (const c of CHECKS) expect(j.cmd).toContain(`### ${c.name}`);
    expect(j.cmd).not.toMatch(/\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE|GRANT)\b/);
  });

  test("reads sections, keeps a failed check's error, and finds the problems", () => {
    const p = readProbe(STDOUT);
    expect(p.ok).toBe(true);
    expect(typeof p.sections.slow_statements).toBe("string");
    const f = findings(p);
    const titles = f.map((x) => x.title).join("\n");
    expect(titles).toContain("Foreign key without an index: order_items (order_id)");
    expect(f.find((x) => x.title.startsWith("Foreign key"))!.fix).toBe("CREATE INDEX CONCURRENTLY ON order_items (order_id);");
    expect(titles).toContain("No primary key: public.events");
    expect(titles).toContain("Unused index orders_note_idx");
    expect(titles).toContain("Bloat: public.orders");
    expect(titles).toContain("Sequential scans on a big table: public.orders");
    expect(titles).toContain("Cache hit ratio 90.0%");
    expect(titles).toContain("87 of 100 connections");
    expect(titles).toContain("Idle in transaction for 20 min");
    expect(titles).toContain("pg_stat_statements is not installed");
    expect(f[0]!.severity).toBe("high");
  });

  test("scale review: standby first, lag and stuck slots, partition before shard, and silence when nothing is needed", () => {
    const probe = (sections: Record<string, unknown[]>) =>
      readProbe(Object.entries(sections).map(([k, v]) => `### ${k}\n${JSON.stringify(v)}`).join("\n") + "\n### end\n");
    const base = { in_recovery: false, wal_level: "replica", synchronous_standby_names: "", archive_mode: "on" };
    const titles = (s: Record<string, unknown[]>) => findings(probe(s)).map((x) => x.title).join("\n");

    // A lone primary: the first step is a standby, and never sharding.
    const lone = titles({ server: [{ db_bytes: 4e9, has_pg_stat_statements: 1 }], replication: [{ ...base, standbys: 0, archive_mode: "off" }], workload: [{ rows_read: 10, rows_written: 5, commits: 10, has_citus: 0 }] });
    expect(lone).toContain("No standby: this primary is the only copy");
    expect(lone).toContain("No WAL archive");
    expect(lone).not.toContain("sharding");
    expect(titles({ replication: [{ ...base, wal_level: "minimal", standbys: 0 }] })).toContain("wal_level is minimal");
    expect(titles({ replication: [{ ...base, standbys: 1 }] })).toContain("One standby");

    // One primary and two healthy standbys with nothing else wrong: only the async note.
    const healthy = findings(probe({
      server: [{ db_bytes: 4e9, has_pg_stat_statements: 1 }],
      replication: [{ ...base, standbys: 2 }],
      standbys: [{ application_name: "a", state: "streaming", replay_lag_bytes: 0, replay_lag_secs: 0 }, { application_name: "b", state: "streaming", replay_lag_bytes: 4096, replay_lag_secs: 1 }],
      replication_slots: [{ slot_name: "a", active: true, retained_bytes: 0 }],
      workload: [{ rows_read: 100, rows_written: 50, commits: 1000, has_citus: 0 }],
    }));
    expect(healthy.map((x) => x.title)).toEqual(["Replication is asynchronous: a failover can lose the last commits"]);
    expect(healthy[0]!.fix).toContain("ANY 1");

    const sick = findings(probe({
      server: [{ db_bytes: 700 * 1024 ** 3, has_pg_stat_statements: 1 }],
      replication: [{ ...base, standbys: 2, synchronous_standby_names: "ANY 1 (a, b)" }],
      standbys: [{ application_name: "a", replay_lag_bytes: 3 * 1024 ** 3, replay_lag_secs: 900 }],
      replication_slots: [{ slot_name: "old_replica", active: false, retained_bytes: 40 * 1024 ** 3 }],
      workload: [{ rows_read: 9e9, rows_written: 1e7, commits: 5e7, has_citus: 0 }],
      tables: [{ schema: "public", table: "events", live_rows: 5e9, dead_rows: 0, seq_scan: 0, idx_scan: 9, total_bytes: 300 * 1024 ** 3, is_partition: 0 }, { schema: "public", table: "events_2026_12", live_rows: 1e9, dead_rows: 0, seq_scan: 0, idx_scan: 9, total_bytes: 80 * 1024 ** 3, is_partition: 1 }],
    }));
    const t = sick.map((x) => x.title).join("\n");
    expect(t).toContain("Standby a is 900 s behind");
    expect(t).toContain("Inactive replication slot old_replica is holding");
    expect(sick.find((x) => x.title.startsWith("Inactive"))!.severity).toBe("high");
    expect(t).toContain("Read-heavy workload with a standby available");
    expect(t).toContain("Partition candidate: public.events is 300 GB");
    expect(t).not.toContain("events_2026_12");
    expect(t).toContain("700 GB on one primary: plan for sharding");
    expect(t).not.toContain("asynchronous");
    // A standby being probed reports its own delay, not a missing standby.
    expect(titles({ replication: [{ ...base, in_recovery: true, standbys: 0, own_replay_delay_secs: 1800 }] })).toContain("This standby last replayed a transaction 30 min ago");
  });

  test("a connection failure is an error, not findings", () => {
    const p = readProbe('### error\n"FATAL:  password authentication failed for user \\"ro\\""\n');
    expect(p.ok).toBe(false);
    expect(p.error).toContain("password authentication failed");
  });

  test("URLs: postgres only, a user, no private or local hosts; password hidden for display", () => {
    expect(checkDbUrl(URL_OK)).not.toBeNull();
    expect(checkDbUrl("postgresql://u:p@db.neon.tech/x")).not.toBeNull();
    for (const bad of ["mysql://u:p@db.example.com/x", "postgres://db.example.com/x", "postgres://u:p@localhost/x", "postgres://u:p@127.0.0.1/x", "postgres://u:p@10.0.0.5/x", "postgres://u:p@192.168.1.2/x", "postgres://u:p@172.20.0.1/x", "postgres://u:p@db.internal/x", "postgres://u:p@[::1]/x", 42])
      expect(checkDbUrl(bad)).toBeNull();
    expect(redactUrl(URL_OK)).not.toContain("secret");
    expect(redactUrl(URL_OK)).toContain("****");
  });
});

describe("money", () => {
  test("usage + 5% on probe time; nothing when the probe did not reach the database", () => {
    const m = runMoney({ seconds: 20.2, inference_usd: 0.003, base_usd: 0.001, per_second_usd: 0.0001, ran: true });
    expect(m.exec_usd).toBeCloseTo(0.001 + 21 * 0.0001, 9);
    expect(m.fee_usd).toBe(Math.round(m.exec_usd * (1 + HOUSE_FEE) * 1e6) / 1e6);
    expect(m.total_usd).toBeCloseTo(m.fee_usd + 0.003, 6);
    expect(runMoney({ seconds: 20, inference_usd: 0, base_usd: 0.001, per_second_usd: 0.0001, ran: false }).fee_usd).toBe(0);
  });

  test("a paid fallback review is usage on the fee (never free), with the same 5%", () => {
    const m = runMoney({ seconds: 20.2, inference_usd: 0, base_usd: 0.001, per_second_usd: 0.0001, ran: true, fallback_usd: 0.0004 });
    expect(m.fallback_usd).toBe(0.0004);
    expect(m.fee_usd).toBeCloseTo((m.exec_usd + 0.0004) * (1 + HOUSE_FEE), 6);
    expect(m.total_usd).toBeCloseTo(m.fee_usd, 9);
  });
});

function setup(o: { stdout?: string; started?: boolean; llm?: "ok" | "balance" | "fail"; funds?: number; sealer?: boolean } = {}) {
  let t = Date.parse("2026-12-01T00:00:00Z");
  const charges: { subject: string; idem_key: string; kind: string; cost_usd: number; meta: Record<string, unknown> }[] = [];
  let funds = o.funds ?? 10;
  const charge: Charger = async (subject, body) => {
    if (funds < body.cost_usd) return { charged: false, reason: "insufficient_balance", balance_usd: funds };
    funds -= body.cost_usd;
    charges.push({ subject, ...body });
    return { charged: true, balance_usd: funds };
  };
  const jobs: { owner: string; ref: string; env: Record<string, string> }[] = [];
  const svc = createDbadminService({
    store: createDbadminStore(memSql(), () => new Date(t)),
    charge,
    balance: async () => funds,
    llm: async () => {
      if (o.llm === "balance") throw new OutOfBalance("your balance cannot pay for inference; top up and resume");
      if (o.llm === "fail") throw new Error("no model");
      return { text: "Summary: <think>x</think>Mostly healthy — add the index.", model: "qwen3:4b", prompt_tokens: 3000, completion_tokens: 500 };
    },
    price: async () => ({ input_per_m_usd: 0.03, output_per_m_usd: 0.12 }),
    models: ["qwen3:4b"],
    exec: async (owner, ref, job): Promise<ExecOutcome> => {
      jobs.push({ owner, ref, env: job.env });
      t += 20_000;
      return o.started === false
        ? { started: false, exit_code: null, stdout: "", stderr: "", duration_ms: 0, error: "no exec host with network access is online" }
        : { started: true, exit_code: 0, stdout: o.stdout ?? STDOUT, stderr: "", duration_ms: 20_000, error: null };
    },
    execPrice: { base_usd: 0.001, per_second_usd: 0.0001 },
    sealer: o.sealer === false ? null : { seal: (p, aad) => Buffer.from(`${aad}|${p}`).toString("base64"), open: (s, aad) => { const v = Buffer.from(s, "base64").toString(); return v.startsWith(`${aad}|`) ? v.slice(aad.length + 1) : null; } },
    topUpUrl: "https://c0mpute.com/checkout",
    now: () => new Date(t),
  });
  return { svc, charges, jobs, advance: (ms: number) => (t += ms) };
}

describe("service", () => {
  test("create checks the account, the URL and the sealer; the URL is never shown", async () => {
    const { svc } = setup();
    await expect(svc.create({ id: "u2", coinpay_sub: null }, { url: URL_OK })).rejects.toMatchObject({ code: "no_account" });
    await expect(svc.create(buyer, { url: "postgres://u:p@localhost/x" })).rejects.toMatchObject({ code: "bad_request" });
    await expect(setup({ sealer: false }).svc.create(buyer, { url: URL_OK })).rejects.toMatchObject({ code: "unavailable" });
    const d = await svc.create(buyer, { url: URL_OK, goals: "orders page is slow" });
    expect(d.status).toBe("active");
    expect(JSON.stringify(d)).not.toContain("secret");
    expect(d.database).toContain("****");
  });

  test("a check: probe as a house job, findings + report, charged usage + 5% under exec.run", async () => {
    const { svc, charges, jobs } = setup();
    const d = await svc.create(buyer, { url: URL_OK });
    expect(await svc.tick()).toBe(1);
    expect(jobs[0]).toMatchObject({ owner: "u1", env: { DBA_URL: URL_OK } });
    expect(jobs[0]!.ref).toMatch(/^dbadmin:dbr_[A-Za-z0-9_-]+$/);
    const v = await svc.get(buyer, d.id);
    const r = v.runs[0]!;
    expect(r.status).toBe("done");
    expect(r.findings.length).toBeGreaterThan(5);
    expect(r.report).toContain("Mostly healthy, add the index.");
    expect(r.report).not.toContain("<think>");
    expect(charges).toHaveLength(1);
    expect(charges[0]).toMatchObject({ kind: "exec.run", subject: "cp_sub_1", meta: { product: "rent.dbadmin", house_fee: 0.05 } });
    expect(charges[0]!.cost_usd).toBeCloseTo((0.001 + 20 * 0.0001) * 1.05, 6);
    expect(v.next_run_at! > r.started_at).toBe(true);
    // not due again until next week
    expect(await svc.tick()).toBe(0);
  });

  test("cannot connect: nothing charged, paused with the reason", async () => {
    const { svc, charges } = setup({ stdout: '### error\n"could not connect to server: Connection refused"\n' });
    const d = await svc.create(buyer, { url: URL_OK });
    await svc.tick();
    const v = await svc.get(buyer, d.id);
    expect(charges).toHaveLength(0);
    expect(v.status).toBe("paused");
    expect(v.error).toContain("Connection refused");
    expect(v.runs[0]!.status).toBe("skipped");
  });

  test("no exec host: nothing charged, still active, tries next run", async () => {
    const { svc, charges } = setup({ started: false });
    const d = await svc.create(buyer, { url: URL_OK });
    await svc.tick();
    const v = await svc.get(buyer, d.id);
    expect(charges).toHaveLength(0);
    expect(v.status).toBe("active");
    expect(v.error).toContain("did not start");
  });

  test("the model failing still leaves the findings; out of balance pauses", async () => {
    const a = setup({ llm: "fail" });
    const d = await a.svc.create(buyer, { url: URL_OK });
    await a.svc.tick();
    const r = (await a.svc.get(buyer, d.id)).runs[0]!;
    expect(r.findings.length).toBeGreaterThan(0);
    expect(r.report).toContain("not available this run");
    const b = setup({ llm: "balance" });
    const d2 = await b.svc.create(buyer, { url: URL_OK });
    await b.svc.tick();
    expect((await b.svc.get(buyer, d2.id)).status).toBe("paused");
  });

  test("controls: run gap, stop deletes the URL", async () => {
    const { svc, advance } = setup();
    const d = await svc.create(buyer, { url: URL_OK });
    await svc.tick();
    await expect(svc.control(buyer, d.id, { action: "run" })).rejects.toMatchObject({ code: "slow_down" });
    advance(11 * 60_000);
    expect((await svc.control(buyer, d.id, { action: "run" })).status).toBe("active");
    expect(await svc.tick()).toBe(1);
    const s = await svc.control(buyer, d.id, { action: "stop" });
    expect(s.status).toBe("stopped");
    await expect(svc.control({ id: "u9", coinpay_sub: "x" }, d.id, { action: "pause" })).rejects.toMatchObject({ code: "not_found" });
  });

  test("mcp: listed, renting needs confirm_charge", async () => {
    const { svc } = setup();
    expect(DBADMIN_TOOLS.map((t) => t.name)).toEqual(["rent_dbadmin", "list_dbadmins", "dbadmin_status", "dbadmin_control"]);
    const no = await dbadminTool("rent_dbadmin", { url: URL_OK }, buyer, svc);
    expect(no.isError).toBe(true);
    const yes = await dbadminTool("rent_dbadmin", { url: URL_OK, confirm_charge: true }, buyer, svc);
    expect(JSON.parse(yes.text).status).toBe("active");
  });
});
