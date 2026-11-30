// Live turn stats for every chat surface (Anthony 2026-11-30: "more realtime
// stats like how long, estimate, tokens used ... everywhere").
//
// Streams: a `: stats {...}` SSE comment about once a second and a last one
// with `done: true`. Comments are ignored by OpenAI clients, so this is safe
// on the public API; our own clients (PWA, TUI, CLI, desktop) render it.
// JSON: an `x_c0mpute_stats` object on the completion.
//
//   { elapsed_ms, phase: "queued" | "writing" | "done", eta_ms?, ttft_ms?,
//     tokens_out, tokens_in?, tokens_per_s?, model?, estimated }
//
// Nodes rarely report token counts, so tokens_out counts streamed characters
// / 4 (`estimated: true`) until a real `usage` block arrives. eta_ms comes
// from the network's "(about N s)" status, counted down from when it arrived.

export type LiveStats = {
  elapsed_ms: number;
  phase: "queued" | "writing" | "done";
  eta_ms?: number;
  ttft_ms?: number;
  tokens_out: number;
  tokens_in?: number;
  tokens_per_s?: number;
  model?: string;
  estimated: boolean;
};

const ETA = /\(about (\d+(?:\.\d+)?) ?(s|sec|secs|seconds|min|mins|minutes)\)/i;

/** "(about 211 s)" -> 211000, else null. */
export function etaFromStatus(message: string): number | null {
  const m = ETA.exec(message);
  return m ? Math.round(Number(m[1]) * (/^m/i.test(m[2]) ? 60_000 : 1000)) : null;
}

/** Accumulates what a turn has done so far. */
export class StatsTracker {
  private chars = 0;
  private firstTokenAt: number | null = null;
  private etaAt: { ms: number; at: number } | null = null;
  usageOut: number | null = null;
  usageIn: number | null = null;
  model: string | undefined;

  constructor(
    readonly startedAt: number,
    private now: () => number = Date.now,
  ) {}

  /** One SSE line from the stream (with or without the trailing newline). */
  line(raw: string) {
    const line = raw.trim();
    if (line.startsWith(": status")) {
      try {
        const j = JSON.parse(line.slice(8).trim()) as { message?: string };
        const eta = typeof j.message === "string" ? etaFromStatus(j.message) : null;
        if (eta !== null) this.etaAt = { ms: eta, at: this.now() };
      } catch {
        /* not JSON */
      }
      return;
    }
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (data === "[DONE]") return;
    try {
      const j = JSON.parse(data) as {
        model?: string;
        choices?: { delta?: { content?: string; reasoning_content?: string }; message?: { content?: string } }[];
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      if (typeof j.model === "string" && j.model) this.model = j.model;
      const c = j.choices?.[0];
      const piece = (c?.delta?.content ?? "") + (c?.delta?.reasoning_content ?? "") + (c?.message?.content ?? "");
      this.text(piece);
      if (j.usage?.completion_tokens) this.usageOut = j.usage.completion_tokens;
      if (j.usage?.prompt_tokens) this.usageIn = j.usage.prompt_tokens;
    } catch {
      /* not JSON */
    }
  }

  text(piece: string) {
    if (!piece) return;
    if (this.firstTokenAt === null) this.firstTokenAt = this.now();
    this.chars += piece.length;
  }

  snapshot(done = false): LiveStats {
    const now = this.now();
    const s: LiveStats = {
      elapsed_ms: now - this.startedAt,
      phase: done ? "done" : this.firstTokenAt === null ? "queued" : "writing",
      tokens_out: this.usageOut ?? Math.ceil(this.chars / 4),
      estimated: this.usageOut === null,
    };
    if (this.usageIn !== null) s.tokens_in = this.usageIn;
    if (this.model) s.model = this.model;
    if (this.firstTokenAt !== null) {
      s.ttft_ms = this.firstTokenAt - this.startedAt;
      const writingS = (now - this.firstTokenAt) / 1000;
      if (writingS >= 0.5 && s.tokens_out > 0) s.tokens_per_s = Math.round((s.tokens_out / writingS) * 10) / 10;
    } else if (this.etaAt && !done) {
      s.eta_ms = Math.max(0, this.etaAt.ms - (now - this.etaAt.at));
    }
    return s;
  }
}

const enc = new TextEncoder();
export const statsLine = (s: LiveStats) => enc.encode(`: stats ${JSON.stringify(s)}\n\n`);

/**
 * Pass an SSE body through untouched, adding `: stats` comments between
 * events (never inside one) every `everyMs`, and a final one before the end.
 */
export function withStatsStream(body: ReadableStream<Uint8Array>, startedAt: number, opts: { everyMs?: number; model?: string; now?: () => number } = {}): ReadableStream<Uint8Array> {
  const t = new StatsTracker(startedAt, opts.now);
  if (opts.model) t.model = opts.model;
  const dec = new TextDecoder();
  let buf = "";
  let atBoundary = true;
  let due = false;
  let sentDone = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let ctrl: TransformStreamDefaultController<Uint8Array> | null = null;
  const emit = () => {
    if (!ctrl || sentDone) return;
    if (!atBoundary) {
      due = true;
      return;
    }
    due = false;
    try {
      ctrl.enqueue(statsLine(t.snapshot()));
    } catch {
      /* closed */
    }
  };
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      start(c) {
        ctrl = c;
        timer = setInterval(emit, opts.everyMs ?? 1000);
      },
      transform(chunk, c) {
        const s = dec.decode(chunk, { stream: true });
        // Clients stop reading at [DONE]: the final stats go just before it.
        const at = sentDone ? -1 : (buf + s).indexOf("data: [DONE]");
        if (at >= 0) {
          const k = at - buf.length; // index of [DONE] inside this chunk (>= 0 unless split across chunks)
          if (k >= 0) {
            if (k > 0) c.enqueue(enc.encode(s.slice(0, k)));
            for (const l of (buf + s.slice(0, k)).split("\n")) t.line(l);
            buf = "";
            c.enqueue(enc.encode(`: stats ${JSON.stringify(t.snapshot(true))}\n\n`));
            sentDone = true;
            c.enqueue(enc.encode(s.slice(k)));
            return;
          }
        }
        c.enqueue(chunk);
        buf += s;
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          t.line(buf.slice(0, nl));
          buf = buf.slice(nl + 1);
        }
        // An event ends at a blank line; only then may a comment go in.
        const tail = s.length ? s : "";
        atBoundary = tail.endsWith("\n\n") || (tail === "" && atBoundary);
        if (atBoundary && due) emit();
      },
      flush(c) {
        if (timer) clearInterval(timer);
        if (buf) t.line(buf);
        // Streams without [DONE] (errors, some upstreams) still end with one.
        if (!sentDone) c.enqueue(enc.encode(`: stats ${JSON.stringify(t.snapshot(true))}\n\n`));
        ctrl = null;
      },
    }),
  );
}

