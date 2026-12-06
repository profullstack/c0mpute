import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { Sql } from "../chat/store";
import { createAppUsageStore, type UsageReport } from "../disk/apps";
import { cacheHitRatio, COOLDOWN_DOWN_MS, createAutoscaler, createUsageHours, decide, utilization, type CacheCounters, type MeteredHour } from "./autoscale";
import { createDbService, createDbStore, DbError, MIN_NODE_VERSION, parseUpdate } from "./service";

function memSql(): Sql {
  const db = new Database(":memory:");
  return {
    all: async (q, p = []) => db.query(q).all(...(p as never[])) as Record<string, unknown>[],
    run: async (q, p = []) => {
      db.query(q).run(...(p as never[]));
    },
  };
}

const HOUR = 3_600_000;
const NOW = Date.parse("2026-12-07T12:10:00Z");
const H = Date.parse("2026-12-07T11:00:00Z"); // the newest finished hour
const APP = "0123456789abcdef0123";
const P1 = "12D3KooWS4GCJ6c46n3yN6vKTAmQ2Faqx1Yufvkhob6bJxgFtvuX";

/** An hour of a database of `size`, using these shares of its CPU and memory. */
const hourAt = (size: { memory_mb: number; millicpus: number }, cpu: number, memory: number, hour = H): MeteredHour => ({
  hour,
  secs: 3600,
  cpu_s: cpu * 3600 * (size.millicpus / 1000),
  ram_gib_h: memory * (size.memory_mb / 1024),
});
const S = { memory_mb: 512, millicpus: 500 };
const MAX = { memory_mb: 2048, millicpus: 2000 };
const judge = (o: Partial<Parameters<typeof decide>[0]> & { cpu?: number; memory?: number }) =>
  decide({ size: S, max: MAX, hour: hourAt(o.size ?? S, o.cpu ?? 0.3, o.memory ?? 0.5), cacheHit: null, lastScaledMs: null, nowMs: NOW, ...o });

describe("decide", () => {
  test("utilization is the share of the size it has", () => {
    expect(utilization(hourAt(S, 0.8, 0.5), S)).toEqual({ cpu: 0.8, memory: 0.5 });
  });

  test("a steady database is left alone", () => {
    expect(judge({ cpu: 0.3, memory: 0.5 })).toBeNull();
    expect(judge({ cpu: 0.7, memory: 0.85 })).toBeNull(); // at the line is not over it
  });

  test("an hour over 70% CPU steps the CPU up, memory stays", () => {
    const d = judge({ cpu: 0.9 })!;
    expect([d.memory_mb, d.millicpus]).toEqual([512, 1000]);
    expect(d.reason).toContain("scaled up: CPU averaged 90% of 0.5 for an hour");
  });

  test("an hour over 85% memory steps the memory up", () => {
    const d = judge({ memory: 0.92 })!;
    expect([d.memory_mb, d.millicpus]).toEqual([1024, 500]);
    expect(d.reason).toContain("memory averaged 92% of 512 MiB");
  });

  test("a buffer cache hit ratio under 95% steps the memory up", () => {
    const d = judge({ cacheHit: 0.9 })!;
    expect(d.memory_mb).toBe(1024);
    expect(d.reason).toContain("buffer cache hit ratio was 90%");
    expect(judge({ cacheHit: 0.96 })).toBeNull();
  });

  test("both at once is one step of each", () => {
    const d = judge({ cpu: 0.95, memory: 0.95 })!;
    expect([d.memory_mb, d.millicpus]).toEqual([1024, 1000]);
  });

  test("never past the database's max, never past the house limits", () => {
    expect(judge({ cpu: 0.95, max: { memory_mb: 2048, millicpus: 500 } })).toBeNull();
    const top = { memory_mb: 2048, millicpus: 2000 };
    expect(judge({ size: top, cpu: 0.99, memory: 0.99, max: { memory_mb: 99999, millicpus: 99999 } })).toBeNull();
    expect(judge({ memory: 0.95, max: { memory_mb: 1024, millicpus: 2000 } })!.memory_mb).toBe(1024);
  });

  test("an idle hour steps the CPU down; memory too only when it has room", () => {
    const big = { memory_mb: 1024, millicpus: 1000 };
    let d = judge({ size: big, cpu: 0.02, memory: 0.6 })!;
    expect([d.memory_mb, d.millicpus]).toEqual([1024, 500]);
    expect(d.reason).toContain("scaled down after an idle hour");
    d = judge({ size: big, cpu: 0.02, memory: 0.2 })!;
    expect([d.memory_mb, d.millicpus]).toEqual([512, 500]);
    // A cache that is missing holds memory where it is.
    d = judge({ size: big, cpu: 0.02, memory: 0.2, cacheHit: 0.97 })!;
    expect([d.memory_mb, d.millicpus]).toEqual([1024, 500]);
  });

  test("the smallest size never goes lower, and a busy hour never goes down", () => {
    expect(judge({ size: { memory_mb: 256, millicpus: 250 }, cpu: 0.001, memory: 0.1 })).toBeNull();
    expect(judge({ size: { memory_mb: 1024, millicpus: 1000 }, cpu: 0.2, memory: 0.1 })).toBeNull();
  });

  test("nothing goes down within the cooldown of the last resize; up still does", () => {
    const big = { memory_mb: 1024, millicpus: 1000 };
    expect(judge({ size: big, cpu: 0.02, lastScaledMs: NOW - COOLDOWN_DOWN_MS + 60_000 })).toBeNull();
    expect(judge({ size: big, cpu: 0.02, lastScaledMs: NOW - COOLDOWN_DOWN_MS - 60_000 })).not.toBeNull();
    expect(judge({ size: big, cpu: 0.9, lastScaledMs: NOW - HOUR })!.millicpus).toBe(2000);
  });

  test("an hour metered for under half of it is not judged", () => {
    expect(decide({ size: S, max: MAX, hour: { ...hourAt(S, 0.99, 0.99), secs: 900 }, cacheHit: null, lastScaledMs: null, nowMs: NOW })).toBeNull();
  });
});

