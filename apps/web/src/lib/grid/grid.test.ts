import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { ProviderError } from "@profullstack/ai-providers";
import type { Sql } from "../chat/store";
import { createAiFallback } from "../ai/fallback";
import type { AiTextDeps } from "../ai/text";
import { gate, modelAllowed, modelMatches, monthKey, parsePolicyPatch, resetsAt, sseMeter, usageFromJson, type KeyPolicy } from "./policy";
import { createGridStore, GridError } from "./store";
import { gatedChat, gridGate, gridMeter, keyIdOf, paidFallbackChat, plainMessages, wantsPaidFallback, type GridDeps } from "./gateway";
import { completionBody, completionSse, streamedSse } from "../train/serving";
import { toChatCompletions } from "../chat/anthropic";
import { createGridService } from "./service";
import { DEFAULT_GRID_KEY_CAP_USD } from "./policy";
import { GRID_TOOLS, gridTool } from "./mcp";

function memSql(): Sql & { db: Database } {
  const db = new Database(":memory:");
  db.run(`CREATE TABLE chat_users (id TEXT PRIMARY KEY, did TEXT, name TEXT)`);
  db.run(`INSERT INTO chat_users (id, did, name) VALUES ('u1', 'did:key:z1', 'one'), ('u2', 'did:key:z2', 'two'), ('u3', 'did:key:z3', 'three')`);
  return {
    db,
    all: async (q, p = []) => db.query(q).all(...(p as never[])) as Record<string, unknown>[],
    run: async (q, p = []) => {
      db.query(q).run(...(p as never[]));
    },
  };
}

const NOW = Date.parse("2026-12-07T12:00:00Z");
const tick = () => new Promise((r) => setTimeout(r, 20));

function policy(p: Partial<KeyPolicy> = {}): KeyPolicy {
  return { key_id: "aaaaaaaaaaaaaaaa", user_id: "u1", org_id: null, monthly_cap_usd: null, allowed_models: [], fallback: "off", updated_at: "x", ...p };
}