/**
 * Add live stats to any chat Response: SSE bodies get `: stats` comments,
 * JSON completions get `x_c0mpute_stats`. Anything else is returned as is.
 */
export async function withLiveStats(res: Response, startedAt: number, now: () => number = Date.now): Promise<Response> {
  const type = res.headers.get("content-type") ?? "";
  if (res.body && type.includes("event-stream")) {
    return new Response(withStatsStream(res.body, startedAt, { now }), { status: res.status, statusText: res.statusText, headers: res.headers });
  }
  if (res.ok && type.includes("application/json")) {
    const text = await res.text();
    try {
      const j = JSON.parse(text) as Record<string, unknown> & {
        model?: string;
        choices?: { message?: { content?: string } }[];
        usage?: { prompt_tokens?: number; completion_tokens?: number };
        x_c0mpute_route?: { totalMs?: number };
      };
      if (j && typeof j === "object" && Array.isArray(j.choices)) {
        const t = new StatsTracker(startedAt, now);
        t.model = j.model;
        t.text(j.choices[0]?.message?.content ?? "");
        if (j.usage?.completion_tokens) t.usageOut = j.usage.completion_tokens;
        if (j.usage?.prompt_tokens) t.usageIn = j.usage.prompt_tokens;
        const s = t.snapshot(true);
        delete s.ttft_ms; // not streamed: no first-token time
        delete s.tokens_per_s;
        const secs = s.elapsed_ms / 1000;
        if (secs > 0 && s.tokens_out > 0) s.tokens_per_s = Math.round((s.tokens_out / secs) * 10) / 10;
        j.x_c0mpute_stats = s;
        const headers = new Headers(res.headers);
        headers.delete("content-length");
        return new Response(JSON.stringify(j), { status: res.status, statusText: res.statusText, headers });
      }
    } catch {
      /* not JSON after all */
    }
    return new Response(text, { status: res.status, statusText: res.statusText, headers: res.headers });
  }
  return res;
}

/** "12.3 s · 45 tokens · 3.6 tok/s · qwen2.5-coder:7b" (MCP, CLI summaries). */
export function statsSummary(s: LiveStats): string {
  const parts = [`${(s.elapsed_ms / 1000).toFixed(1)} s`];
  parts.push(`${s.estimated ? "~" : ""}${s.tokens_out} tokens`);
  if (s.tokens_per_s) parts.push(`${s.tokens_per_s} tok/s`);
  if (s.ttft_ms !== undefined) parts.push(`first token ${(s.ttft_ms / 1000).toFixed(1)} s`);
  if (s.model) parts.push(s.model);
  return parts.join(" · ");
}
