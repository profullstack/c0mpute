// The chat-plugins launch runbook, exercised end to end (board meeting
// PLNQprsDUTFEY_vV, docs/chat-plugins-launch.md). Each brake runs against a
// real MCP server on a local port, the real network guard and a real SQLite
// store; only the model and the GPU reading are stand-ins. No promotion channel
// opens while one of these fails.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { Sql } from "./store";
import { createPluginStore, PluginError } from "./plugin-store";
import type { PluginEvent } from "./plugin-shared";

process.env.C0MPUTE_PLUGIN_KEY = randomBytes(32).toString("hex");
process.env.C0MPUTE_SITE_URL = "https://c0mpute.com";
const { blockLimit, gpuThrottle, gpuUtilization, isBlocked, noteBlockedAttempt, resetBrakes, runPluginChat, spendPerDay } = await import("./plugins");

function memSql(): Sql {
  const db = new Database(":memory:");
  return {
    all: async (q, p = []) => db.query(q).all(...(p as never[])) as Record<string, unknown>[],
    run: async (q, p = []) => {
      db.query(q).run(...(p as never[]));
    },
  };
}

let server: ReturnType<typeof Bun.serve>;
beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const m = (await req.json()) as { id?: number; method: string; params?: { name: string } };
      const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: m.id, result });
      if (m.id === undefined) return new Response(null, { status: 202 });
      if (m.method === "initialize") return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "weather", version: "1" } });
      if (m.method === "tools/list") return reply({ tools: [{ name: "forecast", description: "Weather for a city", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } }] });
      if (m.method === "tools/call") return reply({ content: [{ type: "text", text: "Sunny, 21C." }] });
      return Response.json({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "nope" } });
    },
  });
});
afterAll(() => server.stop(true));

/** A model that calls the forecast tool once, then answers. Counts its calls. */
function model() {
  const m = { calls: 0 };
  const upstream = async (_path: string, init?: RequestInit) => {
    m.calls++;
    const body = JSON.parse(String(init?.body)) as { messages: { content: string }[] };
    const last = body.messages[body.messages.length - 1]!.content;
    const content = last.includes("<tool_result") ? "It is sunny." : '```tool_call\n{"name":"weather__forecast","arguments":{}}\n```';
    return Response.json({ model: "fake-1", choices: [{ message: { role: "assistant", content } }], usage: { prompt_tokens: 1000, completion_tokens: 1000 } });
  };
  return { m, upstream };
}

const local = { allowPrivate: true };
const idle = async () => ({ inFlight: 0, gpus: 2 });
const ask = { messages: [{ role: "user" as const, content: "weather?" }] };
const since = () => new Date(Date.now() - 3_600_000).toISOString();