describe("cacheHitRatio", () => {
  const before = { hit: 1_000_000, read: 10_000, at: NOW - HOUR };
  test("the ratio of what happened between two readings", () => {
    expect(cacheHitRatio(before, { hit: 1_090_000, read: 20_000 }, NOW)).toBe(0.9);
  });
  test("null without a first reading, with too few lookups, after a counter reset, or too far apart", () => {
    expect(cacheHitRatio(undefined, { hit: 5, read: 5 }, NOW)).toBeNull();
    expect(cacheHitRatio(before, { hit: 1_000_100, read: 10_100 }, NOW)).toBeNull();
    expect(cacheHitRatio(before, { hit: 10, read: 10 }, NOW)).toBeNull();
    expect(cacheHitRatio({ ...before, at: NOW - 4 * HOUR }, { hit: 2_000_000, read: 500_000 }, NOW)).toBeNull();
  });
});

const sealer = { seal: (p: string) => p, open: (s: string) => s };

async function setup(o: { memory_mb?: number; cpus?: number; owed?: number } = {}) {
  const sql = memSql();
  const clock = { now: NOW };
  const store = createDbStore(sql, () => new Date(clock.now));
  const node = { id: "n_cloud", user_id: "house", version: MIN_NODE_VERSION, last_seen_at: null };
  const owed = { micros: 0 }; // the debt, if any, comes after it was created
  const svc = createDbService({
    store,
    sealer,
    cloudNode: async () => node,
    gateway: "https://gw.example",
    live: async () => null,
    info: async () => null,
    maxPerAccount: 3,
    regions: {},
    billing: { owedMicros: async () => owed.micros, summary: async () => ({}) },
  });
  // Created a day ago, deployed by the cloud node, up.
  clock.now = NOW - 24 * HOUR;
  await svc.create("u1", { name: "shop", memory_mb: o.memory_mb ?? 512, cpus: o.cpus ?? 0.5 });
  const [job] = await svc.jobs(node);
  await svc.report("house", node.id, job.id, { rev: job.rev, ok: true, app_id: APP, token: "tok-rw", ro_token: "tok-ro" });
  clock.now = NOW;
  owed.micros = o.owed ?? 0;

  const usage = createAppUsageStore(sql);
  const file = async (cpu: number, memory: number, hourMs = H, size = { memory_mb: o.memory_mb ?? 512, millicpus: (o.cpus ?? 0.5) * 1000 }) => {
    const h = hourAt(size, cpu, memory, hourMs);
    const r: UsageReport = {
      app_id: APP, owner: "a".repeat(64), holder: P1, hour: hourMs / 1000, secs: h.secs, cpu_s: h.cpu_s, ram_gib_h: h.ram_gib_h, disk_gib_h: 0, rx_bytes: 0, tx_bytes: 0,
      rates: { cpu_hour: 10_000, ram_gib_hour: 2_000, disk_gib_month: 4_000, egress_gib: 10_000 },
    };
    await usage.record([r]);
  };
  const cache: { next: CacheCounters | null } = { next: null };
  const scaler = createAutoscaler({
    store,
    hours: createUsageHours(sql),
    cache: async () => cache.next,
    owedMicros: async () => owed.micros,
    nodeReady: async () => true,
    now: () => clock.now,
  });
  const row = async () => (await store.get("u1", "shop"))!;
  return { svc, store, node, clock, file, cache, scaler, row, owed };
}

