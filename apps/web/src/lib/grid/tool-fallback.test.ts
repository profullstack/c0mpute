import { beforeEach, describe, expect, test } from "bun:test";
import { MARKUP } from "../ai/text";
import type { ChatRequest } from "../chat/completions";
import { ToolChatError, type ToolRun } from "../chat/tools-http";
import { sseMeter } from "./policy";
import {
  anthropicToolBody,
  fromAnthropic,
  openAiToolBody,
  resetToolRotation,
  toolChatWithPaidFallback,
  toolProvidersFromEnv,
  worstToolCallUsd,
  type PaidToolAnswer,
  type PaidToolProvider,
  type ToolFallbackDeps,
} from "./tool-fallback";

const tools = [{ type: "function", function: { name: "read_file", description: "read a file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } }];
const raw = {
  model: "auto:high",
  tools,
  messages: [
    { role: "system", content: "you are a coder" },
    { role: "user", content: "open main.rs" },
    { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "read_file", arguments: '{"path":"main.rs"}' } }] },
    { role: "tool", tool_call_id: "call_1", content: "fn main() {}" },
  ],
};
const req = { messages: [], tooling: { tools: [{ name: "read_file", parameters: {} }], choice: "auto", parallel: true } } as unknown as ChatRequest;
const user = { id: "u1", coinpay_sub: "sub1" };

function provider(name: "openai" | "anthropic", out: Partial<PaidToolAnswer> | Error, seen: string[]): PaidToolProvider {
  return {
    name,
    model: name === "openai" ? "gpt-5-mini" : "claude-haiku-5-5",
    async call() {
      seen.push(name);
      if (out instanceof Error) throw out;
      return { provider: name, model: name === "openai" ? "gpt-5-mini" : "claude-haiku-5-5", content: null, calls: [{ id: "c9", type: "function", function: { name: "read_file", arguments: '{"path":"lib.rs"}' } }], finish_reason: "tool_calls", prompt_tokens: 1000, completion_tokens: 1000, ...out };
    },
  };
}

function deps(o: { c0?: () => Promise<ToolRun>; providers: PaidToolProvider[]; balance?: number | null; charges?: Array<{ cost_usd: number; kind: string }> }): ToolFallbackDeps {
  return {
    text: {
      balance: async () => (o.balance === undefined ? 10 : o.balance),
      charge: async (_s, b) => {
        o.charges?.push(b);
        return { charged: true, balance_usd: 9 };
      },
      topUpUrl: "https://c0mpute.com/checkout",
    },
    providers: o.providers,
    budgetMs: 50,
    c0mpute: o.c0 ?? (async () => Promise.reject(new ToolChatError(503, "no tool-capable model is online"))),
  };
}

beforeEach(() => resetToolRotation());

