import { describe, expect, test } from "bun:test";
import { costUsd, DEFAULT_RATES, estimateUsage, floatsToBase64, MODELS, parseEmbeddings, parseNative, parseRerank, ratesFrom, runSie, toOpenAIEmbeddings, toRerank, type SieDeps } from "./api";

const deps = (over: Partial<SieDeps> = {}): SieDeps & { charges: unknown[]; submits: unknown[] } => {
  const charges: unknown[] = [];
  const submits: unknown[] = [];
  return {
    charges,
    submits,
    submit: async (workload, spec) => {
      submits.push({ workload, spec });
      return { status: 200, body: { job_id: "j1", worker: "12D3KooWPeer", result: { v: 1, ok: true, response: { model: "BAAI/bge-m3", items: [{ dense: { dims: 3, dtype: "float32", values: [0.1, 0.2, 0.3] } }], usage: { input_tokens: 1000 } } } } };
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

describe("allowlist", () => {
  test("only commercial licenses", () => {
    expect(MODELS.length).toBeGreaterThanOrEqual(100);
    for (const m of MODELS) expect(["apache-2.0", "mit"]).toContain(m.license);
  });
});

describe("parsing", () => {
  test("embeddings", () => {
    const p = parseEmbeddings({ model: "BAAI/bge-m3", input: "hello" });
    expect(p.ok && p.value.request.items).toEqual([{ text: "hello" }]);
    expect(parseEmbeddings({ model: "BAAI/bge-m3", input: [1, 2] }).ok).toBe(false);
    expect(parseEmbeddings({ model: "text-embedding-3-small", input: "x" })).toMatchObject({ ok: false, status: 404 });
    // Non-commercial: not served.
    expect(parseEmbeddings({ model: "Salesforce/SFR-Embedding-2_R", input: "x" }).ok).toBe(false);
    // A reranker cannot embed.
    expect(parseEmbeddings({ model: "BAAI/bge-reranker-v2-m3", input: "x" }).ok).toBe(false);
    expect(parseEmbeddings({ model: "BAAI/bge-m3", input: "x", encoding_format: "hex" }).ok).toBe(false);
  });

  test("rerank", () => {
    const p = parseRerank({ model: "BAAI/bge-reranker-v2-m3", query: "q", documents: ["a", { text: "b" }], top_n: 1 });
    expect(p.ok && p.value.request).toEqual({ query: { text: "q" }, items: [{ id: "0", text: "a" }, { id: "1", text: "b" }] });
    expect(p.ok && p.value.topN).toBe(1);
    expect(parseRerank({ model: "BAAI/bge-reranker-v2-m3", query: "", documents: ["a"] }).ok).toBe(false);
    expect(parseRerank({ model: "BAAI/bge-reranker-v2-m3", query: "q", documents: [] }).ok).toBe(false);
  });

  test("native", () => {
    const p = parseNative("extract", { model: "urchade/gliner_multi-v2.1", items: [{ text: "Tim Cook runs Apple" }], params: { labels: ["person"] } });
    expect(p.ok && p.value.request).toEqual({ items: [{ text: "Tim Cook runs Apple" }], params: { labels: ["person"] } });
    expect(parseNative("score", { model: "BAAI/bge-reranker-v2-m3", items: [{ text: "a" }] }).ok).toBe(false);
    expect(parseNative("encode", { model: "BAAI/bge-m3", items: [] }).ok).toBe(false);
  });
});

describe("pricing", () => {
  test("rates and env overrides", () => {
    expect(costUsd("encode", { tokens: 1_000_000, media: 0 }, DEFAULT_RATES)).toBe(0.02);
    expect(costUsd("score", { tokens: 1_000_000, media: 0 }, DEFAULT_RATES)).toBe(0.03);
    expect(costUsd("extract", { tokens: 1_000_000, media: 1000 }, DEFAULT_RATES)).toBe(0.6);
    // Media is only billed on extraction; a tiny call is still one micro-dollar.
    expect(costUsd("encode", { tokens: 3, media: 2 }, DEFAULT_RATES)).toBe(0.000001);
    const r = ratesFrom((k) => (k === "C0MPUTE_SIE_ENCODE_PER_M" ? "0.05" : k === "C0MPUTE_SIE_SCORE_PER_M" ? "junk" : ""));
    expect(r).toEqual({ ...DEFAULT_RATES, encodePerM: 0.05 });
  });

  test("estimates", () => {
    const p = parseRerank({ model: "BAAI/bge-reranker-v2-m3", query: "abcd", documents: ["abcdefgh", "abcd"] });
    if (!p.ok) throw new Error("parse");
    // 1 (query) + 2 + 1 + the query again for the second pair.
    expect(estimateUsage(p.value)).toEqual({ tokens: 5, media: 0 });
  });
});

describe("shaping", () => {
  test("OpenAI embeddings, float and base64", () => {
    const p = parseEmbeddings({ model: "BAAI/bge-m3", input: ["a"] });
    if (!p.ok) throw new Error("parse");
    const resp = { items: [{ dense: { values: [1, 2] } }] };
    expect(toOpenAIEmbeddings(p.value, resp, "float", 7)).toEqual({ object: "list", data: [{ object: "embedding", index: 0, embedding: [1, 2] }], model: "BAAI/bge-m3", usage: { prompt_tokens: 7, total_tokens: 7 } });
    const b = toOpenAIEmbeddings(p.value, resp, "base64", 7).data[0].embedding as string;
    expect(new Float32Array(Buffer.from(b, "base64").buffer.slice(0))).toEqual(new Float32Array([1, 2]));
    expect(floatsToBase64([1])).toBe("AACAPw==");
  });

  test("rerank results sorted, top_n, documents", () => {
    const p = parseRerank({ model: "BAAI/bge-reranker-v2-m3", query: "q", documents: ["a", "b", "c"], top_n: 2, return_documents: true });
    if (!p.ok) throw new Error("parse");
    const out = toRerank(p.value, { scores: [{ item_id: "2", score: 0.9, rank: 0 }, { item_id: "0", score: 0.5, rank: 1 }, { item_id: "1", score: 0.1, rank: 2 }] }, 9);
    expect(out.results).toEqual([
      { index: 2, relevance_score: 0.9, document: { text: "c" } },
      { index: 0, relevance_score: 0.5, document: { text: "a" } },
    ]);
  });
});

describe("runSie", () => {
  const call = () => {
    const p = parseEmbeddings({ model: "BAAI/bge-m3", input: "hello" });
    if (!p.ok) throw new Error("parse");
    return p.value;
  };

  test("runs, bills the serving node and answers", async () => {
    const d = deps();
    const out = await runSie(d, "sub_1", call());
    expect(out.status).toBe(200);
    expect(d.submits[0]).toEqual({ workload: "sie.encode", spec: { v: 1, model: "BAAI/bge-m3", request: { items: [{ text: "hello" }], params: { output_types: ["dense"] } } } });
    // SIE reported 1000 input tokens: 1000 x $0.02 / 1M.
    expect(d.charges[0]).toMatchObject({ idem_key: "sie:j1", kind: "sie.call", cost_usd: 0.00002, provider: "c0mpute:12D3KooWPeer" });
    expect(out).toMatchObject({ cost_usd: 0.00002, worker: "12D3KooWPeer", job_id: "j1" });
  });

  test("refuses without an account or balance, before any job", async () => {
    const d = deps({ balance: async () => null });
    expect((await runSie(d, "sub", call())).status).toBe(402);
    expect((await runSie(deps(), null, call())).status).toBe(402);
    const poor = deps({ balance: async () => 0 });
    expect((await runSie(poor, "sub", call())).status).toBe(402);
    expect(poor.submits.length).toBe(0);
  });

  test("a model error is the caller's 4xx and is not billed", async () => {
    const d = deps({ submit: async () => ({ status: 200, body: { job_id: "j", worker: "w", result: { v: 1, ok: false, status: 400, error: "labels required" } } }) });
    const out = await runSie(d, "sub", call());
    expect(out).toMatchObject({ status: 400, error: { message: "labels required" } });
    expect(d.charges.length).toBe(0);
  });

  test("no capacity and refused charges", async () => {
    const busy = deps({ submit: async () => ({ status: 503, body: { error: "network_busy" } }) });
    expect((await runSie(busy, "sub", call())).status).toBe(503);
    const refused = deps({ charge: async () => ({ charged: false, reason: "insufficient_balance", balance_usd: 0 }) });
    expect((await runSie(refused, "sub", call())).status).toBe(402);
    const broken = deps({ charge: async () => ({ error: "db down" }) });
    expect((await runSie(broken, "sub", call())).status).toBe(502);
  });
});
