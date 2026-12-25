import { TRANSLATE_MODEL } from "@/lib/models/translate";
import { describe, expect, test } from "bun:test";
import { Stats, ERROR_HALF_LIFE_MS, WAIT_HALF_LIFE_MS } from "./stats";
import { HOUSE_DEFAULT_MODEL, HOUSE_GPU_MODEL, MemoryStore, Router, buildProfiles, classify, parseAutoModel, parseModel, verify, type CallFn, type Msg, type PriceTable } from "./index";

// The live pool on 2026-11-12 (c0mpute.com/api/v1/models) and its prices.
const LIVE = [
  "deepseek-coder-v2:16b",
  "hf.co/profullstack/not-a-lawyer-agent-GGUF:latest",
  "hf.co/profullstack/saas-business-strategist-agent-GGUF:latest",
  "hf.co/profullstack/tax-guy-agent-GGUF:latest",
  "huihui_ai/qwen3.5-abliterated:4b",
  "huihui_ai/qwen3.5-abliterated:9b",
  "jaahas/qwen3.5-uncensored:2b",
  "nemotron-3-nano:4b",
  "qwen2.5-coder:1.5b",
  "qwen2.5-coder:14b",
  "qwen2.5-coder:7b",
  "qwen2.5:0.5b",
  "qwen2.5:1.5b",
  "qwen2.5:7b",
  "qwen3:4b",
  "eriktonon/qwen3.8-uncensored:9b",
  "huihui_ai/qwen3.5-abliterated:4b",
];
const PRICES: PriceTable = {
  default_model_price: { input_per_m_usd: 0.03, output_per_m_usd: 0.12 },
  models: [
    { model: "deepseek-coder-v2:16b", input_per_m_usd: 0.03, output_per_m_usd: 0.12, live: true },
    { model: "hf.co/profullstack/tax-guy-agent-GGUF:latest", input_per_m_usd: 0.0065, output_per_m_usd: 0.026, live: true },
    { model: "hf.co/profullstack/not-a-lawyer-agent-GGUF:latest", input_per_m_usd: 0.0065, output_per_m_usd: 0.026, live: true },
    { model: "qwen2.5:0.5b", input_per_m_usd: 0.005, output_per_m_usd: 0.02, live: true },
    { model: "qwen2.5:7b", input_per_m_usd: 0.03, output_per_m_usd: 0.12, live: true },
    { model: "qwen2.5-coder:14b", input_per_m_usd: 0.05, output_per_m_usd: 0.2, live: true },
  ],
};
const profiles = buildProfiles(LIVE, PRICES);
const user = (content: string): Msg[] => [{ role: "user", content }];

function fakeRouter(call: CallFn, store = new MemoryStore()) {
  return new Router({ call, models: async () => profiles, store, saveEveryMs: 1 });
}

describe("classify", () => {
  test("greetings are cheap chat", () => {
    const f = classify(user("hey"));
    expect(f.category).toBe("chat");
    expect(f.difficulty).toBeLessThan(0.1);
  });
  test("a traceback is code", () => {
    const f = classify(user("Why does this fail?\nTraceback (most recent call last):\n  File \"a.py\", line 3\nKeyError: 'x'"));
    expect(f.category).toBe("code");
  });
  test("domain questions go to their category", () => {
    expect(classify(user("Can my LLC deduct a home office on Schedule C?")).category).toBe("tax");
    expect(classify(user("My landlord kept my deposit, can I sue in small claims court?")).category).toBe("legal");
    expect(classify(user("How should I price my SaaS tiers to cut churn?")).category).toBe("business");
  });
  test("JSON and difficulty signals", () => {
    const f = classify(user("Extract name and email as valid JSON from: Bob <bob@x.io>"));
    expect(f.wantsJson).toBe(true);
    const hard = classify(user("Design a distributed rate limiter. It must handle race conditions, must scale to 1M rps, and must survive node failure. Explain trade-offs step by step."));
    expect(hard.difficulty).toBeGreaterThan(0.5);
  });
});

