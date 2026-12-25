import { describe, expect, test } from "bun:test";
import { liveLines, liveTotals, type LiveCapacity } from "./nodes-core";

const G = 1024 ** 3;
const gpu: LiveCapacity = { load: 0.25, ram_free_bytes: 32 * G, disk_free_bytes: 2048 * G, jobs: 2, down_bytes_per_s: 12_500_000, gpu: { vram_total_bytes: 24 * G, vram_free_bytes: 20 * G, busy_pct: 40 } };

describe("live capacity", () => {
  test("says what a node has free, and only what it reported", () => {
    expect(liveLines(gpu)).toEqual(["CPU 25% busy", "GPU 40% busy, 20 GB of 24 GB free", "32 GB RAM free", "2.0 TB disk free", "100 Mbit/s down"]);
    expect(liveLines({ load: 3.1, down_bytes_per_s: 110_000 })).toEqual(["CPU 310% busy", "0.9 Mbit/s down"]);
    expect(liveLines(undefined)).toEqual([]);
  });

  test("adds up only the nodes that report; an overloaded one has no cores free", () => {
    const nodes = [{ cores: 16, live: gpu }, { cores: 32, live: { load: 2.6, ram_free_bytes: 8 * G } }, { cores: 64 }];
    expect(liveTotals(nodes)).toEqual({ nodes: 2, cores_free: 12, ram_free: "40 GB", vram_free: "20 GB", jobs: 2 });
  });
});
