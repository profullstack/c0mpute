import { describe, expect, test } from "bun:test";
import type { NodeRow } from "./nodes-core";
import { cardLabel, gpuFirst, gpuRows, type HouseGpu } from "./house-gpus";

const node = (id: string, cls: string, jobs = 0, name: string | null = null): NodeRow => ({
  id,
  class: cls,
  cores: 4,
  ram_bytes: null,
  bench_score: null,
  bench_at: null,
  benchmarks: null,
  version: "0.3.166",
  ref: null,
  name,
  last_seen_s: 5,
  jobs_24h: jobs ? { jobs, busy_s: 60, paid_usd: 1, by_type: {} } : null,
});

const HOUSE: HouseGpu[] = [
  { id: "aaaa", name: "a.example", card: "Card A", vram_gb: 12 },
  { id: "bbbb", name: "b.example", card: "Card B", vram_gb: 8 },
];

describe("house gpus", () => {
  test("gpu nodes move to the top of the board and each group keeps its order", () => {
    const got = gpuFirst([node("c1", "cpu"), node("g1", "gpu:nvidia"), node("c2", "cpu"), node("g2", "gpu:amd")]);
    expect(got.map((n) => n.id)).toEqual(["g1", "g2", "c1", "c2"]);
  });

  test("an online card of ours carries its model; someone else's gpu does not", () => {
    const rows = gpuRows([node("zzzz", "gpu:nvidia", 0, "guest"), node("aaaa", "gpu:nvidia", 9, "a.example")], HOUSE);
    expect(rows[0]).toMatchObject({ id: "aaaa", card: "Card A · 12 GB" });
    expect(rows[0].node).not.toBeNull();
    expect(rows[1]).toMatchObject({ id: "zzzz", name: "guest", card: null });
  });

  test("a stopped card of ours is still listed, after the online ones, with no advert row", () => {
    const rows = gpuRows([node("aaaa", "gpu:nvidia"), node("c1", "cpu")], HOUSE);
    expect(rows.map((r) => r.id)).toEqual(["aaaa", "bbbb"]);
    expect(rows[1]).toEqual({ id: "bbbb", name: "b.example", card: "Card B · 8 GB", node: null });
  });

  test("cpu nodes never appear as gpus", () => {
    expect(gpuRows([node("c1", "cpu")], []).length).toBe(0);
    expect(cardLabel("c1", HOUSE)).toBeNull();
  });
});