describe("registry", () => {
  test("parses family, size, tags and specialists from ids", () => {
    expect(parseModel("qwen2.5-coder:14b")).toMatchObject({ paramsB: 14, tags: ["coder"] });
    expect(parseModel("qwen4:35b-a3b-q4_K_M")).toMatchObject({ paramsB: 35, context: 1_048_576, tags: ["reasoning"] });
    expect(parseModel("mistral-5-nano:latest")).toMatchObject({ paramsB: 95, context: 1_048_576 });
    expect(parseModel("mistral-5-flash:latest")).toMatchObject({ paramsB: 422, context: 1_048_576 });
    expect(parseModel("hf.co/ggml-org/Muse-Glimmer-1.5-30B-GGUF:Q4_K_M")).toMatchObject({ paramsB: 30, context: 1_048_576 });
    expect(parseModel("hf.co/profullstack/Qwen4-35B-A3B-Coder-Distill-GGUF:Q4_K_M")).toMatchObject({ paramsB: 35, context: 1_048_576, tags: ["coder", "reasoning"], specialty: undefined });
    expect(parseModel("huihui_ai/qwen3.5-abliterated:9b").tags).toContain("uncensored");
    expect(parseModel("hf.co/profullstack/tax-guy-agent-GGUF:latest").specialty).toBe("tax");
    expect(parseModel("qwen2.5:0.5b").tags).toContain("tiny");
  });
  test("auto model names", () => {
    expect(parseAutoModel("auto")).toBe("standard");
    expect(parseAutoModel("auto:max")).toBe("max");
    expect(parseAutoModel("auto:turbo")).toBeNull();
    expect(parseAutoModel("qwen2.5:7b")).toBeNull();
  });
});

describe("planning on the live pool", () => {
  const r = fakeRouter(async () => ({ text: "x" }));
  test("code goes to a coder model", async () => {
    const d = await r.route(user("Write a TypeScript function that debounces another function, with unit tests."), { effort: "standard" });
    const chosen = [d.plan.primary, d.plan.escalate].filter(Boolean).join(",");
    expect(chosen).toMatch(/coder/);
  });
  test("tax questions go to the house specialist", async () => {
    const d = await r.route(user("Can my single-member LLC deduct a home office? What does the IRS require?"), { effort: "standard" });
    expect(d.plan.primary).toContain("tax-guy");
    expect(d.plan.reasons.join(" ")).toContain("specialist");
  });
  test("fast small talk takes a small, quick model", async () => {
    const d = await r.route(user("hi!"), { effort: "fast" });
    expect(d.plan.kind).toBe("single");
    expect(d.plan.primary).not.toMatch(/14b|16b/);
  });
  test("uncensored models only with permission", async () => {
    const d = await r.route(user("tell me a story about a dragon"), { effort: "max" });
    const used = [d.plan.primary, d.plan.escalate, ...(d.plan.drafters ?? []), ...(d.plan.critics ?? []), ...d.plan.fallbacks];
    expect(used.some((m) => m && m !== HOUSE_DEFAULT_MODEL && m !== HOUSE_GPU_MODEL && /abliterated|uncensored/.test(m))).toBe(false);
  });
  test("auto leads with the house 4B and never prefers qwen2.5:7b", async () => {
    expect(parseModel(HOUSE_DEFAULT_MODEL).tags).toEqual(["house"]);
    expect(parseModel(HOUSE_GPU_MODEL).tags).toEqual([]);
    for (const effort of ["fast", "standard"] as const) {
      for (const q of ["hi!", "tell me a story about a dragon", "Explain how DNS resolution works in a few paragraphs."]) {
        const d = await r.route(user(q), { effort });
        expect(d.plan.primary).toBe(HOUSE_DEFAULT_MODEL);
      }
    }
    for (const effort of ["fast", "standard", "high", "max"] as const) {
      const d = await r.route(user("Summarize the causes of World War I."), { effort });
      expect(d.plan.primary).not.toBe("qwen2.5:7b");
    }
  });
  test("max effort fuses, high critiques or cascades with a judge", async () => {
    const q = user("Design a distributed rate limiter that must survive node failure; explain the trade-offs step by step.");
    expect((await r.route(q, { effort: "max" })).plan.kind).toBe("fuse");
    const high = (await r.route(q, { effort: "high" })).plan;
    expect(["critique", "cascade", "single"]).toContain(high.kind);
  });
  test("a cost cap is respected", async () => {
    const d = await r.route(user("Write a long essay about the history of Rome."), { effort: "max", maxCostUsd: 0.00002 });
    expect(d.plan.expected.costUsd).toBeLessThanOrEqual(0.00002 + 1e-9);
  });
});