describe("tool-call paid fallback", () => {
  test("c0mpute answers: its tool call goes out, nothing charged", async () => {
    const charges: Array<{ cost_usd: number; kind: string }> = [];
    const c0: ToolRun = { reply: { content: null, calls: [{ id: "x1", type: "function", function: { name: "read_file", arguments: "{}" } }], attempted: true }, model: "qwen3:8b", raw: "<tool_call>", prompt: [{ role: "user", content: "hi" }], attempts: 1 };
    const r = await toolChatWithPaidFallback(deps({ c0: async () => c0, providers: [provider("openai", {}, [])], charges }), user, raw, req);
    const j = (await r.json()) as { choices: { message: { tool_calls: unknown[] }; finish_reason: string }[]; x_c0mpute_billed: { by: string } };
    expect(j.choices[0]!.finish_reason).toBe("tool_calls");
    expect(j.x_c0mpute_billed.by).toBe("network");
    expect(r.headers.get("x-c0mpute-provider")).toBe("c0mpute");
    expect(charges).toHaveLength(0);
  });

  test("c0mpute times out: the paid provider's tool call is charged at MARKUP (1.25x) before it is handed over", async () => {
    const charges: Array<{ cost_usd: number; kind: string }> = [];
    const seen: string[] = [];
    const slow = (_s: AbortSignal) => new Promise<ToolRun>((_, rej) => _s.addEventListener("abort", () => rej(new DOMException("timed out", "TimeoutError"))));
    const d = deps({ providers: [provider("anthropic", {}, seen)], charges });
    d.c0mpute = (s) => slow(s);
    const r = await toolChatWithPaidFallback(d, user, raw, req);
    expect(r.status).toBe(200);
    const j = (await r.json()) as { choices: { message: { tool_calls: Array<{ function: { name: string } }> } }[]; x_c0mpute_billed: { by: string; provider: string; charged_usd: number; fallback_reason: string } };
    expect(j.choices[0]!.message.tool_calls[0]!.function.name).toBe("read_file");
    expect(j.x_c0mpute_billed).toMatchObject({ by: "fallback", provider: "anthropic" });
    expect(j.x_c0mpute_billed.fallback_reason).toContain("did not answer within");
    // Haiku 5.5: 1000 x $0.1/M + 1000 x $0.5/M = $0.0006 list, x1.25.
    expect(MARKUP).toBe(1.25);
    expect(charges[0]!.kind).toBe("ai.fallback");
    expect(charges[0]!.cost_usd).toBeCloseTo(0.00075, 8);
  });

  test("providers take turns call by call, and a failing one hands over to the next", async () => {
    const seen: string[] = [];
    const ps = [provider("openai", {}, seen), provider("anthropic", {}, seen)];
    await toolChatWithPaidFallback(deps({ providers: ps }), user, raw, req);
    await toolChatWithPaidFallback(deps({ providers: ps }), user, raw, req);
    expect(seen).toEqual(["openai", "anthropic"]);
    const seen2: string[] = [];
    const r = await toolChatWithPaidFallback(deps({ providers: [provider("openai", new Error("openai 500"), seen2), provider("anthropic", {}, seen2)] }), user, raw, req);
    expect(r.status).toBe(200);
    expect(seen2.sort()).toEqual(["anthropic", "openai"]);
  });

  test("streamed: OpenAI SSE with tool_calls deltas, and the meter sees the charge", async () => {
    const r = await toolChatWithPaidFallback(deps({ providers: [provider("openai", {}, [])] }), user, { ...raw, stream: true }, { ...req, stream: true } as ChatRequest);
    const text = await r.text();
    expect(r.headers.get("content-type")).toContain("event-stream");
    expect(text).toContain('"tool_calls"');
    expect(text.trim().endsWith("data: [DONE]")).toBe(true);
    const m = sseMeter("auto");
    m.push(new TextEncoder().encode(text));
    expect(m.result(0)).toMatchObject({ provider: "openai", prompt_tokens: 1000, completion_tokens: 1000 });
    // gpt-5-mini: 1000 x 0.25 + 1000 x 2 = $0.00225, x1.25.
    expect(m.result(0).charged_usd).toBeCloseTo(0.0028125, 5);
  });

  test("a 402 from the network is final; no balance for the worst case means c0mpute only", async () => {
    const seen: string[] = [];
    const r = await toolChatWithPaidFallback(deps({ c0: async () => Promise.reject(new ToolChatError(402, "insufficient balance")), providers: [provider("openai", {}, seen)] }), user, raw, req);
    expect(r.status).toBe(402);
    expect(seen).toHaveLength(0);
    const r2 = await toolChatWithPaidFallback(deps({ providers: [provider("openai", {}, seen)], balance: 0 }), user, raw, req);
    expect(r2.status).toBe(503);
    expect(seen).toHaveLength(0);
    const r3 = await toolChatWithPaidFallback(deps({ providers: [provider("openai", {}, seen)] }), { id: "u2", coinpay_sub: null }, raw, req);
    expect(r3.status).toBe(503);
  });

  test("OpenAI body carries the client's messages and tools; Anthropic body maps tool_calls and tool results", () => {
    const o = openAiToolBody({ ...raw, tool_choice: "required" }, "gpt-5-mini", 100);
    expect(o).toMatchObject({ model: "gpt-5-mini", tools, tool_choice: "required" });
    const a = anthropicToolBody({ ...raw, tool_choice: { type: "function", function: { name: "read_file" } } }, "claude-haiku-5-5", 100) as {
      system: string;
      messages: Array<{ role: string; content: Array<Record<string, unknown>> }>;
      tools: Array<{ name: string; input_schema: unknown }>;
      tool_choice: unknown;
    };
    expect(a.system).toBe("you are a coder");
    expect(a.messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(a.messages[1]!.content[0]).toMatchObject({ type: "tool_use", id: "call_1", name: "read_file", input: { path: "main.rs" } });
    expect(a.messages[2]!.content[0]).toMatchObject({ type: "tool_result", tool_use_id: "call_1", content: "fn main() {}" });
    expect(a.tools[0]).toMatchObject({ name: "read_file", input_schema: tools[0]!.function.parameters });
    expect(a.tool_choice).toEqual({ type: "tool", name: "read_file" });
    expect(anthropicToolBody({ ...raw, tool_choice: "none" }, "m", 1).tools).toBeUndefined();
    const back = fromAnthropic({ model: "claude-haiku-5-5", content: [{ type: "text", text: "looking" }, { type: "tool_use", id: "tu1", name: "read_file", input: { path: "x" } }], stop_reason: "tool_use", usage: { input_tokens: 10, output_tokens: 5 } }, "m");
    expect(back).toMatchObject({ content: "looking", finish_reason: "tool_calls", prompt_tokens: 10, completion_tokens: 5 });
    expect(back.calls[0]).toEqual({ id: "tu1", type: "function", function: { name: "read_file", arguments: '{"path":"x"}' } });
  });

  test("providers from env: OpenAI then Anthropic, none when off; worst case uses the dearest", () => {
    expect(toolProvidersFromEnv({ OPENAI_API_KEY: "o", ANTHROPIC_API_KEY: "a" }).map((p) => p.name)).toEqual(["openai", "anthropic"]);
    expect(toolProvidersFromEnv({ ANTHROPIC_API_KEY: "a" }).map((p) => p.name)).toEqual(["anthropic"]);
    expect(toolProvidersFromEnv({ OPENAI_API_KEY: "o", AI_PAID_FALLBACK: "off" })).toEqual([]);
    const ps = toolProvidersFromEnv({ OPENAI_API_KEY: "o", ANTHROPIC_API_KEY: "a" });
    expect(worstToolCallUsd(ps, raw, 100)).toBeGreaterThan(worstToolCallUsd([ps[1]!], raw, 100));
  });
});
