import { describe, expect, test } from "bun:test";
import { ProviderError } from "@profullstack/ai-providers";
import { C0MPUTE_BUDGET_MS, FIRST_TOKEN_MS, NO_FALLBACK_FIRST_TOKEN_MS, PAID_OUTPUT_ALLOWANCE, UNKNOWN_PRICE, createAiFallback, fallbackLine, paidCostUsd, paidPrice, paidProvidersFromEnv } from "./fallback";
import { aiText, MARKUP, parseTextBody, PaymentRequired, worstCallUsd, type AiTextDeps } from "./text";

type Call = { name: string; maxTokens?: number };
const paidFake = (name: string, model: string, calls: Call[], opts: { fail?: boolean; inTok?: number; outTok?: number } = {}) => ({
  name,
  model,
  async generate(req: { maxTokens?: number }) {
    calls.push({ name, maxTokens: req.maxTokens });
    if (opts.fail) throw new ProviderError(name, "503 overloaded", { status: 503 });
    return { text: `${name} says hi`, model, usage: { inputTokens: opts.inTok ?? 1000, outputTokens: opts.outTok ?? 500, estimated: false } };
  },
});
const msgs = [{ role: "user" as const, content: "write one line" }];
const ok = { text: "c0 says hi", model: "qwen3:4b", prompt_tokens: 10, completion_tokens: 5 };

describe("prices", () => {
  test("prefix match picks the longest family and dated ids", () => {
    expect(paidPrice("gpt-5-mini-2025-08-07").price).toEqual({ input_per_m_usd: 0.25, output_per_m_usd: 2 });
    expect(paidPrice("gpt-5").price.input_per_m_usd).toBe(1.25);
    expect(paidPrice("claude-haiku-5-5").price).toEqual({ input_per_m_usd: 0.1, output_per_m_usd: 0.5 });
    expect(paidPrice("claude-sonnet-5-5-20261001").price.output_per_m_usd).toBe(10);
  });
  test("an unknown model is billed at the top rate, never under cost", () => {
    const p = paidPrice("mystery-model-9");
    expect(p.known).toBe(false);
    expect(p.price).toEqual(UNKNOWN_PRICE);
  });
  test("Haiku 5.5 past 100K prompt tokens uses the long-prompt rate", () => {
    expect(paidPrice("claude-haiku-5-5", 150_000).price).toEqual({ input_per_m_usd: 0.5, output_per_m_usd: 2.5 });
  });
  test("cost = tokens x list price, and the line names provider, model, tokens and dollars", () => {
    expect(paidCostUsd("gpt-5-mini", 1_000_000, 0)).toBe(0.25);
    expect(paidCostUsd("gpt-5-mini", 1000, 500)).toBe(0.00125);
    expect(paidCostUsd("claude-haiku-5-5", 2000, 1000)).toBe(0.0007);
    const line = fallbackLine("anthropic", "claude-haiku-5-5", 2000, 1000, 0.0007);
    expect(line).toBe("fallback: anthropic claude-haiku-5-5, 3000 tokens (2000 in, 1000 out) at list price, $0.000700");
  });
  test("AI_FALLBACK_PRICES adds a model", () => {
    const ai = createAiFallback({ env: { AI_FALLBACK_PRICES: JSON.stringify({ "my-model": { input_per_m_usd: 1, output_per_m_usd: 1 } }) }, paid: [paidFake("openai", "my-model", [])] });
    expect(ai.worstPrice()).toEqual({ input_per_m_usd: 1, output_per_m_usd: 1 });
  });
});

describe("providers from env", () => {
  test("keys make providers; AI_PAID_FALLBACK=off makes none", () => {
    expect(paidProvidersFromEnv({ OPENAI_API_KEY: "x", ANTHROPIC_API_KEY: "y" }).map((p) => p.name)).toEqual(["openai", "anthropic"]);
    expect(paidProvidersFromEnv({ ANTHROPIC_API_KEY: "y" }).map((p) => p.name)).toEqual(["anthropic"]);
    expect(paidProvidersFromEnv({ OPENAI_API_KEY: "x", AI_PAID_FALLBACK: "off" })).toEqual([]);
  });
});