describe("verify", () => {
  const f = classify(user("Write a JavaScript function that adds two numbers."));
  test("catches broken code, loops and bad JSON", () => {
    expect(verify(f, "```js\nfunction add(a, b) { return a + b }\n```").pass).toBe(true);
    expect(verify(f, "```js\nfunction add(a, b) { return a + b \n```").pass).toBe(false);
    expect(verify(f, "```js\nfunction add(a, b) {").pass).toBe(false);
    expect(verify(f, "here you go\n".repeat(1) + "the same line again and again\n".repeat(8)).pass).toBe(false);
    const j = classify(user("Return valid JSON with a name field."));
    expect(verify(j, '```json\n{"name":"x"}\n```').pass).toBe(true);
    expect(verify(j, "{name: x").pass).toBe(false);
    expect(verify(f, "fine", "length").pass).toBe(false);
  });
});

describe("engine", () => {
  test("a draft that fails checks escalates and the good answer wins", async () => {
    const calls: string[] = [];
    const r = fakeRouter(async (model) => {
      calls.push(model);
      return calls.length === 1 ? { text: "{broken json" } : { text: '{"name":"Bob","email":"bob@x.io"}' };
    });
    const out = await r.run(user("Extract name and email as valid JSON from: Bob <bob@x.io>"), { effort: "standard" });
    expect(calls.length).toBe(2);
    expect(JSON.parse(out.text)).toEqual({ name: "Bob", email: "bob@x.io" });
    expect(out.receipt.escalated).toBe(true);
    expect(out.receipt.steps.some((s) => s.role === "verify" && !s.ok && /invalid JSON/.test(s.note ?? ""))).toBe(true);
  });

  test("a failing node falls back to the next model", async () => {
    let n = 0;
    const r = fakeRouter(async (model) => {
      n++;
      if (n === 1) throw new Error("node gone");
      return { text: `answer from ${model}` };
    });
    const out = await r.run(user("What is the capital of France?"), { effort: "fast" });
    expect(out.text).toContain("answer from");
    expect(out.receipt.steps[0].ok).toBe(false);
    expect(out.receipt.steps.some((s) => s.role === "fallback" && s.ok)).toBe(true);
  });

  test("hedging: a slow node loses to the backup", async () => {
    const r = fakeRouter(async (model, _m, o) => {
      const slow = r.lastPrimary === model;
      await new Promise<void>((res, rej) => {
        const t = setTimeout(res, slow ? 2000 : 20);
        o.signal?.addEventListener("abort", () => {
          clearTimeout(t);
          rej(new Error("aborted"));
        });
      });
      return { text: `answer from ${model}` };
    }) as Router & { lastPrimary?: string };
    const msgs = user("What is the capital of France?");
    r.lastPrimary = (await r.route(msgs, { effort: "fast" })).plan.primary;
    const t0 = Date.now();
    const out = await r.run(msgs, { effort: "fast", hedgeAfterMs: 50 });
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(out.model).not.toBe(r.lastPrimary);
    expect(out.receipt.steps.some((s) => /hedge race/.test(s.note ?? ""))).toBe(true);
  });

  test("critique revises when reviewers find problems", async () => {
    const r = fakeRouter(async (_model, msgs) => {
      const sys = msgs[0]?.content ?? "";
      if (sys.startsWith("You review")) return { text: "1. Missing the edge case for empty input." };
      if (msgs.some((m) => m.content.startsWith("Reviewers found"))) return { text: "Revised answer handling empty input properly, with full explanation." };
      return { text: "First draft answer that is long enough to pass the length check here." };
    });
    const out = await r.run(user("Design a distributed rate limiter; explain the trade-offs step by step and the edge cases."), { effort: "high" });
    if (out.receipt.plan.kind === "critique") {
      expect(out.text).toContain("Revised");
      expect(out.receipt.steps.filter((s) => s.role === "critic").length).toBeGreaterThan(0);
    }
  });

  test("fuse synthesizes parallel drafts", async () => {
    const r = fakeRouter(async (model, msgs) => {
      if (msgs.some((m) => /independent answers/.test(m.content))) return { text: "The synthesized best answer, combining the drafts correctly." };
      return { text: `A draft from ${model} that is reasonably detailed and long enough.` };
    });
    const out = await r.run(user("Design a distributed rate limiter that must survive node failure; explain the trade-offs step by step."), { effort: "max" });
    expect(out.receipt.plan.kind).toBe("fuse");
    expect(out.text).toContain("synthesized");
    expect(out.receipt.steps.filter((s) => s.role === "draft").length).toBeGreaterThanOrEqual(2);
    expect(out.receipt.totalCostUsd).toBeGreaterThan(0);
  });

  test("a cost cap stops escalation", async () => {
    const r = fakeRouter(async () => ({ text: "{broken" }));
    const out = await r.run(user("Return valid JSON with a name field."), { effort: "standard", maxCostUsd: 0.0000001 });
    expect(out.receipt.budget.hit).toBe("cost");
    expect(out.receipt.steps.filter((s) => s.role !== "verify").length).toBe(1);
  });

  test("learning: a model that keeps failing loses the route, and stats persist", async () => {
    const store = new MemoryStore();
    const msgs = user("Extract the city as valid JSON: I live in Paris.");
    const probe = fakeRouter(async () => ({ text: "x" }), store);
    const first = (await probe.route(msgs, { effort: "standard" })).plan.primary;
    const r = fakeRouter(async (model) => (model === first ? { text: "not json at all" } : { text: '{"city":"Paris"}' }), store);
    for (let i = 0; i < 8; i++) await r.run(msgs, { effort: "standard" });
    expect((await r.route(msgs, { effort: "standard" })).plan.primary).not.toBe(first);
    await r.flush();
    expect(store.data?.quality && Object.keys(store.data.quality).length).toBeGreaterThan(0);
    const reborn = fakeRouter(async () => ({ text: "x" }), store);
    expect((await reborn.route(msgs, { effort: "standard" })).plan.primary).not.toBe(first);
  });
});

