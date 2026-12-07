import { describe, expect, test } from "bun:test";
import { HOUSE_GPU_MODEL } from "../router/registry";
import { scaledWaits, NETWORK_MAX_TOKENS } from "./fallback";
import { autoModels, createServed, isChatModel, liveGpuModels, orderByServed, servedFrom, type Served } from "./served";

// The node board and capability ads on 2026-12-07 (c0mpute.com/api/nodes and
// /api/v1/autoscale/signal?node=<id>), cut to what matters here.
const NODES = [
  { id: "sdNT3kCN", class: "gpu:nvidia" },
  { id: "kZUf2hTU", class: "gpu:nvidia" },
  { id: "kvpNasnT", class: "gpu:apple" },
  { id: "emhusn9U", class: "cpu" },
  { id: "AmaKBdpB", class: "cpu" },
  { id: "ffig7P4J", class: "cpu" },
];
const SERVES: Record<string, string[]> = {
  sdNT3kCN: ["ace-step-1.5", HOUSE_GPU_MODEL, "wan2.1-t2v-1.3b"],
  kZUf2hTU: [HOUSE_GPU_MODEL],
  kvpNasnT: ["bge-small-en-v1.5", "devstral:latest", "qwen2.5-coder:7b", "qwen2.5:0.5b", "qwen3:4b"],
  emhusn9U: [HOUSE_GPU_MODEL, "nemotron-3-nano:30b", "nemotron-3-nano:4b", "qwen3.8:27b", "qwen3:4b", "hf.co/profullstack/tax-guy-agent-GGUF:latest"],
  AmaKBdpB: ["nemotron-3-nano:30b", "nemotron-3-nano:4b", "qwen3.8:27b", "qwen3:4b", "z-image-turbo"],
  ffig7P4J: [],
};
const served = servedFrom(NODES, SERVES);
// What rent-a-marketer shipped with, and what auto picked in the report.
const OLD_DEFAULT = ["qwen3.8:27b", "qwen3:4b", "nemotron-3-nano:4b"];

describe("what the network serves right now", () => {
  test("servedFrom counts the nodes behind each model, GPU nodes apart", () => {
    expect(served.gpu[HOUSE_GPU_MODEL]).toBe(2);
    expect(served.any[HOUSE_GPU_MODEL]).toBe(3);
    expect(served.gpu["qwen3:4b"]).toBe(1);
    expect(served.gpu["qwen3.8:27b"]).toBeUndefined();
    expect(served.any["qwen3.8:27b"]).toBe(2);
    expect(served.gpu["nemotron-3-nano:30b"]).toBeUndefined();
  });

  test("only chat models count as chat models", () => {
    for (const id of ["ace-step-1.5", "wan2.1-t2v-1.3b", "z-image-turbo", "bge-small-en-v1.5", "embeddinggemma-2:270m"]) expect(isChatModel(id)).toBe(false);
    for (const id of [HOUSE_GPU_MODEL, "qwen3:4b", "hf.co/profullstack/tax-guy-agent-GGUF:latest"]) expect(isChatModel(id)).toBe(true);
    // Fit for general work: no music, image or embedding model, no tiny model, no single-subject fine-tune.
    expect(liveGpuModels(served)).toEqual([HOUSE_GPU_MODEL, "devstral:latest", "qwen2.5-coder:7b", "qwen3:4b"]);
  });

  test("a list leads with what a GPU serves (in the caller's order), keeps small CPU models, and puts big CPU-only models last", () => {
    expect(orderByServed(["qwen3.8:27b", "nemotron-3-nano:30b", "nemotron-3-nano:4b", HOUSE_GPU_MODEL, "qwen3:4b"], served)).toEqual([HOUSE_GPU_MODEL, "qwen3:4b", "nemotron-3-nano:4b", "qwen3.8:27b", "nemotron-3-nano:30b"]);
  });

  test("the marketer's old default list no longer leads with a model only CPU nodes hold", () => {
    expect(orderByServed(OLD_DEFAULT, served)).toEqual(["qwen3:4b", "nemotron-3-nano:4b", "qwen3.8:27b"]);
  });

  test("a model no online node serves is dropped", () => {
    expect(orderByServed([HOUSE_GPU_MODEL, "qwen2.5:7b", "gemma3:4b"], served)).toEqual([HOUSE_GPU_MODEL]);
  });

  test("when none of the caller's models is on a GPU, the live GPU models go first (the live list beats the hardcoded one)", () => {
    expect(orderByServed(["qwen3.8:27b", "nemotron-3-nano:4b"], served)).toEqual([HOUSE_GPU_MODEL, "devstral:latest", "nemotron-3-nano:4b", "qwen3.8:27b"]);
    // Callers that must not leave their own list (signed expert manifests) say so.
    expect(orderByServed(["qwen3.8:27b", "nemotron-3-nano:4b"], served, { extra: 0 })).toEqual(["nemotron-3-nano:4b", "qwen3.8:27b"]);
  });

  test("with no live list, or none of the caller's models served, the list is used as written", () => {
    expect(orderByServed(OLD_DEFAULT, null)).toEqual(OLD_DEFAULT);
    expect(orderByServed(OLD_DEFAULT, { gpu: {}, any: {} })).toEqual(OLD_DEFAULT);
    expect(orderByServed(["made-up:1b"], served, { extra: 0 })).toEqual(["made-up:1b"]);
  });

  test("an operator's own list (from the environment) is used as written", async () => {
    const live = async (): Promise<Served | null> => served;
    expect(await autoModels(" qwen3.8:27b , made-up:1b ", OLD_DEFAULT, live)).toEqual(["qwen3.8:27b", "made-up:1b"]);
    expect(await autoModels("", [HOUSE_GPU_MODEL, ...OLD_DEFAULT], live)).toEqual([HOUSE_GPU_MODEL, "qwen3:4b", "nemotron-3-nano:4b", "qwen3.8:27b"]);
    expect(await autoModels("", OLD_DEFAULT, async () => Promise.reject(new Error("down")))).toEqual(OLD_DEFAULT);
  });
});