describe("autoscale pass", () => {
  test("a busy hour queues one resize; the cloud node gets a create job at the new size; the report makes it ready", async () => {
    const t = await setup();
    await t.file(0.95, 0.5);
    expect(await t.scaler.pass()).toEqual({ judged: 1, up: 1, down: 0, held: 0 });
    let r = await t.row();
    expect([r.status, r.pending, r.memory_mb, r.millicpus, r.prev_millicpus]).toEqual(["scaling", "scale", 512, 1000, 500]);
    expect(r.scale_reason).toContain("CPU averaged 95%");
    // Still usable while it resizes.
    expect((await t.svc.credentials("u1", "shop")).token).toBe("tok-rw");
    expect((await t.svc.get("u1", "shop")).autoscale).toMatchObject({ enabled: true, max_memory_mb: 2048, max_cpus: 2 });

    const [job] = await t.svc.jobs(t.node);
    expect(job).toMatchObject({ kind: "db", action: "db-create", name: r.app_name, db: { memory_mb: 512, cpus: 1 } });
    await t.svc.report("house", t.node.id, job.id, { rev: job.rev, ok: true, app_id: APP, token: "tok-rw", ro_token: "tok-ro" });
    r = await t.row();
    expect([r.status, r.pending, r.millicpus, r.prev_millicpus]).toEqual(["ready", null, 1000, null]);
    expect(r.scaled_at).not.toBeNull();
  });

  test("the same hour is judged once; nothing happens while a resize is in flight", async () => {
    const t = await setup();
    await t.file(0.3, 0.5);
    expect(await t.scaler.pass()).toMatchObject({ judged: 1, up: 0 });
    expect(await t.scaler.pass()).toMatchObject({ judged: 0 });
    await t.file(0.95, 0.5, H + HOUR);
    t.clock.now = NOW + HOUR;
    expect(await t.scaler.pass()).toMatchObject({ judged: 1, up: 1 });
    await t.file(0.95, 0.5, H + 2 * HOUR);
    t.clock.now = NOW + 2 * HOUR;
    expect(await t.scaler.pass()).toMatchObject({ judged: 0, up: 0 }); // scaling: not looked at
  });

  test("hours from before the last resize are not judged at the new size", async () => {
    const t = await setup();
    await t.file(0.95, 0.5);
    await t.scaler.pass();
    const [job] = await t.svc.jobs(t.node);
    t.clock.now = NOW + 20 * 60_000;
    await t.svc.report("house", t.node.id, job.id, { rev: job.rev, ok: true, app_id: APP, token: "tok-rw" });
    // The only hours on file started before the resize finished.
    t.clock.now = NOW + 40 * 60_000;
    expect(await t.scaler.pass()).toMatchObject({ judged: 0 });
  });

  test("a failed resize puts the old size back and the database stays ready", async () => {
    const t = await setup();
    await t.file(0.95, 0.5);
    await t.scaler.pass();
    const [job] = await t.svc.jobs(t.node);
    await t.svc.report("house", t.node.id, job.id, { rev: job.rev, ok: false, error: "no node has room" });
    const r = await t.row();
    expect([r.status, r.pending, r.memory_mb, r.millicpus]).toEqual(["ready", null, 512, 500]);
    expect(r.error).toContain("the resize failed: no node has room");
  });

  test("an account with unpaid usage is not made bigger, but may be made smaller", async () => {
    const t = await setup({ memory_mb: 1024, cpus: 1, owed: 5000 });
    await t.file(0.95, 0.5);
    expect(await t.scaler.pass()).toEqual({ judged: 1, up: 0, down: 0, held: 1 });
    expect((await t.row()).status).toBe("ready");
    await t.file(0.01, 0.2, H + HOUR);
    t.clock.now = NOW + HOUR;
    expect(await t.scaler.pass()).toMatchObject({ down: 1 });
    expect([(await t.row()).memory_mb, (await t.row()).millicpus]).toEqual([512, 500]);
  });

  test("the cache hit ratio between two passes can step memory up", async () => {
    const t = await setup();
    await t.file(0.3, 0.5);
    t.cache.next = { hit: 1_000_000, read: 10_000 };
    expect(await t.scaler.pass()).toMatchObject({ judged: 1, up: 0 }); // first reading: nothing to compare
    await t.file(0.3, 0.5, H + HOUR);
    t.clock.now = NOW + HOUR;
    t.cache.next = { hit: 1_080_000, read: 30_000 }; // 80% of 100,000 lookups
    expect(await t.scaler.pass()).toMatchObject({ up: 1 });
    expect((await t.row()).memory_mb).toBe(1024);
    expect((await t.row()).scale_reason).toContain("buffer cache hit ratio was 80%");
  });

  test("autoscale off: the controller leaves it alone", async () => {
    const t = await setup();
    await t.svc.update("u1", "shop", { autoscale: false });
    await t.file(0.95, 0.95);
    expect(await t.scaler.pass()).toMatchObject({ judged: 0, up: 0 });
  });
});