describe("live capacity (2026-11-30)", () => {
  const hello: Msg[] = [{ role: "user", content: "hello" }];
  const prices: PriceTable = {
    models: [
      { model: "embeddinggemma-2:270m", input_per_m_usd: 0.01, output_per_m_usd: 0.01, live: true, market: { providers: 1, busy: 0 } },
      { model: HOUSE_DEFAULT_MODEL, input_per_m_usd: 0.03, output_per_m_usd: 0.12, live: true, market: { providers: 5, busy: 5 } },
      { model: "qwen3:8b", input_per_m_usd: 0.03, output_per_m_usd: 0.12, live: true, market: { providers: 0, busy: 0 } },
      { model: "nemotron-3-nano:4b", input_per_m_usd: 0.03, output_per_m_usd: 0.12, live: true, market: { providers: 4, busy: 4 } },
      { model: "qwen2.5-coder:7b", input_per_m_usd: 0.03, output_per_m_usd: 0.12, live: true, market: { providers: 4, busy: 3 } },
      { model: "qwen2.5:3b", input_per_m_usd: 0.03, output_per_m_usd: 0.12, live: true, market: { providers: 1, busy: 0 } },
    ],
  };
  const ids = prices.models!.map((r) => r.model);
  const call: CallFn = async (m) => ({ text: "Hello! How can I help?", model: m });

  test("embedding models are tagged and never planned", async () => {
    expect(parseModel("embeddinggemma-2:270m").tags).toContain("embedding");
    for (const effort of ["fast", "standard", "high"] as const) {
      const r = new Router({ call, models: async () => buildProfiles(ids, prices) });
      const d = await r.route(hello, { effort });
      const all = [d.plan.primary, d.plan.escalate, ...d.plan.fallbacks, ...(d.plan.drafters ?? [])];
      expect(all).not.toContain("embeddinggemma-2:270m");
      expect(all).not.toContain("qwen3:8b"); // nobody serves it
    }
  });

  test("the translation model is tagged and never planned, not even to translate", async () => {
    expect(parseModel(TRANSLATE_MODEL)).toMatchObject({ context: 8192, paramsB: 7 });
    expect(parseModel(TRANSLATE_MODEL).tags).toContain("translator");
    const only = { models: [...prices.models!, { model: TRANSLATE_MODEL, input_per_m_usd: 0.01, output_per_m_usd: 0.01, live: true, market: { providers: 9, busy: 0 } }] };
    for (const content of ["hello", "Translate this into Spanish: the invoice is due on Friday."]) {
      const r = new Router({ call, models: async () => buildProfiles([...ids, TRANSLATE_MODEL], only) });
      const d = await r.route([{ role: "user", content }], { effort: "high" });
      expect([d.plan.primary, d.plan.escalate, ...d.plan.fallbacks, ...(d.plan.drafters ?? [])]).not.toContain(TRANSLATE_MODEL);
    }
  });

  test("fallbacks with a free slot come first", async () => {
    const r = new Router({ call, models: async () => buildProfiles(ids, prices) });
    const d = await r.route(hello, { effort: "high" });
    const free = new Set(["qwen2.5-coder:7b", "qwen2.5:3b"]);
    const firstSat = d.plan.fallbacks.findIndex((m) => !free.has(m));
    const lastFree = d.plan.fallbacks.map((m) => free.has(m)).lastIndexOf(true);
    if (firstSat >= 0) expect(lastFree).toBeLessThan(firstSat);
  });
});

