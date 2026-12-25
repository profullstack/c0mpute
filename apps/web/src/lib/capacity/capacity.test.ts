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
    const nodes = [node("aaaa1111", { live: { load: 0.2, ram_free_bytes: 8 * G, jobs: 1 }, verified: { jobs: 5, failed: 1, vs_promise: 2 } }), node("bbbb2222", { live: { load: 3, ram_free_bytes: G } }), node("old00000")];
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
    const p = (iso: string, cores_free: number) => ({ at: at(iso), nodes: 1, cores_free, ram_free: 0, vram_free: 0, disk_free: 0, jobs: 0 });
    expect(hourly([p("2026-12-25T10:00:00Z", 5), p("2026-12-25T10:55:00Z", 7), p("2026-12-25T11:00:00Z", 9)], (x) => x.cores_free)).toEqual([
      { label: "2026-12-25, 10:00 UTC", tick: "10:00", value: 7 },
      { label: "2026-12-25, 11:00 UTC", tick: "11:00", value: 9 },
    ]);
  });
});
