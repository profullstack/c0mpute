import { describe, expect, test } from "bun:test";
import { infernetRouteHeaders, LongEtaError, quotedEtaSec, routeJson, SlowNodeError, streamChatText, streamChatTextChain, type Upstream } from "./completions";

const enc = new TextEncoder();

/** An SSE upstream that sends `parts` with `gapMs` between them. */
function sseUpstream(parts: string[], gapMs = 0): Upstream {
  return async (_path, init) => {
    const signal = init?.signal;
    const body = new ReadableStream<Uint8Array>({
      async start(ctrl) {
        for (const p of parts) {
          if (gapMs) await new Promise((r) => setTimeout(r, gapMs));
          if (signal?.aborted) return ctrl.error(signal.reason);
          ctrl.enqueue(enc.encode(p));
        }
        ctrl.close();
      },
    });
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  };
}

const chunk = (content: string) => `data: ${JSON.stringify({ model: "m-9b", choices: [{ delta: { content } }] })}\n\n`;

describe("streamChatText", () => {
  test("collects the text and passes the network's status lines through", async () => {
    const seen: string[] = [];
    const up = sseUpstream([`: status ${JSON.stringify({ message: "queued: 1 ahead" })}\n\n`, chunk("Pass"), chunk("keys "), chunk("win."), "data: [DONE]\n\n"]);
    const r = await streamChatText(up, { messages: [{ role: "user", content: "2FA vs passkeys?" }] }, { onStatus: (m) => seen.push(m) });
    expect(r).toMatchObject({ text: "Passkeys win.", model: "m-9b" });
    expect(seen[0]).toBe("queued: 1 ahead");
    expect(seen.some((s) => s.startsWith("a node is writing"))).toBe(true);
  });

  test("Infernet's route lines reach onRoute as one-line JSON; junk is dropped", async () => {
    const routes: string[] = [];
    const info = { v: 1, route: "c0mpute", worker: "12D3KooWDoacXZDg9aUaxVbAqxqgDjK5cGiTbjM1nir3YSxTG5NF" };
    const up = sseUpstream([`: route ${JSON.stringify(info)}\n\n`, ": route not-json\n\n", ": route [1,2]\n\n", chunk("hi"), "data: [DONE]\n\n"]);
    const r = await streamChatText(up, { messages: [{ role: "user", content: "x" }] }, { onRoute: (j) => routes.push(j) });
    expect(r.text).toBe("hi");
    expect(routes).toEqual([JSON.stringify(info)]);
    expect(routeJson(`  ${JSON.stringify(info)} `)).toBe(JSON.stringify(info));
    expect(routeJson("x".repeat(20_000))).toBe(null);
  });

  test("only Infernet's route headers are passed on", () => {
    const h = new Headers({ "x-infernet-route": "daemon", "x-infernet-provider": "p-1", "set-cookie": "a=b", "x-infernet-route-info": "{}" });
    expect(infernetRouteHeaders(h)).toEqual({ "x-infernet-route": "daemon", "x-infernet-provider": "p-1", "x-infernet-route-info": "{}" });
  });

  test("a slow node that keeps writing is not cut off (no total ceiling)", async () => {
    const parts = Array.from({ length: 8 }, (_, i) => chunk(`${i}`));
    const r = await streamChatText(sseUpstream([...parts, "data: [DONE]\n\n"], 20), { messages: [{ role: "user", content: "x" }] }, { idleMs: 60, firstByteMs: 60 });
    expect(r.text).toBe("01234567");
  });

  test("a node that goes quiet fails with a clear idle message", async () => {
    const up = sseUpstream([chunk("a"), chunk("b")], 120);
    await expect(streamChatText(up, { messages: [{ role: "user", content: "x" }] }, { idleMs: 50, firstByteMs: 200 })).rejects.toThrow(/stopped answering/);
  });

  test("status lines while queued do not start the idle clock", async () => {
    const st = (m: string) => `: status ${JSON.stringify({ message: m })}\n\n`;
    // Queued: two statuses, then a silent wait longer than idleMs before the first token.
    const up: Upstream = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          async start(ctrl) {
            ctrl.enqueue(enc.encode(st("waiting for a free slot (try 1 of 3)")));
            await new Promise((r) => setTimeout(r, 30));
            ctrl.enqueue(enc.encode(st("waiting for a free slot (try 3 of 3)")));
            await new Promise((r) => setTimeout(r, 150));
            ctrl.enqueue(enc.encode(chunk("ok")));
            ctrl.enqueue(enc.encode("data: [DONE]\n\n"));
            ctrl.close();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    const r = await streamChatText(up, { messages: [{ role: "user", content: "x" }] }, { idleMs: 60, firstByteMs: 1000 });
    expect(r.text).toBe("ok");
  });

  test("no first token within the queue budget fails as busy, not as a dead node", async () => {
    const up = sseUpstream([`: status ${JSON.stringify({ message: "queued" })}\n\n`, chunk("late")], 120);
    await expect(streamChatText(up, { messages: [{ role: "user", content: "x" }] }, { idleMs: 1000, firstByteMs: 80 })).rejects.toThrow(/network is busy/);
  });

  test("an upstream error chunk becomes the error", async () => {
    const up = sseUpstream([`data: ${JSON.stringify({ error: { message: "no provider" } })}\n\n`]);
    await expect(streamChatText(up, { messages: [{ role: "user", content: "x" }] })).rejects.toThrow("no provider");
  });

  test("a JSON answer (no SSE) still works", async () => {
    const up: Upstream = async () => Response.json({ model: "j", choices: [{ message: { content: "hi" } }] });
    expect(await streamChatText(up, { messages: [{ role: "user", content: "x" }] })).toEqual({ text: "hi", model: "j" });
  });
});

describe("a node that writes too slowly (2026-12-20: 12 minutes on a 0.05 tok/s node)", () => {
  const ask = { messages: [{ role: "user" as const, content: "x" }] };
  // One token, then keepalives: the idle timer is re-armed by every byte, so only the pace check ends it.
  const crawl = () => sseUpstream([chunk("a"), ...Array.from({ length: 40 }, () => ": ping\n\n"), chunk("b"), "data: [DONE]\n\n"], 20);

  test("streamChatText gives up once the pace is under the floor", async () => {
    const e = await streamChatText(crawl(), ask, { idleMs: 5000, firstByteMs: 5000, minTokensPerSec: 50, slowAfterMs: 100 }).catch((x) => x);
    expect(e).toBeInstanceOf(SlowNodeError);
    expect((e as DOMException).name).toBe("TimeoutError");
  });

  test("with no floor set the slow answer is kept", async () => {
    const r = await streamChatText(crawl(), ask, { idleMs: 5000, firstByteMs: 5000 });
    expect(r.text).toBe("ab");
  });

  test("a fast node is not cut off", async () => {
    const parts = Array.from({ length: 30 }, (_, i) => chunk(`t${i} `));
    const r = await streamChatText(sseUpstream([...parts, "data: [DONE]\n\n"], 10), ask, { minTokensPerSec: 2, slowAfterMs: 100 });
    expect(r.text.startsWith("t0 t1 ")).toBe(true);
  });

  test("the chain moves to the next model and reports the slow one", async () => {
    const asked: string[] = [];
    const up: Upstream = (path, init) => {
      const model = JSON.parse(String(init?.body)).model as string;
      asked.push(model);
      return model === "slow" ? crawl()(path, init) : sseUpstream([chunk("fast answer"), "data: [DONE]\n\n"])(path, init);
    };
    const failed: [string, boolean][] = [];
    const notes: string[] = [];
    const r = await streamChatTextChain(up, ask, ["slow", "quick"], { minTokensPerSec: 50, slowAfterMs: 100, onFailed: (m, _ms, slow) => failed.push([m, slow]), onStatus: (m) => notes.push(m) });
    expect(r.text).toBe("fast answer");
    expect(asked).toEqual(["slow", "quick"]);
    expect(failed).toEqual([["slow", true]]);
    expect(notes.some((n) => /too slow/.test(n))).toBe(true);
  });

  test("a model with no first token in time is skipped", async () => {
    const up: Upstream = (path, init) => {
      const model = JSON.parse(String(init?.body)).model as string;
      const silent = sseUpstream([...Array.from({ length: 10 }, () => ": ping\n\n"), chunk("late"), "data: [DONE]\n\n"], 20);
      return model === "a" ? silent(path, init) : sseUpstream([chunk("from b"), "data: [DONE]\n\n"])(path, init);
    };
    const failed: string[] = [];
    const r = await streamChatTextChain(up, ask, ["a", "b"], { firstByteMs: 60, onFailed: (m) => failed.push(m) });
    expect(failed).toEqual(["a"]);
    expect(r.text).toBe("from b");
  });

  test("a model that needs a balance (HTTP 402) gives way to the next; a bad request (400) does not", async () => {
    const asked: string[] = [];
    const up: Upstream = async (path, init) => {
      const model = JSON.parse(String(init?.body)).model as string;
      asked.push(model);
      if (model === "paid") return new Response(JSON.stringify({ error: { message: "balance is empty" } }), { status: 402, headers: { "content-type": "application/json" } });
      if (model === "bad") return new Response(JSON.stringify({ error: { message: "messages is required" } }), { status: 400, headers: { "content-type": "application/json" } });
      return sseUpstream([chunk("free answer"), "data: [DONE]\n\n"])(path, init);
    };
    expect((await streamChatTextChain(up, ask, ["paid", "free"])).text).toBe("free answer");
    await expect(streamChatTextChain(up, ask, ["paid", "paid2"].map((m) => (m === "paid2" ? "paid" : m)).concat("paid"))).rejects.toThrow(/balance is empty/);
    asked.length = 0;
    await expect(streamChatTextChain(up, ask, ["bad", "free"])).rejects.toThrow(/messages is required/);
    expect(asked).toEqual(["bad"]);
  });

  test("one model: plain streamChatText", async () => {
    const r = await streamChatTextChain(sseUpstream([chunk("hi"), "data: [DONE]\n\n"]), ask, ["only"]);
    expect(r.text).toBe("hi");
  });
});

describe("genMs: the writing time without the queue", () => {
  test("a streamed answer reports first token to last", async () => {
    const parts = [": status {\"message\":\"waiting\"}\n\n", ": ping\n\n", ": ping\n\n", chunk("a"), chunk("b"), chunk("c"), "data: [DONE]\n\n"];
    const t0 = Date.now();
    const r = await streamChatText(sseUpstream(parts, 30), { messages: [{ role: "user", content: "x" }] });
    const total = Date.now() - t0;
    expect(r.text).toBe("abc");
    expect(r.genMs).toBeGreaterThanOrEqual(50);
    expect(r.genMs!).toBeLessThan(total - 60);
  });
});

describe("a node that quotes a long run (2026-12-21: \"running on a node (about 64 s)\")", () => {
  const ask = { messages: [{ role: "user" as const, content: "x" }] };
  const quoting = (secs: string) => sseUpstream([`: status ${JSON.stringify({ message: `running on a node (about ${secs})` })}\n\n`, ...Array.from({ length: 20 }, () => ": ping\n\n"), chunk("slow answer"), "data: [DONE]\n\n"], 15);

  test("the quote is read in seconds, clock and minutes forms", () => {
    expect(quotedEtaSec("running on a node (about 64 s)")).toBe(64);
    expect(quotedEtaSec("running on a node (about 0:38 left)")).toBe(38);
    expect(quotedEtaSec("running on a node (about 2 min)")).toBe(120);
    expect(quotedEtaSec("waiting for a free inference slot (position 1 of 1)")).toBeNull();
    expect(quotedEtaSec("a node is writing… 12 tokens")).toBeNull();
  });

  test("with a limit set the call ends at once; without one it waits", async () => {
    const t0 = Date.now();
    const e = await streamChatText(quoting("64 s"), ask, { maxEtaSec: 25 }).catch((x) => x);
    expect(e).toBeInstanceOf(LongEtaError);
    expect(Date.now() - t0).toBeLessThan(200);
    expect((await streamChatText(quoting("64 s"), ask)).text).toBe("slow answer");
    expect((await streamChatText(quoting("12 s"), ask, { maxEtaSec: 25 })).text).toBe("slow answer");
  });

  test("the chain moves on at once and reports the quoted time as the wait", async () => {
    const up: Upstream = (path, init) => (JSON.parse(String(init?.body)).model === "queued" ? quoting("64 s")(path, init) : sseUpstream([chunk("quick"), "data: [DONE]\n\n"])(path, init));
    const failed: [string, number, boolean][] = [];
    const notes: string[] = [];
    const t0 = Date.now();
    const r = await streamChatTextChain(up, ask, ["queued", "warm"], { onFailed: (m, ms, slow) => failed.push([m, ms, slow]), onStatus: (m) => notes.push(m) });
    expect(r.text).toBe("quick");
    expect(Date.now() - t0).toBeLessThan(300);
    expect(failed).toEqual([["queued", 64_000, false]]);
    expect(notes.some((n) => /about 64 s; asking a faster one/.test(n))).toBe(true);
    // The last model in the list is waited for, whatever it quotes.
    expect((await streamChatTextChain(up, ask, ["queued"])).text).toBe("slow answer");
    expect((await streamChatTextChain((p, i) => quoting("64 s")(p, i), ask, ["a", "b"])).text).toBe("slow answer");
  });
});