// Issue #719: "auto" picked nemotron-3-nano:30b (CPU nodes only) and waited
// 60 s for a free slot while two GPU nodes served the house 9B.
describe("auto knows which models a GPU serves", () => {
  const live = [HOUSE_GPU_MODEL, "nemotron-3-nano:30b", "qwen3.8:27b", "qwen3:4b", "nemotron-3-nano:4b", "qwen2.5-coder:7b"];
  const flat: PriceTable = { default_model_price: { input_per_m_usd: 0.015, output_per_m_usd: 0.06 }, models: live.map((model) => ({ model, input_per_m_usd: 0.015, output_per_m_usd: 0.06, live: true, market: { providers: 2, busy: 0 } })) };
  const served = {
    gpu: { [HOUSE_GPU_MODEL]: 2, "qwen2.5-coder:7b": 1 },
    any: { [HOUSE_GPU_MODEL]: 3, "nemotron-3-nano:30b": 2, "qwen3.8:27b": 2, "qwen3:4b": 4, "nemotron-3-nano:4b": 4, "qwen2.5-coder:7b": 3 },
  };
  const ask = user("Explain step by step why the sky is blue, then compare Rayleigh and Mie scattering and reason about sunsets on Mars in detail.");
  const routed = (pool: ReturnType<typeof buildProfiles>, effort: "standard" | "high" | "max") => new Router({ call: async () => ({ text: "", model: "" }) as never, models: async () => pool, store: new MemoryStore(), saveEveryMs: 1 }).route(ask, { effort, allowUncensored: true });

  test("profiles carry the node counts only when the board answered", () => {
    const withBoard = buildProfiles(live, flat, served);
    expect(withBoard.find((m) => m.id === HOUSE_GPU_MODEL)).toMatchObject({ nodes: 3, gpuNodes: 2 });
    expect(withBoard.find((m) => m.id === "nemotron-3-nano:30b")).toMatchObject({ nodes: 2, gpuNodes: 0 });
    expect(buildProfiles(live, flat).find((m) => m.id === HOUSE_GPU_MODEL)!.gpuNodes).toBeUndefined();
    expect(buildProfiles(live, flat, { gpu: {}, any: {} }).find((m) => m.id === HOUSE_GPU_MODEL)!.gpuNodes).toBeUndefined();
  });

  test("without the board a big CPU-only model can win; with it, auto goes to a model a GPU serves, at every effort", async () => {
    const blind = await routed(buildProfiles(live, flat), "max");
    expect(["nemotron-3-nano:30b", "qwen3.8:27b"]).toContain(blind.plan.primary);
    for (const effort of ["standard", "high", "max"] as const) {
      const d = await routed(buildProfiles(live, flat, served), effort);
      expect([HOUSE_GPU_MODEL, "qwen2.5-coder:7b"]).toContain(d.plan.primary);
      expect(d.plan.primary).not.toBe("nemotron-3-nano:30b");
      // The first fallback is on a GPU too, when one is left.
      const gpuLeft = [HOUSE_GPU_MODEL, "qwen2.5-coder:7b"].filter((m) => m !== d.plan.primary && m !== d.plan.escalate && !(d.plan.drafters ?? []).includes(m));
      if (gpuLeft.length && d.plan.fallbacks.length) expect(gpuLeft).toContain(d.plan.fallbacks[0]!);
    }
  });
});

