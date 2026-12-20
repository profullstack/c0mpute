import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { Router, buildProfiles, MemoryStore, type Snapshot } from "@/lib/router";
import { completionJson, failoverStream, pinRoutedChain, pinRoutedModel, routeRequest, routedChat, routedStream, sqlStatsStore, teeForLearning } from "./routed";
import type { Sql } from "./store";

const pool = buildProfiles(["qwen2.5:0.5b", "qwen2.5:7b", "qwen3:4b", "qwen2.5-coder:7b"]);

function sqliteSql(): Sql {
  const db = new Database(":memory:");
  return {
    async all(q, p = []) {
      return db.query(q).all(...(p as never[])) as Record<string, unknown>[];
    },
    async run(q, p = []) {
      db.query(q).run(...(p as never[]));
    },
  };
}

const sseOf = (parts: string[]) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      const e = new TextEncoder();
      for (const p of parts) c.enqueue(e.encode(p));
      c.close();
    },
  });

describe("routeRequest", () => {
  test("auto, aliases and absent model route; named models do not", () => {
    expect(routeRequest({ model: "auto" })?.effort).toBe("standard");
    expect(routeRequest({})?.effort).toBe("standard");
    expect(routeRequest({ model: "auto:max" })?.effort).toBe("max");
    expect(routeRequest({ model: "qwen2.5:7b" })).toBeNull();
    const r = routeRequest({ model: "auto", router: { effort: "high", max_cost_usd: 0.01, max_latency_ms: 999_999 } });
    expect(r).toEqual({ effort: "high", maxCostUsd: 0.01, maxLatencyMs: 290_000 });
  });
});

describe("persistence", () => {
  test("stats survive a round trip through SQL", async () => {
    const store = sqlStatsStore(sqliteSql());
    expect(await store.load()).toBeNull();
    const snap: Snapshot = { v: 1, quality: { "m\u0001code": { ok: 3, fail: 1 } }, health: {} };
    await store.save(snap);
    await store.save({ ...snap, quality: { "m\u0001code": { ok: 4, fail: 1 } } });
    expect((await store.load())?.quality["m\u0001code"].ok).toBe(4);
  });
});

