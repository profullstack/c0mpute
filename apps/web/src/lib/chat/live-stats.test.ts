import { describe, expect, test } from "bun:test";
import { StatsTracker, etaFromStatus, statsSummary, withLiveStats, withStatsStream } from "./live-stats";

const enc = new TextEncoder();
const sse = (parts: string[]) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      for (const p of parts) c.enqueue(enc.encode(p));
      c.close();
    },
  });

describe("live stats", () => {
  test("eta from the network's status text", () => {
    expect(etaFromStatus("running on a node (about 211 s)")).toBe(211_000);
    expect(etaFromStatus("queued (about 2 min)")).toBe(120_000);
    expect(etaFromStatus("queued")).toBeNull();
  });

  test("tracker: queued with a countdown, then writing with tokens and speed", () => {
    let now = 1000;
    const t = new StatsTracker(1000, () => now);
    now = 2000;
    t.line(': status {"message":"running on a node (about 10 s)"}');
    now = 5000;
    expect(t.snapshot()).toMatchObject({ phase: "queued", eta_ms: 7000, tokens_out: 0, elapsed_ms: 4000 });
    t.line('data: {"model":"qwen2.5-coder:7b","choices":[{"delta":{"content":"Hello there, friend!!!!!"}}]}');
    now = 7000;
    const s = t.snapshot();
    expect(s).toMatchObject({ phase: "writing", tokens_out: 6, ttft_ms: 4000, model: "qwen2.5-coder:7b", estimated: true, tokens_per_s: 3 });
    t.line('data: {"choices":[],"usage":{"prompt_tokens":9,"completion_tokens":7}}');
    expect(t.snapshot(true)).toMatchObject({ phase: "done", tokens_out: 7, tokens_in: 9, estimated: false });
    expect(statsSummary(t.snapshot(true))).toContain("7 tokens");
  });

  test("stream: stats comments land between events only, last one is done", async () => {
    const body = sse([': status {"message":"x"}\n\n', 'data: {"choices":[{"delta":{"content":"hi"}}]}\n', "\n", "data: [DONE]\n\n"]);
    const out = await new Response(withStatsStream(body, Date.now(), { everyMs: 1 })).text();
    expect(out).toContain('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n');
    const events = out.trim().split("\n\n");
    expect(events.pop()).toBe("data: [DONE]");
    const last = events.pop()!;
    expect(last.startsWith(": stats ")).toBe(true);
    expect(JSON.parse(last.slice(8))).toMatchObject({ phase: "done", tokens_out: 1 });
    expect(out.match(/phase":"done/g)?.length).toBe(1);
  });

  test("json: x_c0mpute_stats added", async () => {
    const res = new Response(JSON.stringify({ model: "m", choices: [{ message: { content: "12345678" } }] }), { headers: { "content-type": "application/json" } });
    const j = await (await withLiveStats(res, Date.now() - 2000)).json();
    expect(j.x_c0mpute_stats).toMatchObject({ phase: "done", tokens_out: 2, model: "m", estimated: true });
    expect(j.x_c0mpute_stats.elapsed_ms).toBeGreaterThanOrEqual(2000);
  });

  test("errors and other types pass through untouched", async () => {
    const res = new Response("nope", { status: 400, headers: { "content-type": "application/json" } });
    expect(await (await withLiveStats(res, Date.now())).text()).toBe("nope");
  });
});