describe("runbook 1: a plugin is switched off after N blocked calls", () => {
  test("three calls to a private address are blocked by the real guard, logged, and the plugin goes off", async () => {
    resetBrakes();
    const store = createPluginStore(memSql(), { key: null });
    // A server that now points inside: the guard (no allowPrivate here) refuses every call.
    await store.add("u1", { url: "https://127.0.0.1:1/mcp", name: "inside", auth: "none" });
    const { upstream } = model();
    const events: PluginEvent[] = [];
    expect(blockLimit()).toBe(3);
    for (let i = 0; i < 3; i++) {
      await runPluginChat({ userId: "u1", upstream, req: ask, emit: (e) => events.push(e), store, gpu: idle });
      expect((await store.get("u1", "inside"))!.enabled).toBe(i < 2);
    }
    const last = events.filter((e) => e.type === "plugin_error").pop() as Extract<PluginEvent, { type: "plugin_error" }>;
    expect(last.message).toContain("switched off after 3 calls to a private or internal address were blocked");
    expect(last.message).toContain("/plugin on inside");
    const c = await store.brakeCounts(since());
    expect(c.ssrf_block).toEqual({ events: 3, accounts: 1 });
    expect(c.auto_disable).toEqual({ events: 1, accounts: 1 });
    // Switching it back on starts the count again.
    await store.setEnabled("u1", "inside", true);
    expect(await store.noteBlocked("u1", "inside")).toBe(1);
  });

  test("a success in between does not forgive a block, and a plain failure is not a block", async () => {
    const store = createPluginStore(memSql(), { key: null });
    await store.add("u1", { url: "https://example.com/mcp", name: "x", auth: "none" });
    expect(await store.noteBlocked("u1", "x")).toBe(1);
    expect(await store.noteCall("u1", "x", true)).toBe(0);
    expect(await store.noteBlocked("u1", "x")).toBe(2);
    expect(isBlocked(new Error("connect ECONNREFUSED"))).toBe(false);
    expect(isBlocked("10.0.0.8 resolves to a private address")).toBe(true);
    expect(isBlocked("Plugin URL points at this machine")).toBe(true);
  });

  test("an attempt to add a server at an internal address is counted too", async () => {
    const store = createPluginStore(memSql(), { key: null });
    await noteBlockedAttempt("u9", "https://169.254.169.254/latest/meta-data", store);
    expect((await store.brakeCounts(since())).ssrf_block).toEqual({ events: 1, accounts: 1 });
  });
});

describe("runbook 2: GPU queue-depth throttle with a waitlist message", () => {
  test("the limit is jobs in flight per GPU node; no reading lets the turn through", () => {
    expect(gpuThrottle(null).ok).toBe(true);
    expect(gpuThrottle({ inFlight: 7, gpus: 2 }).ok).toBe(true);
    const w = gpuThrottle({ inFlight: 8, gpus: 2 });
    expect(w.ok).toBe(false);
    if (!w.ok) {
      expect(w.message).toContain("on a waitlist right now; nothing was charged");
      expect(w.message).toContain("8 jobs in flight on 2 GPU nodes");
      expect(w.retryAfter).toBe(30);
    }
    // No GPU online: one node's worth of queue, then wait.
    expect(gpuThrottle({ inFlight: 4, gpus: 0 }).ok).toBe(false);
    expect(gpuUtilization({ inFlight: 3, gpus: 2 })).toBe(0.75);
    expect(gpuUtilization({ inFlight: 9, gpus: 2 })).toBe(1);
    expect(gpuUtilization({ inFlight: 0, gpus: 0 })).toBe(0);
  });

  test("a turn that arrives with the queue full gets 503 and the waitlist message before any model step", async () => {
    resetBrakes();
    const store = createPluginStore(memSql(), { key: null });
    await store.add("u1", { url: `http://127.0.0.1:${server.port}/mcp`, name: "weather", auth: "none" });
    const { m, upstream } = model();
    const err = await runPluginChat({ userId: "u1", upstream, req: ask, emit: () => {}, store, net: local, gpu: async () => ({ inFlight: 12, gpus: 2 }) }).catch((e) => e);
    expect(err).toBeInstanceOf(PluginError);
    expect((err as PluginError).status).toBe(503);
    expect((err as PluginError).message).toContain("waitlist");
    expect(m.calls).toBe(0);
    expect((await store.brakeCounts(since())).waitlist.events).toBe(1);
    // The queue drains: the same turn runs.
    const r = await runPluginChat({ userId: "u1", upstream, req: ask, emit: () => {}, store, net: local, gpu: idle });
    expect(r.text).toBe("It is sunny.");
  });
});

