import { describe, expect, test } from "bun:test";
import { progressText } from "@/app/models/load-button";
import { CATALOG, costUsd, DEFAULT_RATES, estimateTokens, floatsToBase64, isHosted, MODELS, parseEmbeddings, parseExtract, parseRerank, ratesFrom, runModel, toExtract, toOpenAIEmbeddings, toRerank, type Deps } from "./api";
import { parseModelPath } from "./path";
import { statusOf, waitWarm, type ModelStatus } from "./status";

const EMB = "sentence-transformers/all-MiniLM-L6-v2";
const RR = "Alibaba-NLP/gte-reranker-modernbert-base";

const deps = (over: Partial<Deps> = {}): Deps & { charges: unknown[]; submits: unknown[] } => {
  const charges: unknown[] = [];
  const submits: unknown[] = [];
  return {
    charges,
    submits,
    submit: async (workload, spec) => {
      submits.push({ workload, spec });
      return { status: 200, body: { job_id: "j1", worker: "12D3KooWPeer", result: { v: 1, ok: true, kind: "dense", dims: 3, vectors: [[0.1, 0.2, 0.3]], usage: { input_tokens: 1000 } } } };
    },
    balance: async () => 5,
    charge: async (_s, body) => {
      charges.push(body);
      return { charged: true, balance_usd: 4.99 };
    },
    rates: DEFAULT_RATES,
    topUpUrl: "https://c0mpute.com/checkout",
    ...over,
  };
};

describe("catalog", () => {
  test("commercial licenses only; hosted families", () => {
    expect(CATALOG.models.length).toBeGreaterThanOrEqual(100);
    for (const m of CATALOG.models) for (const l of m.license.split("+")) expect(["apache-2.0", "mit"]).toContain(l);
    expect(new Set(MODELS.map((m) => m.family))).toEqual(new Set(["dense", "rerank", "sparse", "colbert", "gliner", "zero-shot", "cutout", "upscale", "detect", "mesh", "diarize", "forecast"]));
    expect(MODELS.every((m) => !m.refused && (m.bytes ?? 0) > 0)).toBe(true);
    // Repositories that need custom code are refused, with the reason.
    const stella = CATALOG.models.find((m) => m.id === "NovaSearch/stella_en_400M_v5")!;
    expect(isHosted(stella)).toBe(false);
    expect(stella.refused).toContain("trust_remote_code");
  });
});

describe("parsing", () => {
  test("embeddings", () => {
    const p = parseEmbeddings({ model: EMB, input: "hello" });
    expect(p.ok && p.value.spec).toEqual({ v: 1, model: EMB, texts: ["hello"] });
    expect(parseEmbeddings({ model: EMB, input: [1, 2] }).ok).toBe(false);
    expect(parseEmbeddings({ model: "text-embedding-3-small", input: "x" })).toMatchObject({ ok: false, status: 404 });
    // Non-commercial: not in the catalog.
    expect(parseEmbeddings({ model: "Salesforce/SFR-Embedding-2_R", input: "x" }).ok).toBe(false);
    // Refused (custom code) and later-phase families say why.
    expect(parseEmbeddings({ model: "NovaSearch/stella_en_400M_v5", input: "x" })).toMatchObject({ ok: false, status: 422 });
    const clip = parseEmbeddings({ model: "openai/clip-vit-base-patch32", input: "x" });
    expect(clip.ok === false && clip.error).toContain("coming soon");
    // A reranker cannot embed.
    expect(parseEmbeddings({ model: RR, input: "x" }).ok).toBe(false);
    expect(parseEmbeddings({ model: EMB, input: "x", encoding_format: "hex" }).ok).toBe(false);
    const q = parseEmbeddings({ model: EMB, input: "x", input_type: "query" });
    expect(q.ok && q.value.spec.input_type).toBe("query");
    // Sparse models are served through /v1/embeddings too, float only.
    expect(parseEmbeddings({ model: "rasyosef/splade-mini", input: "x" }).ok).toBe(true);
    expect(parseEmbeddings({ model: "rasyosef/splade-mini", input: "x", encoding_format: "base64" }).ok).toBe(false);
  });

  test("rerank", () => {
    const p = parseRerank({ model: RR, query: "q", documents: ["a", { text: "b" }], top_n: 1 });
    expect(p.ok && p.value.spec).toEqual({ v: 1, model: RR, query: "q", documents: ["a", "b"] });
    expect(p.ok && p.value.topN).toBe(1);
    expect(parseRerank({ model: RR, query: "", documents: ["a"] }).ok).toBe(false);
    expect(parseRerank({ model: RR, query: "q", documents: [] }).ok).toBe(false);
    // A dense model that scores (by cosine) is accepted; a sparse one is not.
    expect(parseRerank({ model: "BAAI/bge-m3", query: "q", documents: ["a"] }).ok).toBe(true);
    expect(parseRerank({ model: "rasyosef/splade-mini", query: "q", documents: ["a"] }).ok).toBe(false);
  });

  test("model paths keep their slash", () => {
    expect(parseModelPath(["BAAI", "bge-m3"])).toEqual({ id: "BAAI/bge-m3", action: null });
    expect(parseModelPath(["BAAI", "bge-m3", "load"])).toEqual({ id: "BAAI/bge-m3", action: "load" });
    expect(parseModelPath(["BAAI", "bge-m3", "load", "events"])).toEqual({ id: "BAAI/bge-m3", action: "events" });
  });
});