describe("the live list's cache", () => {
  const deps = (o: { fail?: () => boolean; slow?: number } = {}) => {
    let t = 1_000_000;
    let boards = 0;
    const get = createServed({
      nodes: async () => {
        boards++;
        if (o.fail?.()) throw new Error("aggregator down");
        if (o.slow) await new Promise((r) => setTimeout(r, o.slow));
        return NODES;
      },
      signal: async (node) => ({ node: { id: node, peer_id: null, online: node !== "AmaKBdpB", last_seen_s: 1, in_flight: 0, last_accept_ms: null, last_receipt_ms: null, serves: SERVES[node] ?? [] } }),
      now: () => t,
      waitMs: 50,
    });
    return { get, boards: () => boards, advance: (ms: number) => (t += ms) };
  };

  test("reads the board once a minute, and skips nodes that are not online", async () => {
    const d = deps();
    const a = await d.get();
    expect(a!.gpu[HOUSE_GPU_MODEL]).toBe(2);
    expect(a!.any["qwen3.8:27b"]).toBe(1); // AmaKBdpB is offline
    await d.get();
    expect(d.boards()).toBe(1);
    d.advance(61_000);
    // The last list answers at once; the new one loads behind it.
    expect((await d.get())!.gpu[HOUSE_GPU_MODEL]).toBe(2);
    expect(d.boards()).toBe(2);
  });

  test("keeps the last list through an outage, but not for longer than ten minutes", async () => {
    let down = false;
    const d = deps({ fail: () => down });
    expect(await d.get()).not.toBeNull();
    down = true;
    d.advance(5 * 60_000);
    expect(await d.get()).not.toBeNull();
    d.advance(6 * 60_000);
    expect(await d.get()).toBeNull();
    // Back up: the next call has a list again.
    down = false;
    expect(await d.get()).not.toBeNull();
  });

  test("never holds a model call for a slow aggregator", async () => {
    const d = deps({ slow: 400 });
    const t0 = Date.now();
    expect(await d.get()).toBeNull();
    expect(Date.now() - t0).toBeLessThan(300);
  });
});

describe("how long the network gets for one whole answer", () => {
  const chars = (tokens: number) => tokens * 3;
  test("a short pick fails over quickly; a full file on a long prompt gets the time it needs", () => {
    expect(scaledWaits(chars(3000), 400).firstTokenMs).toBe(52_000);
    expect(scaledWaits(chars(800), 1500).firstTokenMs).toBe(91_600);
    // The call in the report: a 10k-token prompt rewriting index.html. 150 s was not enough for it.
    const file = scaledWaits(chars(10_000), 6000);
    expect(file.firstTokenMs).toBe(213_840);
    expect(file.budgetMs).toBe(file.firstTokenMs + 30_000);
  });
  test("bounded: never under 45 s, never past 240 s (a worker gives up at 300 s), and never sized past what one answer holds", () => {
    expect(scaledWaits(10, 16).firstTokenMs).toBe(45_000);
    expect(scaledWaits(chars(60_000), 6000).firstTokenMs).toBe(240_000);
    expect(scaledWaits(0, 100_000).firstTokenMs).toBe(scaledWaits(0, NETWORK_MAX_TOKENS).firstTokenMs);
  });
});