describe("order and timeouts", () => {
  test("c0mpute answers first and costs us nothing", async () => {
    const calls: Call[] = [];
    const ai = createAiFallback({ env: {}, paid: [paidFake("openai", "gpt-5-mini", calls), paidFake("anthropic", "claude-haiku-5-5", calls)] });
    const r = await ai.run(async () => ok, { messages: msgs, maxTokens: 100 });
    expect(r.provider).toBe("c0mpute");
    expect(r.cost_usd).toBe(0);
    expect(r.cost_line).toBeNull();
    expect(calls).toEqual([]);
  });

  test("c0mpute failing falls back, alternating OpenAI and Anthropic call by call", async () => {
    const calls: Call[] = [];
    const ai = createAiFallback({ env: {}, paid: [paidFake("openai", "gpt-5-mini", calls), paidFake("anthropic", "claude-haiku-5-5", calls)], onAttempt: () => {} });
    const down = async () => {
      throw new Error("no node started");
    };
    const a = await ai.run(down, { messages: msgs, maxTokens: 100 });
    // c0mpute is parked after a capacity failure, so the next call goes straight to the other paid provider.
    const b = await ai.run(down, { messages: msgs, maxTokens: 100 });
    expect([a.provider, b.provider]).toEqual(["openai", "anthropic"]);
    expect(a.fallback_reason).toBe("no node started");
    expect(b.fallback_reason).toBe("c0mpute was skipped after recent failures");
    expect(a.cost_usd).toBe(paidCostUsd("gpt-5-mini", 1000, 500));
    expect(a.cost_line).toContain("fallback: openai gpt-5-mini, 1500 tokens");
    // Paid calls get room to think on top of the caller's max_tokens.
    expect(calls[0].maxTokens).toBe(100 + PAID_OUTPUT_ALLOWANCE);
  });

  test("a failing paid provider hands over to the next one", async () => {
    const calls: Call[] = [];
    const ai = createAiFallback({ env: {}, paid: [paidFake("openai", "gpt-5-mini", calls, { fail: true }), paidFake("anthropic", "claude-haiku-5-5", calls)], onAttempt: () => {} });
    const r = await ai.run(
      async () => {
        throw new Error("timeout");
      },
      { messages: msgs, maxTokens: 50 },
    );
    expect(r.provider).toBe("anthropic");
    expect(calls.map((c) => c.name)).toEqual(["openai", "anthropic"]);
  });

  test("with a paid fallback c0mpute gets a short first-token wait and budget; without one, the long wait", async () => {
    let seen: { firstTokenMs: number; deadline: number } | null = null;
    const t = 1_000_000;
    const withPaid = createAiFallback({ env: {}, paid: [paidFake("openai", "gpt-5-mini", [])], now: () => t });
    await withPaid.run(async (l) => ((seen = l), ok), { messages: msgs, maxTokens: 10 });
    expect(seen!).toEqual({ firstTokenMs: FIRST_TOKEN_MS, deadline: t + C0MPUTE_BUDGET_MS });
    expect(FIRST_TOKEN_MS).toBeLessThanOrEqual(25_000);

    const tuned = createAiFallback({ env: { C0MPUTE_AI_FIRST_TOKEN_MS: "15000", C0MPUTE_AI_BUDGET_MS: "30000" }, paid: [paidFake("openai", "gpt-5-mini", [])], now: () => t });
    await tuned.run(async (l) => ((seen = l), ok), { messages: msgs, maxTokens: 10 });
    expect(seen!).toEqual({ firstTokenMs: 15_000, deadline: t + 30_000 });

    const none = createAiFallback({ env: {}, paid: [] });
    await none.run(async (l) => ((seen = l), ok), { messages: msgs, maxTokens: 10 });
    expect(seen!.firstTokenMs).toBe(NO_FALLBACK_FIRST_TOKEN_MS);
    expect(none.hasFallback).toBe(false);
    expect(none.worstPrice()).toBeNull();
  });

  test("a final c0mpute error (the person cannot pay) is rethrown, never paid for, and does not park c0mpute", async () => {
    const calls: Call[] = [];
    const ai = createAiFallback({ env: {}, paid: [paidFake("openai", "gpt-5-mini", calls)], onAttempt: () => {} });
    class Broke extends Error {}
    await expect(
      ai.run(
        async () => {
          throw new Broke("top up");
        },
        { messages: msgs, maxTokens: 10, isFinal: (e) => e instanceof Broke },
      ),
    ).rejects.toBeInstanceOf(Broke);
    expect(calls).toEqual([]);
    expect(ai.providers().find((p) => p.name === "c0mpute")?.available).toBe(true);
  });

  test("noFallback runs c0mpute alone with the long wait", async () => {
    const calls: Call[] = [];
    const ai = createAiFallback({ env: {}, paid: [paidFake("openai", "gpt-5-mini", calls)] });
    let seen = 0;
    await expect(
      ai.run(
        async (l) => {
          seen = l.firstTokenMs;
          throw new Error("down");
        },
        { messages: msgs, maxTokens: 10, noFallback: true },
      ),
    ).rejects.toThrow("down");
    expect(seen).toBe(NO_FALLBACK_FIRST_TOKEN_MS);
    expect(calls).toEqual([]);
  });
});