describe("pricing", () => {
  test("rates and env overrides", () => {
    expect(costUsd("encode", 1_000_000, DEFAULT_RATES)).toBe(0.02);
    expect(costUsd("score", 1_000_000, DEFAULT_RATES)).toBe(0.03);
    expect(costUsd("encode", 3, DEFAULT_RATES)).toBe(0.000001);
    const r = ratesFrom((k) => (k === "C0MPUTE_MODELS_ENCODE_PER_M" ? "0.05" : k === "C0MPUTE_MODELS_SCORE_PER_M" ? "junk" : ""));
    expect(r).toEqual({ ...DEFAULT_RATES, encodePerM: 0.05 });
  });

  test("estimates", () => {
    const p = parseRerank({ model: RR, query: "abcd", documents: ["abcdefgh", "abcd"] });
    if (!p.ok) throw new Error("parse");
    // (2 + 1) + (1 + 1): the query is read with every document.
    expect(estimateTokens(p.value)).toBe(5);
  });
});

describe("shaping", () => {
  test("OpenAI embeddings, float, base64 and sparse", () => {
    const p = parseEmbeddings({ model: EMB, input: ["a"] });
    if (!p.ok) throw new Error("parse");
    expect(toOpenAIEmbeddings(p.value, { kind: "dense", vectors: [[1, 2]] }, 7)).toEqual({ object: "list", data: [{ object: "embedding", index: 0, embedding: [1, 2] }], model: EMB, usage: { prompt_tokens: 7, total_tokens: 7 } });
    const b = toOpenAIEmbeddings({ ...p.value, encoding: "base64" }, { kind: "dense", vectors: [[1, 2]] }, 7).data[0].embedding as string;
    expect(new Float32Array(Buffer.from(b, "base64").buffer.slice(0))).toEqual(new Float32Array([1, 2]));
    expect(floatsToBase64([1])).toBe("AACAPw==");
    const s = parseEmbeddings({ model: "rasyosef/splade-mini", input: ["a"] });
    if (!s.ok) throw new Error("parse");
    const sp = toOpenAIEmbeddings(s.value, { kind: "sparse", dims: 30522, vectors: [{ indices: [7, 9], values: [0.5, 1.25] }] }, 3);
    expect(sp.data[0]).toEqual({ object: "sparse_embedding", index: 0, embedding: { indices: [7, 9], values: [0.5, 1.25] } });
    expect(sp.dimensions).toBe(30522);
  });

  test("rerank results sorted, top_n, documents", () => {
    const p = parseRerank({ model: RR, query: "q", documents: ["a", "b", "c"], top_n: 2, return_documents: true });
    if (!p.ok) throw new Error("parse");
    const out = toRerank(p.value, { scores: [0.5, 0.1, 0.9] }, 9);
    expect(out.results).toEqual([
      { index: 2, relevance_score: 0.9, document: { text: "c" } },
      { index: 0, relevance_score: 0.5, document: { text: "a" } },
    ]);
  });
});

describe("extract", () => {
  const GL = "urchade/gliner_small-v2.1";
  test("parses, refuses bad input, shapes and bills", async () => {
    const p = parseExtract({ model: GL, input: "Marie Curie", labels: ["person"], threshold: 0.3 });
    if (!p.ok) throw new Error(p.error);
    expect(p.value.spec).toEqual({ v: 1, model: GL, texts: ["Marie Curie"], labels: ["person"], threshold: 0.3 });
    for (const b of [{ input: "x" }, { input: "", labels: ["a"] }, { input: "x", labels: [] }, { input: "x", labels: ["a"], threshold: 2 }, { input: "x", labels: ["a"], multi_label: "yes" }]) {
      expect(parseExtract({ model: GL, ...b }).ok).toBe(false);
    }
    expect(parseExtract({ model: EMB, input: "x", labels: ["a"] }).ok).toBe(false);
    // The right endpoint is named when the wrong one is used.
    expect(parseEmbeddings({ model: GL, input: "x" })).toMatchObject({ error: expect.stringContaining("/v1/extract") });
    expect(parseEmbeddings({ model: "colbert-ir/colbertv2.0", input: "x" })).toMatchObject({ error: expect.stringContaining("/v1/rerank") });
    const entities = [{ text: "Marie Curie", label: "person", start: 0, end: 11, score: 0.98 }];
    const d = deps({ submit: async (workload) => ({ status: 200, body: { job_id: "j2", worker: "w", result: { v: 1, ok: workload === "models.extract", results: [{ entities }], usage: { input_tokens: 100 } } } }) });
    const out = await runModel(d, "sub", p.value);
    expect(out).toMatchObject({ status: 200, cost_usd: 0.000005 });
    expect(toExtract(p.value, { results: [{ entities }] }, 100).data).toEqual([{ index: 0, entities }]);
  });
});