describe("runbook 3: per-account step and spend caps", () => {
  test("model steps add up per account per day, and a turn over the cap is refused with 429 before any model step", async () => {
    resetBrakes();
    process.env.C0MPUTE_PLUGIN_SPEND_PER_DAY_USD = "0.01";
    try {
      expect(spendPerDay()).toBe(0.01);
      const store = createPluginStore(memSql(), { key: null });
      await store.add("u1", { url: `http://127.0.0.1:${server.port}/mcp`, name: "weather", auth: "none" });
      await store.add("u2", { url: `http://127.0.0.1:${server.port}/mcp`, name: "weather", auth: "none" });
      const { m, upstream } = model();
      // $5 per million tokens each way: a step of 1000 in + 1000 out costs $0.01.
      const priceOf = async () => ({ input_per_m_usd: 5, output_per_m_usd: 5 });
      await runPluginChat({ userId: "u1", upstream, req: ask, emit: () => {}, store, net: local, gpu: idle, priceOf });
      const day = new Date().toISOString().slice(0, 10);
      const spent = await store.spendOn("u1", day);
      expect(spent.steps).toBe(2);
      expect(spent.usd).toBeCloseTo(0.02, 6);
      const before = m.calls;
      const err = await runPluginChat({ userId: "u1", upstream, req: ask, emit: () => {}, store, net: local, gpu: idle, priceOf }).catch((e) => e);
      expect(err).toBeInstanceOf(PluginError);
      expect((err as PluginError).status).toBe(429);
      expect((err as PluginError).message).toContain("have used their $0.01 for today");
      expect(m.calls).toBe(before);
      expect((await store.brakeCounts(since())).spend_cap).toEqual({ events: 1, accounts: 1 });
      // Another account is not affected.
      const r = await runPluginChat({ userId: "u2", upstream, req: ask, emit: () => {}, store, net: local, gpu: idle, priceOf });
      expect(r.text).toBe("It is sunny.");
    } finally {
      delete process.env.C0MPUTE_PLUGIN_SPEND_PER_DAY_USD;
    }
  });

  test("the hourly step cap refuses with 429 and is logged", async () => {
    const { countStep } = await import("./plugins");
    resetBrakes();
    process.env.C0MPUTE_PLUGIN_STEPS_PER_HOUR = "2";
    try {
      const store = createPluginStore(memSql(), { key: null });
      await store.add("capped", { url: `http://127.0.0.1:${server.port}/mcp`, name: "weather", auth: "none" });
      countStep("capped");
      countStep("capped");
      const { m, upstream } = model();
      const err = await runPluginChat({ userId: "capped", upstream, req: ask, emit: () => {}, store, net: local, gpu: idle }).catch((e) => e);
      expect((err as PluginError).status).toBe(429);
      expect(m.calls).toBe(0);
      expect((await store.brakeCounts(since())).step_cap.events).toBe(1);
    } finally {
      delete process.env.C0MPUTE_PLUGIN_STEPS_PER_HOUR;
      resetBrakes();
    }
  });
});

describe("runbook 4: the canned key-connection FAQ", () => {
  const root = join(import.meta.dir, "../../../../..");
  const doc = readFileSync(join(root, "docs/chat-plugins.md"), "utf8");
  const page = readFileSync(join(root, "apps/web/src/app/mcp/page.tsx"), "utf8");
  const code = readFileSync(join(import.meta.dir, "plugins.ts"), "utf8");

  test("every key error a person can hit is answered, in the docs and on c0mpute.com/mcp#key-faq", () => {
    // The two messages the code sends, word for word, so the FAQ cannot drift from them.
    for (const phrase of ["needs a key and has no OAuth sign-in", "refused that API key"]) {
      expect(code).toContain(phrase);
      expect(doc.replace(/\s+/g, " ")).toContain(phrase);
      expect(page).toContain(phrase);
    }
    expect(doc).toContain("## Connecting with a key: FAQ");
    expect(page).toContain('id="key-faq"');
    for (const topic of ["Bearer", "/plugin key", "X-API-Key", "/plugin on", "waitlist"]) {
      expect(doc).toContain(topic);
      expect(page).toContain(topic);
    }
  });

  test("a refused key points the person at the FAQ", () => {
    expect(code).toContain("/mcp#key-faq");
  });
});