describe("POST /api/v1/ai/text", () => {
  const body = (over: Record<string, unknown> = {}) => parseTextBody({ prompt: "hello", max_tokens: 200, idem_key: "draft-1", app: "myna-studio", ...over }, () => "gen") as Exclude<ReturnType<typeof parseTextBody>, string>;
  const deps = (o: { c0?: () => Promise<typeof ok>; paidFail?: boolean; balance?: number | null } = {}) => {
    const charges: { subject: string; body: Record<string, unknown> }[] = [];
    const calls: Call[] = [];
    const d: AiTextDeps = {
      ai: createAiFallback({ env: {}, paid: [paidFake("anthropic", "claude-haiku-5-5", calls, { inTok: 2000, outTok: 1000, fail: o.paidFail })], onAttempt: () => {} }),
      c0mpute: async () => (o.c0 ? o.c0() : ok),
      balance: async () => (o.balance === undefined ? 5 : o.balance),
      charge: async (subject, b) => (charges.push({ subject, body: b }), { charged: true, balance_usd: 4 }),
      topUpUrl: "https://c0mpute.com/checkout",
    };
    return { d, charges, calls };
  };
  const user = { id: "u1", coinpay_sub: "sub1" };
  const down = async (): Promise<typeof ok> => {
    throw new Error("no node started within 20 s");
  };

  test("parses prompt/system shorthand and checks limits", () => {
    const b = parseTextBody({ system: "be brief", prompt: "hi" }, () => "g");
    expect(typeof b === "string" ? b : b.messages).toEqual([
      { role: "system", content: "be brief" },
      { role: "user", content: "hi" },
    ]);
    expect(parseTextBody({ prompt: "hi", max_tokens: 99999 }, () => "g")).toContain("max_tokens");
    expect(parseTextBody({ messages: [{ role: "system", content: "x" }] }, () => "g")).toContain("non-empty user turn");
    expect((parseTextBody({ prompt: "hi" }, () => "gen-1") as { idem_key: string }).idem_key).toBe("gen-1");
  });

  test("c0mpute answers: billed by the network, nothing charged here", async () => {
    const { d, charges } = deps();
    const r = await aiText(d, user, body());
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ provider: "c0mpute", billed: { by: "network", charged_usd: 0 } });
    expect(charges).toEqual([]);
  });

  test("a fallback answer is charged MARKUP (1.25x) its list-price cost, idempotent on idem_key, and names the provider", async () => {
    const { d, charges } = deps({ c0: down });
    const r = await aiText(d, user, body());
    const cost = paidCostUsd("claude-haiku-5-5", 2000, 1000);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ provider: "anthropic", model: "claude-haiku-5-5", billed: { by: "fallback", cost_usd: cost, charged_usd: Math.round(MARKUP * cost * 1e6) / 1e6 } });
    expect(MARKUP).toBe(1.25);
    expect((r.body as { billed: { line: string } }).billed.line).toContain("fallback: anthropic claude-haiku-5-5, 3000 tokens");
    expect(charges).toHaveLength(1);
    expect(charges[0]).toMatchObject({ subject: "sub1", body: { kind: "ai.fallback", cost_usd: Math.round(MARKUP * cost * 1e6) / 1e6, idem_key: "ai:u1:draft-1" } });
  });

  test("a fallback that cannot be charged is not handed over", async () => {
    const { d } = deps({ c0: down });
    d.charge = async () => ({ charged: false, reason: "insufficient_balance", balance_usd: 0 });
    const r = await aiText(d, user, body());
    expect(r.status).toBe(402);
    expect(JSON.stringify(r.body)).not.toContain("anthropic says hi");
    d.charge = async () => ({ error: "billing down" });
    expect((await aiText(d, user, body())).status).toBe(503);
  });

  test("no fallback for someone who cannot pay its worst case, or has no CoinPay account", async () => {
    const low = deps({ c0: down, balance: 0 });
    expect((await aiText(low.d, user, body())).status).toBe(503);
    expect(low.calls).toEqual([]);
    const anon = deps({ c0: down });
    expect((await aiText(anon.d, { id: "u2", coinpay_sub: null }, body())).status).toBe(503);
    expect(anon.calls).toEqual([]);
  });

  test("a 402 from the network is a 402, never a fallback", async () => {
    const { d, calls } = deps({
      c0: async () => {
        throw new PaymentRequired("broke");
      },
    });
    const r = await aiText(d, user, body());
    expect(r.status).toBe(402);
    expect(calls).toEqual([]);
  });

  test("the balance check covers MARKUP x the worst paid call", () => {
    const b = body({ max_tokens: 1000 });
    const w = worstCallUsd({ input_per_m_usd: 1, output_per_m_usd: 5 }, b);
    expect(w).toBeCloseTo((2 * 1 + (1000 + PAID_OUTPUT_ALLOWANCE) * 5) / 1e6, 9);
  });
});