describe("unsized tags (2026-12-20)", () => {
  test("devstral:latest is a 24B, not the 7B default", () => {
    expect(parseModel("devstral:latest").paramsB).toBe(24);
    expect(parseModel("devstral:24b").paramsB).toBe(24);
    expect(parseModel("qwen2.5-coder:7b").paramsB).toBe(7);
  });
});

describe("what the router learns about speed and errors (2026-12-20)", () => {
  test("speed comes from the writing time, not the queue wait", () => {
    const st = new Stats();
    // 60 tokens written in 2 s after a 30 s wait: 33 ms a token, not the 400 ms cap.
    st.recordCall("gpu-9b", { ok: true, ms: 32_000, outTokens: 60, genMs: 2_000 });
    expect(Math.round(st.msPerToken("gpu-9b")!)).toBe(33);
    // No writing time known: the old whole-call guess, capped.
    st.recordCall("old", { ok: true, ms: 32_000, outTokens: 60 });
    expect(st.msPerToken("old")).toBe(400);
    // An answer that arrived in one piece says nothing about speed.
    st.recordCall("burst", { ok: true, ms: 5_400, outTokens: 50, genMs: 3 });
    expect(st.msPerToken("burst")).toBe(100);
  });

  test("old errors fade; fresh ones count in full", () => {
    const st = new Stats();
    const t0 = 1_000_000;
    for (let i = 0; i < 8; i++) st.recordCall("m", { ok: false, ms: 1000, outTokens: 0 }, t0);
    const fresh = st.errorRate("m", t0);
    expect(fresh).toBeGreaterThan(0.8);
    expect(st.errorRate("m", t0 + ERROR_HALF_LIFE_MS)).toBeCloseTo(fresh / 2, 5);
    expect(st.errorRate("m", t0 + 8 * ERROR_HALF_LIFE_MS)).toBeLessThan(0.01);
    // A new failure after the fade starts from the faded rate, not the stale one.
    st.recordCall("m", { ok: false, ms: 1000, outTokens: 0 }, t0 + 8 * ERROR_HALF_LIFE_MS);
    expect(st.errorRate("m", t0 + 8 * ERROR_HALF_LIFE_MS)).toBeLessThan(0.25);
  });

  test("a snapshot from before lastAt existed still loads", () => {
    const st = Stats.from({ v: 1, quality: {}, health: { m: { errorRate: 0.8, errorStreak: 0, calls: 5 } } });
    expect(st.errorRate("m")).toBe(0.8);
  });
});