describe("responses", () => {
  test("a streamed reply passes through untouched and still teaches the router", async () => {
    const parts = [
      'data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"lo there"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    ];
    let seen = "";
    const out = await new Response(teeForLearning(sseOf(parts), (t) => (seen = t))).text();
    expect(out).toBe(parts.join(""));
    expect(seen).toBe("Hello there");
  });

  test("a routed SSE stream ends with the receipt and [DONE]", async () => {
    const r = new Router({ call: async () => ({ text: "Paris is the capital of France." }), models: async () => pool });
    const work = r.run([{ role: "user", content: "Capital of France?" }], { effort: "standard" });
    const body = await new Response(routedStream(work)).text();
    expect(body).toContain("Paris");
    expect(body).toContain("x_c0mpute_route");
    expect(body.trim().endsWith("data: [DONE]")).toBe(true);
  });

  test("JSON completions carry usage and the receipt", async () => {
    const r = new Router({ call: async () => ({ text: "hi", inTokens: 5, outTokens: 2 }), models: async () => pool });
    const { text, model, receipt } = await r.run([{ role: "user", content: "hi" }], { effort: "fast" });
    const j = completionJson(text, model, receipt);
    expect(j.choices[0].message.content).toBe("hi");
    expect(j.usage.total_tokens).toBe(7);
    expect(j.x_c0mpute_route.final.model).toBe(model);
  });

  test("routedChat: standard + stream goes straight through on the planned model", async () => {
    const r = new Router({ call: async () => ({ text: "x" }), models: async () => pool, store: new MemoryStore() });
    const seen: string[] = [];
    const upstream = async (_path: string, init?: RequestInit) => {
      seen.push(JSON.parse(String(init?.body)).model);
      return new Response(sseOf(['data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n']), { headers: { "content-type": "text/event-stream" } });
    };
    const res = await routedChat({ router: r, upstream, req: { messages: [{ role: "user", content: "hello" }], stream: true }, route: { effort: "standard" } });
    expect(res.headers.get("x-c0mpute-route")).toContain("pattern=single");
    expect(await res.text()).toContain("ok");
    expect(seen.length).toBe(1);
    expect(seen[0]).toBeTruthy();
  });
});

describe("failoverStream (2026-11-30: streamed auto failed on a busy model)", () => {
  const sse = (parts: string[]) => new Response(sseOf(parts), { headers: { "content-type": "text/event-stream" } });
  const busy = () => sse([": status queued\n\n", 'data: {"error":{"message":"Network is busy. Run a node or wait.","code":502}}\n\n', "data: [DONE]\n\n"]);
  const ok = (t: string) => sse([": status\n\n", `data: {"choices":[{"delta":{"content":"${t}"},"finish_reason":null}]}\n\n`, 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n', "data: [DONE]\n\n"]);

  test("an error before the first token hands over to the next model", async () => {
    const failed: string[] = [];
    let learned = "";
    const out = await new Response(
      failoverStream(["a", "b", "c"], busy(), async (m) => (m === "b" ? new Response("x", { status: 502 }) : ok("hi from " + m)), {
        failed: (m) => failed.push(m),
        done: (m, t) => (learned = `${m}:${t}`),
      }),
    ).text();
    expect(failed).toEqual(["a", "b"]);
    expect(learned).toBe("c:hi from c");
    expect(out).toContain("hi from c");
    expect(out).not.toContain("Network is busy");
    expect(out).toContain(": status");
  });

  test("the last model's error is passed to the client", async () => {
    const out = await new Response(failoverStream(["a"], busy(), async () => busy(), { failed: () => {}, done: () => {} })).text();
    expect(out).toContain("Network is busy");
  });

  test("a healthy first model streams straight through", async () => {
    const out = await new Response(failoverStream(["a", "b"], ok("yo"), async () => busy(), { failed: () => {}, done: () => {} })).text();
    expect(out).toContain('"content":"yo"');
    expect(out).toContain("[DONE]");
  });
});

describe("failoverStream first-data deadline", () => {
  test("a model that only sends keepalives is replaced", async () => {
    const silent = new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode(": status queued\n\n"));
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
    const okRes = new Response(sseOf(['data: {"choices":[{"delta":{"content":"hey"},"finish_reason":null}]}\n\n', "data: [DONE]\n\n"]), { headers: { "content-type": "text/event-stream" } });
    const failed: string[] = [];
    const out = await new Response(failoverStream(["slow", "fast"], silent, async () => okRes, { failed: (m) => failed.push(m), done: () => {} }, 50)).text();
    expect(failed).toEqual(["slow"]);
    expect(out).toContain('"content":"hey"');
  });
});

describe("pinRoutedModel (plugin turns, 2026-11-30)", () => {
  const router = new Router({ call: async (m) => ({ text: "hi", model: m }), models: async () => pool });
  const req = { messages: [{ role: "user" as const, content: "hello" }] };

  test("auto gets the router's pick instead of going out model-less", async () => {
    for (const model of [undefined, "auto", "auto:high"]) {
      const out = await pinRoutedModel(router, req, model === undefined ? {} : { model });
      expect(typeof out.model).toBe("string");
      expect(pool.map((m) => m.id)).toContain(out.model as string);
    }
  });

  test("a named model, or no router, is left alone", async () => {
    expect((await pinRoutedModel(router, { ...req, model: "qwen3:4b" }, { model: "qwen3:4b" })).model).toBe("qwen3:4b");
    expect((await pinRoutedModel(null, req, { model: "auto" })).model).toBeUndefined();
  });
});

describe("pinRoutedChain (plugin turns get fallbacks, 2026-12-20)", () => {
  const req = { messages: [{ role: "user" as const, content: "hello" }] };

  test("auto: the pick, its fallbacks, and a slow model sits out the next turn", async () => {
    const router = new Router({ call: async (m) => ({ text: "hi", model: m }), models: async () => pool });
    const pin = await pinRoutedChain(router, req, { model: "auto" });
    const first = pin.req.model as string;
    expect(pin.fallbacks.length).toBeGreaterThan(0);
    expect(pin.fallbacks).not.toContain(first);
    pin.failed(first, 30_000, true);
    const again = await pinRoutedChain(router, req, { model: "auto" });
    expect(again.req.model).not.toBe(first);
    expect(again.fallbacks).not.toContain(first);
  });

  test("a named model has no fallbacks", async () => {
    const router = new Router({ call: async (m) => ({ text: "hi", model: m }), models: async () => pool });
    const pin = await pinRoutedChain(router, { ...req, model: "qwen3:4b" }, { model: "qwen3:4b" });
    expect(pin.req.model).toBe("qwen3:4b");
    expect(pin.fallbacks).toEqual([]);
  });
});