describe("PATCH a database", () => {
  const row = { memory_mb: 512, millicpus: 500, max_memory_mb: 2048, max_millicpus: 2000 };
  const err = (f: () => unknown) => {
    try {
      f();
      return null;
    } catch (e) {
      return e instanceof DbError ? [e.status, e.code] : String(e);
    }
  };

  test("parseUpdate: settings and sizes within the limits", () => {
    expect(parseUpdate({ autoscale: false }, row)).toEqual({ memory_mb: 512, millicpus: 500, autoscale: false });
    expect(parseUpdate({ max_memory_mb: 1024, max_cpus: 1 }, row)).toMatchObject({ max_memory_mb: 1024, max_millicpus: 1000 });
    expect(parseUpdate({ memory_mb: 1024, cpus: 1 }, row)).toMatchObject({ memory_mb: 1024, millicpus: 1000 });
    expect(err(() => parseUpdate({}, row))).toEqual([400, "bad_request"]);
    expect(err(() => parseUpdate({ autoscale: "yes" }, row))).toEqual([400, "bad_request"]);
    expect(err(() => parseUpdate({ memory_mb: 99999 }, row))).toEqual([400, "bad_request"]);
    expect(err(() => parseUpdate({ max_memory_mb: 256 }, row))).toEqual([400, "bad_request"]); // below its size
    // A manual size above the max raises the max with it.
    expect(parseUpdate({ memory_mb: 2048 }, { ...row, max_memory_mb: 1024 })).toMatchObject({ memory_mb: 2048, max_memory_mb: 2048 });
  });

  test("a manual resize queues the job; bigger is refused while usage is unpaid", async () => {
    const t = await setup();
    const v = await t.svc.update("u1", "shop", { memory_mb: 1024 });
    expect([v.status, v.memory_mb]).toEqual(["scaling", 1024]);
    expect((await t.row()).scale_reason).toBe("resized by its owner");
    // Already resizing: a second one waits.
    expect(await t.svc.update("u1", "shop", { cpus: 1 }).then(() => null, (e) => [e.status, e.code])).toEqual([409, "not_ready"]);

    const u = await setup({ owed: 5000 });
    expect(await u.svc.update("u1", "shop", { memory_mb: 1024 }).then(() => null, (e) => [e.status, e.code])).toEqual([402, "unpaid"]);
    expect((await u.svc.update("u1", "shop", { memory_mb: 256 })).status).toBe("scaling");
  });
});
