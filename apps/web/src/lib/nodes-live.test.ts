import { describe, expect, test } from "bun:test";
import { hostsOf, liveLines, liveTotals, storageLines, verifiedLines, withVerified, type LiveCapacity, type NodesPayload } from "./nodes-core";

const G = 1024 ** 3;
const gpu: LiveCapacity = { load: 0.25, ram_free_bytes: 32 * G, disk_free_bytes: 2048 * G, jobs: 2, down_bytes_per_s: 12_500_000, gpu: { vram_total_bytes: 24 * G, vram_free_bytes: 20 * G, busy_pct: 40 } };

describe("live capacity", () => {
  test("says what a node has free, and only what it reported", () => {
    expect(liveLines(gpu)).toEqual(["CPU 25% busy", "GPU 40% busy, 20 GB of 24 GB free", "32 GB RAM free", "2.0 TB disk free", "100 Mbit/s down"]);
    expect(liveLines({ load: 3.1, down_bytes_per_s: 110_000 })).toEqual(["CPU 310% busy", "0.9 Mbit/s down"]);
    expect(liveLines(undefined)).toEqual([]);
  });

  test("adds up only the nodes that report; an overloaded one has no cores free", () => {
    const nodes = [{ id: "a", ram_bytes: 64 * G, cores: 16, live: gpu }, { id: "b", ram_bytes: 32 * G, cores: 32, live: { load: 2.6, ram_free_bytes: 8 * G } }, { id: "c", ram_bytes: 16 * G, cores: 64 }];
    expect(liveTotals(nodes)).toMatchObject({ nodes: 2, computers: 3, cores_free: 12, ram_free: "40 GB", vram_free: "20 GB", jobs: 2, storage_offered: "0 GB", storage_from_usd_tb_month: null });
  });

  test("a computer running several nodes is counted once, storage included", () => {
    const live = (jobs: number, o = {}) => ({ load: 0.5, ram_free_bytes: 20 * G, disk_free_bytes: 293 * G, jobs, ...o });
    const offer = { free_bytes: 2048 * G, total_bytes: 4096 * G, per_gib_month: 0.004 };
    const nodes = [
      { id: "a1", ram_bytes: 97_881_325_568, cores: 32, live: live(1), storage: offer },
      { id: "a2", ram_bytes: 97_881_325_568, cores: 32, live: live(2), storage: offer },
      { id: "a3", ram_bytes: 97_881_325_568, cores: 2, live: live(0, { load: 21 }) }, // in a small container
      { id: "a4", ram_bytes: null, cores: null, live: live(1, { ram_free_bytes: 20.4 * G, disk_free_bytes: 293.1 * G }) }, // does not say its size
      { id: "b1", ram_bytes: 16 * G, cores: 8, live: live(0, { ram_free_bytes: 4 * G, disk_free_bytes: 100 * G }), storage: { ...offer, per_gib_month: 0.002 } },
    ];
    expect([...hostsOf(nodes)].map(([h, on]) => [h, on.length])).toEqual([["a1", 4], ["b1", 1]]);
    expect(liveTotals(nodes)).toEqual({ nodes: 5, computers: 2, cores_free: 20, ram_free: "24 GB", vram_free: "0 GB", disk_free: "393 GB", storage_offered: "4.0 TB", storage_from_usd_tb_month: 2.05, jobs: 4 });
    expect(storageLines(offer)).toEqual(["2.0 TB of 4.0 TB for rent", "$4.10/TB a month"]);
  });

  test("real jobs are matched to the board by short id and said plainly", () => {
    const p = { nodes: [{ id: "emhusn9U" }, { id: "other123" }] } as unknown as NodesPayload;
    const got = withVerified(p, { "12D3KooWxxxxemhusn9U": { jobs: 40, failed: 2, vs_promise: 3.96, up_bytes_per_s: 110_000, x: "<b>" }, y: null });
    expect(got.nodes[0].verified).toEqual({ jobs: 40, failed: 2, vs_promise: 3.96, up_bytes_per_s: 110_000 });
    expect(got.nodes[1].verified).toBeUndefined();
    expect(verifiedLines(got.nodes[0].verified)).toEqual(["40 of 42 jobs done", "4.0x slower than it said", "0.9+ Mbit/s up"]);
    expect(verifiedLines({ jobs: 9, failed: 0, vs_promise: 1.1 })).toEqual(["9 of 9 jobs done", "as fast as it said"]);
    expect(verifiedLines({ jobs: 1, failed: 0 })).toEqual(["1 of 1 jobs done"]);
    expect(withVerified(p, null)).toBe(p);
  });
});