describe("the wait for the first token is learned (2026-12-20)", () => {
  test("a measured queue wait moves quickly, fades when the model is not called, and a timed-out call counts", () => {
    const st = new Stats();
    const t0 = 5_000_000;
    st.recordCall("cpu-4b", { ok: true, ms: 30_000, outTokens: 60, genMs: 5_000, firstTokenMs: 25_000 }, t0);
    expect(st.waitMs("cpu-4b", t0)).toBe(25_000);
    st.recordCall("gpu-9b", { ok: true, ms: 8_000, outTokens: 60, genMs: 2_000, firstTokenMs: 6_000 }, t0);
    expect(st.waitMs("gpu-9b", t0)).toBe(6_000);
    expect(st.waitMs("cpu-4b", t0 + WAIT_HALF_LIFE_MS)).toBeCloseTo(400 + 24_600 / 2, 0);
    expect(st.waitMs("never-called", t0)).toBeUndefined();
    st.recordCall("dead", { ok: false, ms: 75_000, outTokens: 0 }, t0);
    expect(st.waitMs("dead", t0)).toBe(75_000);
  });

  test("auto prefers the model that answers now over an equal one stuck in a queue", async () => {
    const pool = buildProfiles(["nemotron-3-nano:4b", "qwen3:4b-instruct"], PRICES);
    const router = new Router({ call: async (m) => ({ text: "hi", model: m }), models: async () => pool });
    const first = (await router.route([{ role: "user", content: "hello there" }], { effort: "standard" })).plan.primary;
    const other = pool.map((m) => m.id).find((m) => m !== first)!;
    // The first pick turns out to wait a minute for a slot; the other answers in two seconds.
    for (let i = 0; i < 4; i++) router.observeCall(first, { ms: 62_000, outTokens: 40, genMs: 2_000, firstTokenMs: 60_000 });
    for (let i = 0; i < 4; i++) router.observeCall(other, { ms: 4_000, outTokens: 40, genMs: 2_000, firstTokenMs: 2_000 });
    expect((await router.route([{ role: "user", content: "hello there" }], { effort: "standard" })).plan.primary).toBe(other);
  });
});

describe("the warm GPU lane (2026-12-20)", () => {
  const ids = [HOUSE_DEFAULT_MODEL, HOUSE_GPU_MODEL, "nemotron-3-nano:4b", "qwen3:4b", "deepseek-coder-v2:16b"];
  // One outside GPU node lists every model on one slot; two rented GPUs keep the 9B loaded.
  const board = { gpu: { [HOUSE_DEFAULT_MODEL]: 1, [HOUSE_GPU_MODEL]: 3, "nemotron-3-nano:4b": 1, "qwen3:4b": 1, "deepseek-coder-v2:16b": 1 }, any: Object.fromEntries(ids.map((m) => [m, 5])) };
  const hello: Msg[] = [{ role: "user", content: "In two sentences, what is a LoRA adapter?" }];

  test("the warm lane is the first fallback, and leads once the first pick has been seen to queue", async () => {
    const router = new Router({ call: async (m) => ({ text: "hi", model: m }), models: async () => buildProfiles(ids, PRICES, board) });
    const d = await router.route(hello, { effort: "standard" });
    expect([d.plan.primary, d.plan.fallbacks[0]]).toContain(HOUSE_GPU_MODEL);
    if (d.plan.primary !== HOUSE_GPU_MODEL) {
      for (let i = 0; i < 2; i++) router.observeCall(d.plan.primary, { ms: 25_000, outTokens: 60, genMs: 3_000, firstTokenMs: 22_000 });
      expect((await router.route(hello, { effort: "standard" })).plan.primary).toBe(HOUSE_GPU_MODEL);
    }
  });

  test("with the GPUs down the 9B gets no lead", async () => {
    const down = { gpu: { ...board.gpu, [HOUSE_GPU_MODEL]: 0 }, any: board.any };
    const router = new Router({ call: async (m) => ({ text: "hi", model: m }), models: async () => buildProfiles(ids, PRICES, down) });
    expect((await router.route(hello, { effort: "standard" })).plan.primary).not.toBe(HOUSE_GPU_MODEL);
  });
});

describe("a learned wait fades to what an untimed model would get (2026-12-21)", () => {
  test("not to the bare default", () => {
    const st = new Stats();
    const t0 = 9_000_000;
    st.recordCall("m", { ok: true, ms: 33_000, outTokens: 40, genMs: 2_000, firstTokenMs: 31_000 }, t0);
    const later = t0 + 10 * WAIT_HALF_LIFE_MS;
    expect(st.waitMs("m", later, 15_000)).toBeGreaterThan(14_900);
    expect(st.waitMs("m", later, 15_000)).toBeLessThan(15_100);
    expect(st.waitMs("m", later)).toBeLessThan(500);
  });
});