describe("policy", () => {
  test("month keys and reset are UTC calendar months", () => {
    expect(monthKey(NOW)).toBe("2026-12");
    expect(resetsAt(NOW)).toBe("2027-01-01T00:00:00.000Z");
    expect(monthKey(Date.parse("2026-11-30T23:59:59Z"))).toBe("2026-11");
  });

  test("model patterns: exact, glob, case-insensitive, empty list = every model", () => {
    expect(modelMatches("auto:*", "auto:fast")).toBe(true);
    expect(modelMatches("qwen3*", "Qwen3:8b")).toBe(true);
    expect(modelMatches("qwen3:8b", "qwen3:4b")).toBe(false);
    expect(modelMatches("a.b", "axb")).toBe(false);
    expect(modelAllowed([], "anything")).toBe(true);
    expect(modelAllowed(["auto:*", "llama*"], "gpt-5")).toBe(false);
  });

  test("parsePolicyPatch validates every field", () => {
    expect(parsePolicyPatch({ monthly_cap_usd: 25, allowed_models: ["auto:*", "auto:*", "qwen3*"], fallback: "paid" })).toEqual({ monthly_cap_usd: 25, allowed_models: ["auto:*", "qwen3*"], fallback: "paid" });
    expect(parsePolicyPatch({ monthly_cap_usd: null, org_id: null })).toEqual({ monthly_cap_usd: null, org_id: null });
    expect(parsePolicyPatch({ monthly_cap_usd: -1 })).toContain("monthly_cap_usd");
    expect(parsePolicyPatch({ monthly_cap_usd: true })).toContain("monthly_cap_usd");
    expect(parsePolicyPatch({ allowed_models: "auto" })).toContain("allowed_models");
    expect(parsePolicyPatch({ allowed_models: ["has space"] })).toContain("allowed_models");
    expect(parsePolicyPatch({ fallback: "always" })).toContain("fallback");
    expect(parsePolicyPatch({ org_id: "nope" })).toContain("org_id");
    expect(parsePolicyPatch({})).toContain("nothing to change");
    expect(parsePolicyPatch([])).toContain("JSON object");
  });

  test("gate: no policy passes; model 403; key cap 429; team cap 429 with reset headers", () => {
    expect(gate({ policy: null, org: null, model: "x", keySpentUsd: 99, orgSpentUsd: 99 })).toBeNull();
    const m = gate({ policy: policy({ allowed_models: ["auto:*"] }), org: null, model: "qwen3:8b", keySpentUsd: 0, orgSpentUsd: 0, now: NOW });
    expect(m?.status).toBe(403);
    expect(m?.code).toBe("model_not_allowed");
    expect(m?.message).toContain("auto:*");
    const c = gate({ policy: policy({ monthly_cap_usd: 5 }), org: null, model: "auto", keySpentUsd: 5, orgSpentUsd: 0, now: NOW });
    expect(c?.status).toBe(429);
    expect(c?.code).toBe("spend_cap_reached");
    expect(c?.headers?.["x-c0mpute-cap-resets"]).toBe("2027-01-01T00:00:00.000Z");
    expect(Number(c?.headers?.["retry-after"])).toBeGreaterThan(0);
    expect(gate({ policy: policy({ monthly_cap_usd: 5 }), org: null, model: "auto", keySpentUsd: 4.99, orgSpentUsd: 0, now: NOW })).toBeNull();
    const o = gate({ policy: policy({ org_id: "org_abcdef" }), org: { id: "org_abcdef", name: "team", owner_id: "u1", monthly_cap_usd: 10, created_at: "" }, model: "auto", keySpentUsd: 0, orgSpentUsd: 10, now: NOW });
    expect(o?.code).toBe("org_spend_cap_reached");
    // A zero cap blocks every call: a key can be frozen without revoking it.
    expect(gate({ policy: policy({ monthly_cap_usd: 0 }), org: null, model: "auto", keySpentUsd: 0, orgSpentUsd: 0 })?.status).toBe(429);
  });

  test("usage from JSON and from an SSE stream (usage chunk or a size estimate)", () => {
    expect(usageFromJson({ model: "qwen3:8b", usage: { prompt_tokens: 100, completion_tokens: 50 }, choices: [] }, "auto")).toEqual({ model: "qwen3:8b", provider: "c0mpute", prompt_tokens: 100, completion_tokens: 50, charged_usd: null });
    expect(usageFromJson({ model: "claude-haiku-5-5", usage: { prompt_tokens: 1, completion_tokens: 2 }, x_c0mpute_billed: { by: "fallback", provider: "anthropic", charged_usd: 0.01 } }, "auto")?.charged_usd).toBe(0.01);
    expect(usageFromJson({ error: { message: "x" } }, "auto")).toBeNull();
    const enc = new TextEncoder();
    const m = sseMeter("auto");
    m.push(enc.encode('data: {"model":"qwen3:8b","choices":[{"delta":{"content":"hello wor'));
    m.push(enc.encode('ld"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":3}}\n\ndata: [DONE]\n\n'));
    expect(m.result(400)).toEqual({ model: "qwen3:8b", provider: "c0mpute", prompt_tokens: 12, completion_tokens: 3, charged_usd: null });
    const n = sseMeter("auto");
    n.push(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "x".repeat(400) } }] })}\n\n`));
    expect(n.result(800)).toMatchObject({ prompt_tokens: 200, completion_tokens: 100 });
  });
});

describe("store", () => {
  test("policies merge, org membership is checked, usage sums per key and team", async () => {
    const s = createGridStore(memSql(), { now: () => NOW });
    const k = "0123456789abcdef";
    const p = await s.setPolicy("u1", k, { monthly_cap_usd: 10 });
    expect(p).toMatchObject({ monthly_cap_usd: 10, allowed_models: [], fallback: "off", org_id: null });
    expect((await s.setPolicy("u1", k, { allowed_models: ["auto:*"] })).monthly_cap_usd).toBe(10);
    await expect(s.setPolicy("u1", k, { org_id: "org_doesnotexist" })).rejects.toBeInstanceOf(GridError);
    await expect(s.setPolicy("u2", k, { monthly_cap_usd: 1 })).rejects.toMatchObject({ status: 404 });
    const org = await s.createOrg("u1", "team", 20);
    await s.setPolicy("u1", k, { org_id: org.id });
    await s.record(k, org.id, { model: "qwen3:8b", provider: "c0mpute", prompt_tokens: 100, completion_tokens: 50, cost_usd: 0.5 });
    await s.record(k, org.id, { model: "qwen3:8b", provider: "c0mpute", prompt_tokens: 100, completion_tokens: 50, cost_usd: 0.25 });
    await s.record(k, org.id, { model: "claude-haiku-5-5", provider: "anthropic", prompt_tokens: 10, completion_tokens: 5, cost_usd: 1 });
    expect(await s.spent(`key:${k}`)).toBeCloseTo(1.75);
    expect(await s.spent(`org:${org.id}`)).toBeCloseTo(1.75);
    const rows = await s.usage(`key:${k}`, "2026-12");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ model: "claude-haiku-5-5", provider: "anthropic", requests: 1 });
    expect(rows[1]).toMatchObject({ model: "qwen3:8b", requests: 2, prompt_tokens: 200, completion_tokens: 100, cost_usd: 0.75 });
    expect(await s.spent(`key:${k}`, "2026-11")).toBe(0);
  });

  test("team roles: owner adds admins, admins add members, members cannot; leaving detaches keys", async () => {
    const s = createGridStore(memSql(), { now: () => NOW });
    const org = await s.createOrg("u1", "team", null);
    await expect(s.addMember("u2", org.id, "u3", "member")).rejects.toMatchObject({ status: 404 });
    expect(await s.addMember("u1", org.id, "did:key:z2", "admin")).toEqual({ user_id: "u2", role: "admin" });
    await expect(s.addMember("u2", org.id, "u3", "admin")).rejects.toMatchObject({ status: 403 });
    expect((await s.addMember("u2", org.id, "u3", "member")).role).toBe("member");
    await expect(s.addMember("u1", org.id, "nobody", "member")).rejects.toMatchObject({ code: "no_such_user" });
    await expect(s.updateOrg("u3", org.id, { monthly_cap_usd: 1 })).rejects.toMatchObject({ status: 403 });
    expect((await s.updateOrg("u2", org.id, { monthly_cap_usd: 3 })).monthly_cap_usd).toBe(3);
    await s.setPolicy("u3", "fedcba9876543210", { org_id: org.id });
    expect(await s.removeMember("u3", org.id, "u3")).toBe(true);
    expect((await s.policy("fedcba9876543210"))?.org_id).toBeNull();
    await expect(s.removeMember("u2", org.id, "u1")).rejects.toMatchObject({ code: "is_owner" });
    await expect(s.deleteOrg("u2", org.id)).rejects.toMatchObject({ status: 403 });
    expect(await s.deleteOrg("u1", org.id)).toBe(true);
    expect(await s.orgsFor("u2")).toEqual([]);
  });
});

function deps(sql = memSql()): GridDeps {
  return { store: createGridStore(sql, { now: () => NOW }), price: async () => ({ input_per_m_usd: 1, output_per_m_usd: 2 }), now: () => NOW };
}

describe("gateway", () => {
  const token = "c0k_testtokentesttoken";
  const kid = keyIdOf(token);

  test("a session or a key without a policy is not gated", async () => {
    const d = deps();
    expect(await gridGate(d, { token, tokenKind: "session", raw: { model: "x" } })).toBeNull();
    expect(await gridGate(d, { token, tokenKind: "key", raw: { model: "x" } })).toBeNull();
    expect(await gridGate(d, { token: null, tokenKind: "key", raw: {} })).toBeNull();
  });

  test("403 for a model outside the list and 429 once the cap is spent, as OpenAI error envelopes", async () => {
    const d = deps();
    await d.store.setPolicy("u1", kid, { allowed_models: ["auto:*"], monthly_cap_usd: 0.001 });
    const r403 = (await gridGate(d, { token, tokenKind: "key", raw: { model: "qwen3:8b" } })) as Response;
    expect(r403.status).toBe(403);
    expect(((await r403.json()) as { error: { code: string } }).error.code).toBe("model_not_allowed");
    const ok = await gridGate(d, { token, tokenKind: "key", raw: { model: "auto:fast" } });
    expect(ok).toMatchObject({ keyId: kid });
    await d.store.record(kid, null, { model: "auto:fast", provider: "c0mpute", prompt_tokens: 1, completion_tokens: 1, cost_usd: 0.001 });
    const r429 = (await gridGate(d, { token, tokenKind: "key", raw: { model: "auto:fast" } })) as Response;
    expect(r429.status).toBe(429);
    expect(r429.headers.get("retry-after")).toBeTruthy();
    const body = (await r429.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("spend_cap_reached");
    expect(body.error.message).toContain("monthly spend cap");
  });

  test("an unreadable policy fails closed (503), never unlimited", async () => {
    const d = deps();
    d.store.policy = async () => {
      throw new Error("db down");
    };
    const r = (await gridGate(d, { token, tokenKind: "key", raw: {} })) as Response;
    expect(r.status).toBe(503);
  });

  test("meters a JSON answer at the posted price and a fallback answer at what was charged", async () => {
    const d = deps();
    await d.store.setPolicy("u1", kid, { monthly_cap_usd: 5 });
    const ctx = (await gridGate(d, { token, tokenKind: "key", raw: {} })) as Exclude<Awaited<ReturnType<typeof gridGate>>, Response | null>;
    const res = gridMeter(d, ctx, { model: "auto" }, new Response(JSON.stringify({ model: "qwen3:8b", usage: { prompt_tokens: 1_000_000, completion_tokens: 500_000 }, choices: [] }), { headers: { "content-type": "application/json" } }));
    expect(res.headers.get("x-c0mpute-key-cap-usd")).toBe("5");
    expect(((await res.json()) as { model: string }).model).toBe("qwen3:8b");
    await tick();
    expect(await d.store.spent(`key:${kid}`)).toBeCloseTo(2); // 1M x $1 + 0.5M x $2
    gridMeter(d, ctx, {}, new Response(JSON.stringify({ model: "claude-haiku-5-5", usage: { prompt_tokens: 5, completion_tokens: 5 }, x_c0mpute_billed: { by: "fallback", provider: "anthropic", charged_usd: 0.5 } }), { headers: { "content-type": "application/json" } }));
    await tick();
    expect(await d.store.spent(`key:${kid}`)).toBeCloseTo(2.5);
    gridMeter(d, ctx, {}, new Response(JSON.stringify({ error: { message: "no" } }), { status: 502, headers: { "content-type": "application/json" } }));
    await tick();
    expect(await d.store.spent(`key:${kid}`)).toBeCloseTo(2.5);
  });

  test("meters a stream as it passes, without changing a byte", async () => {
    const d = deps();
    await d.store.setPolicy("u1", kid, { monthly_cap_usd: 5 });
    const ctx = (await gridGate(d, { token, tokenKind: "key", raw: {} })) as Exclude<Awaited<ReturnType<typeof gridGate>>, Response | null>;
    const sse = 'data: {"model":"qwen3:8b","choices":[{"delta":{"content":"hi"}}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":1000000,"completion_tokens":0}}\n\ndata: [DONE]\n\n';
    const res = gridMeter(d, ctx, { model: "auto" }, new Response(sse, { headers: { "content-type": "text/event-stream" } }));
    expect(await res.text()).toBe(sse);
    await tick();
    const rows = await d.store.usage(`key:${kid}`, "2026-12");
    // A usage chunk with 0 completion tokens (the network sends that) is estimated from what was written.
    expect(rows[0]).toMatchObject({ model: "qwen3:8b", provider: "c0mpute", requests: 1, prompt_tokens: 1_000_000, completion_tokens: 1 });
    expect(rows[0]!.cost_usd).toBeCloseTo(1, 4);
  });

  test("plain messages only; fallback wanted by policy or body, off wins", () => {
    expect(plainMessages([{ role: "system", content: "s" }, { role: "user", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] }])).toEqual([
      { role: "system", content: "s" },
      { role: "user", content: "a\nb" },
    ]);
    expect(plainMessages([{ role: "tool", content: "x" }])).toBeNull();
    expect(plainMessages([{ role: "assistant", content: null, tool_calls: [{}] }])).toBeNull();
    expect(plainMessages([{ role: "user", content: [{ type: "image_url" }] }])).toBeNull();
    const ctx = { keyId: kid, policy: policy({ fallback: "paid" }), org: null };
    expect(wantsPaidFallback(ctx, {})).toBe(true);
    expect(wantsPaidFallback(ctx, { c0mpute_fallback: "off" })).toBe(false);
    expect(wantsPaidFallback(null, { c0mpute_fallback: "paid" })).toBe(true);
    expect(wantsPaidFallback(null, {})).toBe(false);
  });
});

describe("fine-tuned (ft:) models through the Grid gate (DIP 0056)", () => {
  const token = "c0k_fttokenfttokenfttoken";
  const kid = keyIdOf(token);
  const FT = "ft:Qwen/Qwen2.5-0.5B-Instruct:ft_abcdefghijklmnop";
  const answer = { text: "Charge for value.", promptTokens: 12, completionTokens: 5, jobId: "job1", worker: "12D3KooWAbCdEf", costUsd: 0.25 };
  const served = () => {
    const calls: number[] = [];
    const fn = async () => {
      calls.push(1);
      return new Response(JSON.stringify(completionBody(FT, answer)), { headers: { "content-type": "application/json" } });
    };
    return { calls, fn };
  };
  const ask = { model: FT, messages: [{ role: "user", content: "price it?" }] };

  test("an allow-list without ft:* refuses it (403) before any worker is asked", async () => {
    const d = deps();
    await d.store.setPolicy("u1", kid, { allowed_models: ["auto:*", "qwen3*"] });
    const s = served();
    const r = await gatedChat(d, { token, tokenKind: "key", raw: ask }, s.fn);
    expect(r.status).toBe(403);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe("model_not_allowed");
    expect(s.calls).toHaveLength(0);
  });

  test('"ft:*" allows it, and the answer is metered at what it was charged', async () => {
    const d = deps();
    await d.store.setPolicy("u1", kid, { allowed_models: ["ft:*"], monthly_cap_usd: 1 });
    const s = served();
    const r = await gatedChat(d, { token, tokenKind: "key", raw: ask }, s.fn);
    expect(r.status).toBe(200);
    expect(r.headers.get("x-c0mpute-key-cap-usd")).toBe("1");
    expect(((await r.json()) as { choices: Array<{ message: { content: string } }> }).choices[0]!.message.content).toBe("Charge for value.");
    expect(s.calls).toHaveLength(1);
    await tick();
    const rows = await d.store.usage(`key:${kid}`, monthKey(NOW));
    expect(rows).toHaveLength(1);
    // x_c0mpute.cost_usd (what the network charged), not a token estimate at the posted price.
    expect(rows[0]).toMatchObject({ model: FT, provider: "c0mpute", requests: 1, prompt_tokens: 12, completion_tokens: 5 });
    expect(rows[0]!.cost_usd).toBeCloseTo(0.25, 9);
  });

  test("429 once the key's cap is spent; the team cap too", async () => {
    const d = deps();
    await d.store.setPolicy("u1", kid, { allowed_models: ["ft:*"], monthly_cap_usd: 0.25 });
    const s = served();
    expect((await gatedChat(d, { token, tokenKind: "key", raw: ask }, s.fn)).status).toBe(200);
    await tick();
    const r = await gatedChat(d, { token, tokenKind: "key", raw: ask }, s.fn);
    expect(r.status).toBe(429);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe("spend_cap_reached");
    expect(s.calls).toHaveLength(1);
  });

  test("a session or a key with no policy goes straight through, unmetered", async () => {
    const d = deps();
    const s = served();
    expect((await gatedChat(d, { token, tokenKind: "session", raw: ask }, s.fn)).status).toBe(200);
    expect((await gatedChat(d, { token, tokenKind: "key", raw: ask }, s.fn)).status).toBe(200);
    await tick();
    expect(await d.store.usage(`key:${kid}`, monthKey(NOW))).toHaveLength(0);
  });

  test("streams are metered at the charged cost too: token stream, one-chunk fallback, and a failed stream costs 0", async () => {
    const d = deps();
    await d.store.setPolicy("u1", kid, { allowed_models: ["ft:*"] });
    async function* events() {
      yield { type: "delta", text: "Charge " };
      yield { type: "delta", text: "for value." };
      yield { type: "done", ok: true, text: "Charge for value.", tokens: 5, job_id: "job2", worker_peer_id: "12D3KooWAbCdEf" };
    }
    const tokens = streamedSse(FT, events(), async () => ({ ...answer, costUsd: 0.5 }), false);
    const r = await gatedChat(d, { token, tokenKind: "key", raw: { ...ask, stream: true } }, async () => new Response(tokens, { headers: { "content-type": "text/event-stream" } }));
    const text = await r.text();
    expect(text.match(/"content":/g)).toHaveLength(2);
    await tick();
    expect(await d.store.spent(`key:${kid}`)).toBeCloseTo(0.5, 9);
    const whole = completionSse(FT, { ...answer, costUsd: 0.125 }, false);
    await (await gatedChat(d, { token, tokenKind: "key", raw: { ...ask, stream: true } }, async () => new Response(whole, { headers: { "content-type": "text/event-stream" } }))).text();
    await tick();
    expect(await d.store.spent(`key:${kid}`)).toBeCloseTo(0.625, 9);
    async function* broken() {
      yield { type: "delta", text: "Char" };
      yield { type: "error", status: 502, error: "adapter_infer_failed", detail: "worker died" };
    }
    const failed = streamedSse(FT, broken(), async () => answer, false);
    const out = await (await gatedChat(d, { token, tokenKind: "key", raw: { ...ask, stream: true } }, async () => new Response(failed, { headers: { "content-type": "text/event-stream" } }))).text();
    expect(out).toContain("adapter_infer_failed");
    await tick();
    expect(await d.store.spent(`key:${kid}`)).toBeCloseTo(0.625, 9);
  });

  test("/v1/messages passes ft: ids through unmapped (claude-* still maps to auto:*), so the same gate applies", () => {
    expect(toChatCompletions({ model: FT, max_tokens: 8, messages: [{ role: "user", content: "hi" }] }).model).toBe(FT);
    expect(toChatCompletions({ model: "claude-haiku-4-5", max_tokens: 8, messages: [{ role: "user", content: "hi" }] }).model).toBe("auto:fast");
  });
});

describe("paid fallback (c0mpute first, then Claude/OpenAI)", () => {
  const paid = (fail = false) => ({
    name: "anthropic",
    model: "claude-haiku-5-5",
    async generate() {
      if (fail) throw new ProviderError("anthropic", "503", { status: 503 });
      return { text: "paid says hi", model: "claude-haiku-5-5", usage: { inputTokens: 1000, outputTokens: 1000, estimated: false } };
    },
  });
  const textDeps = (c0: () => Promise<{ text: string; model: string; prompt_tokens: number; completion_tokens: number }>, charges: unknown[]): AiTextDeps => ({
    ai: createAiFallback({ env: {}, paid: [paid()], onAttempt: () => {} }),
    c0mpute: c0,
    balance: async () => 10,
    charge: async (_s, b) => {
      charges.push(b);
      return { charged: true, balance_usd: 9 };
    },
    topUpUrl: "https://c0mpute.com/checkout",
  });
  const user = { id: "u1", coinpay_sub: "sub1" };

  test("c0mpute answers: no charge, billed by the network", async () => {
    const charges: unknown[] = [];
    const r = (await paidFallbackChat(textDeps(async () => ({ text: "c0 says hi", model: "qwen3:8b", prompt_tokens: 5, completion_tokens: 3 }), charges), user, { messages: [{ role: "user", content: "hi" }] }, { stream: false }))!;
    const j = (await r.json()) as { choices: { message: { content: string } }[]; x_c0mpute_billed: { by: string } };
    expect(j.choices[0]!.message.content).toBe("c0 says hi");
    expect(j.x_c0mpute_billed.by).toBe("network");
    expect(r.headers.get("x-c0mpute-provider")).toBe("c0mpute");
    expect(charges).toHaveLength(0);
  });

  test("c0mpute fails: Claude answers, charged 1.25x list price before it is handed over, streamed as SSE", async () => {
    const charges: Array<{ cost_usd: number; kind: string }> = [];
    const r = (await paidFallbackChat(
      textDeps(async () => {
        throw new Error("no node");
      }, charges),
      user,
      { messages: [{ role: "user", content: "hi" }], stream: true },
      { stream: true },
    ))!;
    const text = await r.text();
    expect(r.headers.get("content-type")).toContain("event-stream");
    expect(text).toContain("paid says hi");
    expect(text).toContain('"by":"fallback"');
    expect(text.trim().endsWith("data: [DONE]")).toBe(true);
    expect(charges).toHaveLength(1);
    expect(charges[0]!.kind).toBe("ai.fallback");
    // Haiku 5.5: 1000 x $0.1/M + 1000 x $0.5/M = $0.0006, charged 1.25x.
    expect(charges[0]!.cost_usd).toBeCloseTo(0.00075, 8);
    const m = sseMeter("auto");
    m.push(new TextEncoder().encode(text));
    expect(m.result(0)).toMatchObject({ provider: "anthropic", charged_usd: 0.00075 });
  });

  test("tool calls are not plain: the normal path keeps them", async () => {
    const r = await paidFallbackChat(textDeps(async () => ({ text: "x", model: "m", prompt_tokens: 1, completion_tokens: 1 }), []), user, { messages: [{ role: "tool", content: "x" }] }, { stream: false });
    expect(r).toBeNull();
  });
});

describe("service + MCP", () => {
  function svc() {
    const sql = memSql();
    const store = createGridStore(sql, { now: () => NOW });
    const keys: Record<string, Array<{ id: string; label: string; prefix: string; created_at: string; last_used_at: null }>> = { u1: [] };
    let n = 0;
    return createGridService({
      store,
      listKeys: async (u) => keys[u] ?? [],
      createKey: async (u, label) => {
        const key = `c0k_k${++n}xxxxxxxxxxxxxxxx`;
        (keys[u] ??= []).push({ id: keyIdOf(key), label, prefix: key.slice(0, 8), created_at: "", last_used_at: null });
        return key;
      },
      keyIdOf,
      now: () => NOW,
    });
  }

  test("create a capped key in one call, then read, change and clear its policy", async () => {
    const s = svc();
    const k = await s.createKey("u1", { label: "claude code", monthly_cap_usd: 20, allowed_models: ["auto:*"], fallback: "paid" });
    expect(k.key.startsWith("c0k_")).toBe(true);
    expect(k.policy).toMatchObject({ monthly_cap_usd: 20, fallback: "paid" });
    const info = await s.key("u1", k.id);
    expect(info).toMatchObject({ spent_usd: 0, remaining_usd: 20, month: "2026-12", resets_at: "2027-01-01T00:00:00.000Z" });
    await expect(s.key("u2", k.id)).rejects.toMatchObject({ status: 404 });
    await expect(s.setPolicy("u1", k.id, { monthly_cap_usd: "lots" })).rejects.toMatchObject({ status: 400 });
    expect((await s.setPolicy("u1", k.id, { monthly_cap_usd: 50 })).policy?.monthly_cap_usd).toBe(50);
    expect((await s.keys("u1"))[0]!.policy?.allowed_models).toEqual(["auto:*"]);
    expect((await s.clearPolicy("u1", k.id)).ok).toBe(true);
    await expect(s.createKey("u1", { org_id: "org_notmine123" })).rejects.toMatchObject({ status: 403 });
    await expect(s.usage("u1", "bogus")).rejects.toMatchObject({ status: 400 });
    expect((await s.usage("u1", "account")).totals.requests).toBe(0);
  });

  test("a new key with no cap gets the $25 default; null or \"none\" means uncapped; an explicit cap wins", async () => {
    const s = svc();
    const d = await s.createKey("u1", { label: "default" });
    expect(d.policy.monthly_cap_usd).toBe(DEFAULT_GRID_KEY_CAP_USD);
    expect(DEFAULT_GRID_KEY_CAP_USD).toBe(25);
    expect(d.default_cap).toBe(true);
    expect(d.note).toContain("Monthly cap $25");
    expect((await s.key("u1", d.id)).remaining_usd).toBe(25);
    const n = await s.createKey("u1", { label: "uncapped", monthly_cap_usd: null });
    expect(n.policy.monthly_cap_usd).toBeNull();
    expect(n.default_cap).toBe(false);
    expect((await s.createKey("u1", { monthly_cap_usd: "none" })).policy.monthly_cap_usd).toBeNull();
    expect((await s.createKey("u1", { monthly_cap_usd: 7, fallback: "paid" })).policy).toMatchObject({ monthly_cap_usd: 7, fallback: "paid" });
    // Other fields alone still get the default cap.
    expect((await s.createKey("u1", { allowed_models: ["auto:*"] })).policy).toMatchObject({ monthly_cap_usd: 25, allowed_models: ["auto:*"] });
    await expect(s.createKey("u1", { monthly_cap_usd: "lots" })).rejects.toMatchObject({ status: 400 });
    // Keys with no policy (legacy) stay unlimited: nothing is written for them.
    expect(parsePolicyPatch({ monthly_cap_usd: "none" })).toEqual({ monthly_cap_usd: null });
  });

  test("MCP tools: listed with schemas, and they talk", async () => {
    for (const t of GRID_TOOLS) {
      expect(t.name.startsWith("grid_")).toBe(true);
      expect(t.inputSchema.type).toBe("object");
    }
    const s = svc();
    const created = await gridTool("grid_key_create", { label: "agent", monthly_cap_usd: 3 }, "u1", s);
    expect(created.isError).toBeUndefined();
    expect(created.text).toContain("ANTHROPIC_BASE_URL=https://c0mpute.com");
    const list = await gridTool("grid_keys", {}, "u1", s);
    expect(list.text).toContain("cap $3.00");
    const org = await gridTool("grid_org_create", { name: "team", monthly_cap_usd: 100 }, "u1", s);
    expect(org.text).toContain("team org_");
    const bad = await gridTool("grid_key_policy", { id: "0000000000000000", monthly_cap_usd: 1 }, "u1", s);
    expect(bad.isError).toBe(true);
    expect((await gridTool("grid_usage", {}, "u1", s)).text).toContain("account 2026-12: 0 calls");
  });
});
