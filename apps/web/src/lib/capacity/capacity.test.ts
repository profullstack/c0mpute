import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { hourly } from "@/app/capacity/capacity-live";
import type { Sql } from "../chat/store";
import type { NodeRow } from "../nodes-core";
import { createCapacityStore, FINE_S } from "./store";

const mem = (): Sql => {
  const db = new Database(":memory:");
  return { run: async (q: string, a: unknown[] = []) => void db.query(q).run(...(a as never[])), all: async (q: string, a: unknown[] = []) => db.query(q).all(...(a as never[])) } as unknown as Sql;
};
const G = 1024 ** 3;
const node = (id: string, o: Partial<NodeRow> = {}) => ({ id, class: "cpu", cores: 10, ram_bytes: 32 * G, last_seen_s: 3, contact: "me@example.com", ...o }) as unknown as NodeRow;
const T0 = Date.parse("2026-12-25T10:02:00Z");

describe("capacity log", () => {
  test("logs reporting nodes once per five minutes, and only public numbers", async () => {
    const s = createCapacityStore(mem());
    const nodes = [node("aaaa1111", { live: { load: 0.2, ram_free_bytes: 8 * G, jobs: 1 }, verified: { jobs: 5, failed: 1, vs_promise: 2 } }), node("bbbb2222", { ram_bytes: 16 * G, live: { load: 3, ram_free_bytes: G } }), node("old00000")];
    expect(await s.record(nodes, T0)).toBe(2);
    await s.record(nodes, T0 + 60_000); // the same five minutes, or another server
    await s.record(nodes, T0 + 300_000);
    const net = await s.network(0);
    expect(net.length).toBe(2);
    // An overloaded node has no cores free; it does not take from the others.
    expect(net[0]).toMatchObject({ nodes: 2, cores_free: 8, ram_free: 9 * G, jobs: 1 });
    const mine = await s.rows(0, "aaaa1111", 10);
    expect(mine.length).toBe(2);
    expect(mine[0]).toMatchObject({ node: "aaaa1111", jobs_done: 5, jobs_failed: 1, vs_promise: 2, up_bps: null });
    expect(JSON.stringify(mine)).not.toContain("example.com");
  });

  test("adds the storage columns to a log that began without them, and counts a computer once", async () => {
    const sql = mem();
    await sql.run(`CREATE TABLE capacity_log (at INTEGER NOT NULL, node TEXT NOT NULL, class TEXT, cores INTEGER, ram_bytes INTEGER, load REAL, ram_free INTEGER, disk_free INTEGER, down_bps INTEGER, jobs INTEGER, vram_total INTEGER, vram_free INTEGER, gpu_busy INTEGER, jobs_done INTEGER, jobs_failed INTEGER, vs_promise REAL, up_bps INTEGER, PRIMARY KEY (node, at))`);
    // Two nodes of one computer, logged before this: matched by its memory size.
    for (const n of ["x1", "x2"]) await sql.run(`INSERT INTO capacity_log (at, node, cores, ram_bytes, load, ram_free, jobs) VALUES (600, ?, 10, 777, 0.5, ?, 1)`, [n, 5 * G]);
    const s = createCapacityStore(sql);
    const storage = { free_bytes: 100 * G, total_bytes: 200 * G, per_gib_month: 0.004 };
    await s.record([node("aaaa1111", { live: { load: 0, ram_free_bytes: 8 * G, jobs: 1 }, storage }), node("bbbb2222", { live: { load: 0, ram_free_bytes: 8 * G, jobs: 2 }, storage })], T0);
    const net = await s.network(0);
    expect(net[0]).toMatchObject({ at: 600, nodes: 2, cores_free: 5, ram_free: 5 * G, storage_free: 0, jobs: 2 });
    expect(net[1]).toMatchObject({ nodes: 2, cores_free: 10, ram_free: 8 * G, storage_free: 100 * G, jobs: 3 });
    expect((await s.rows(T0 / 1000 - 600, "bbbb2222", 5))[0]).toMatchObject({ host: "aaaa1111", storage_free: 100 * G, storage_total: 200 * G, storage_usd_gib_month: 0.004 });
    await createCapacityStore(sql).network(0); // a restart finds the columns there
  });

  test("a week on, one row an hour stays for good", async () => {
    const s = createCapacityStore(mem());
    const n = [node("aaaa1111", { live: { load: 0 } })];
    for (let m = 0; m < 120; m += 5) await s.record(n, Date.parse("2026-12-25T10:00:00Z") + m * 60_000);
    await s.thin(Date.parse("2026-12-25T13:00:00Z"));
    expect((await s.rows(0, null, 100)).length).toBe(24);
    await s.thin(Date.parse("2026-12-25T13:00:00Z") + FINE_S * 1000);
    expect((await s.rows(0, null, 100)).map((r) => new Date(Number(r.at) * 1000).toISOString().slice(11, 16))).toEqual(["11:00", "10:00"]);
  });

  test("the chart takes each hour's last reading", () => {
    const at = (iso: string) => Date.parse(iso) / 1000;
    const p = (iso: string, cores_free: number) => ({ at: at(iso), nodes: 1, cores_free, ram_free: 0, vram_free: 0, disk_free: 0, storage_free: 0, jobs: 0 });
    expect(hourly([p("2026-12-25T10:00:00Z", 5), p("2026-12-25T10:55:00Z", 7), p("2026-12-25T11:00:00Z", 9)], (x) => x.cores_free)).toEqual([
      { label: "2026-12-25, 10:00 UTC", tick: "10:00", value: 7 },
      { label: "2026-12-25, 11:00 UTC", tick: "11:00", value: 9 },
    ]);
  });
});
