import { describe, expect, test } from "bun:test";
import { infernetRouteHeaders, routeJson, streamChatText, type Upstream } from "./completions";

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
    expect(r).toEqual({ text: "Passkeys win.", model: "m-9b" });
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