describe("runModel", () => {
  const call = () => {
    const p = parseEmbeddings({ model: EMB, input: "hello" });
    if (!p.ok) throw new Error("parse");
    return p.value;
  };

  test("runs, bills the serving node by the node's token count and answers", async () => {
    const d = deps();
    const out = await runModel(d, "sub_1", call());
    expect(out.status).toBe(200);
    expect(d.submits[0]).toEqual({ workload: "models.encode", spec: { v: 1, model: EMB, texts: ["hello"] } });
    // The node counted 1000 input tokens: 1000 x $0.02 / 1M.
    expect(d.charges[0]).toMatchObject({ idem_key: "models:j1", kind: "models.call", cost_usd: 0.00002, provider: "c0mpute:12D3KooWPeer" });
    expect(out).toMatchObject({ cost_usd: 0.00002, worker: "12D3KooWPeer", job_id: "j1", tokens: 1000 });
  });

  test("refuses without an account or balance, before any job", async () => {
    expect((await runModel(deps({ balance: async () => null }), "sub", call())).status).toBe(402);
    expect((await runModel(deps(), null, call())).status).toBe(402);
    const poor = deps({ balance: async () => 0 });
    expect((await runModel(poor, "sub", call())).status).toBe(402);
    expect(poor.submits.length).toBe(0);
  });

  test("a model error is the caller's 4xx and is not billed", async () => {
    const d = deps({ submit: async () => ({ status: 200, body: { job_id: "j", worker: "w", result: { v: 1, ok: false, status: 400, error: "texts must be a non-empty list of strings" } } }) });
    const out = await runModel(d, "sub", call());
    expect(out).toMatchObject({ status: 400, error: { message: "texts must be a non-empty list of strings" } });
    expect(d.charges.length).toBe(0);
  });

  test("no capacity and refused charges", async () => {
    expect((await runModel(deps({ submit: async () => ({ status: 503, body: { error: "network_busy" } }) }), "sub", call())).status).toBe(503);
    expect((await runModel(deps({ charge: async () => ({ charged: false, reason: "insufficient_balance", balance_usd: 0 }) }), "sub", call())).status).toBe(402);
    expect((await runModel(deps({ charge: async () => ({ error: "db down" }) }), "sub", call())).status).toBe(502);
  });
});

describe("install progress", () => {
  test("bridge view to public status, with source and errors", () => {
    const s = statusOf({ id: EMB, status: "loading", loading: [{ node: "vienna", phase: "downloading", source: "c0mpute storage", bytes_done: 40, bytes_total: 100, percent: 40, eta_s: 3 }] });
    expect(s).toMatchObject({ status: "loading", node: "vienna", phase: "downloading", source: "c0mpute storage", percent: 40 });
    expect(statusOf({ id: EMB, status: "warm", warm_on: ["vienna"] })).toMatchObject({ node: "vienna", percent: 100, warm_nodes: 1 });
    expect(statusOf({ id: EMB, status: "error", error: "no node with 3.4 GB free RAM" })).toMatchObject({ status: "error", error: "no node with 3.4 GB free RAM" });
  });

  test("the line under a row, from click to ready", () => {
    expect(progressText(EMB, { status: "loading" })).toBe(`Installing ${EMB} on a c0mpute node…`);
    expect(progressText(EMB, { status: "cold" })).toBe(`Picking a node with room for ${EMB}…`);
    expect(progressText(EMB, { status: "loading", node: "vienna", phase: "starting" })).toBe("Starting the install on vienna…");
    expect(progressText(EMB, { status: "loading", node: "vienna", phase: "downloading", percent: 41.6, bytes_done: 37_748_736, bytes_total: 90_177_536, eta_s: 4, source: "c0mpute storage" })).toBe(
      `Installing ${EMB} on vienna… · 42% · 36 MB / 86 MB · ~4 s left · from c0mpute storage`,
    );
    expect(progressText(EMB, { status: "loading", node: "vienna", phase: "loading" })).toBe("Loading into memory on vienna…");
    expect(progressText(EMB, { status: "warm", node: "vienna" })).toBe("Ready on vienna");
    expect(progressText(EMB, { status: "error", error: "no node with 3.4 GB free RAM and 4.2 GB free disk is online right now" })).toBe("Failed: no node with 3.4 GB free RAM and 4.2 GB free disk is online right now");
  });

  test("waiting stops at warm or error", async () => {
    let n = 0;
    const seq: ModelStatus["status"][] = ["loading", "loading", "error"];
    const view = async () => ({ ...statusOf({ id: EMB, status: seq[Math.min(n++, 2)], error: "boom" }) });
    const out = await waitWarm(view, 60_000, { sleep: async () => {} });
    expect(out?.status).toBe("error");
    expect(n).toBe(3);
  });
});
