// The model router behind `model: "auto"` on /v1/chat/completions (DIP 0035).
//
// lib/router is framework-free; this file binds it to c0mpute: Infernet as
// the model call (billed to the signed-in person), the live model list and
// Infernet's price table as the pool, SQLite Cloud for what it learns, and
// OpenAI-shaped responses with the routing receipt attached.

import { servedModels, type Served } from "../ai/served";
import { Router, buildProfiles, classify, parseAutoModel, type CallFn, type Effort, type ModelProfile, type Msg, type PriceTable, type Receipt, type RouteOptions, type Snapshot, type StatsStore } from "@/lib/router";
import { forwardChat, isPoisonedTurn, listModels, streamChatText, type ChatRequest, type Upstream } from "./completions";
import type { Sql } from "./store";

export const ROUTE_HEADER = "x-c0mpute-route";

/** Routing on unless C0MPUTE_ROUTER=off. */
export function routerEnabled(env: (k: string) => string): boolean {
  return !/^(off|0|false|no)$/i.test(env("C0MPUTE_ROUTER").trim());
}

/**
 * Whether a request should be routed, and at what effort. `model` "auto",
 * "auto:<effort>" or absent routes; any named model goes straight through.
 * A body `router: { effort, max_cost_usd, max_latency_ms }` refines it.
 */
export function routeRequest(raw: Record<string, unknown> | null): RouteOptions | null {
  const model = raw?.model;
  const fromModel = model === undefined || model === null || model === "" ? "standard" : parseAutoModel(model);
  if (!fromModel) return null;
  const r = (raw?.router && typeof raw.router === "object" ? raw.router : {}) as Record<string, unknown>;
  const effort = (["fast", "standard", "high", "max"] as const).includes(r.effort as Effort) ? (r.effort as Effort) : fromModel;
  const num = (v: unknown, lo: number, hi: number) => (typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : undefined);
  return {
    effort,
    maxCostUsd: num(r.max_cost_usd, 0, 10),
    maxLatencyMs: num(r.max_latency_ms, 1000, 290_000),
  };
}

/**
 * Paths that call the network themselves (the plugin tool loop) cannot run a
 * routed plan, so an "auto" request there used to go out with no model and
 * Infernet's alias table put it on the house 9B: with the GPUs down every
 * plugin-enabled "hello" became a 9B job on a loaded CPU node and ended
 * "Network is busy" (2026-11-30). Give them the router's pick instead.
 */
export async function pinRoutedModel(router: Router | null, req: ChatRequest, raw: Record<string, unknown> | null): Promise<ChatRequest> {
  return (await pinRoutedChain(router, req, raw)).req;
}

/** The router's pick for a turn that calls the network itself, with the models to fall back on. */
export type PinnedChain = {
  req: ChatRequest;
  /** Tried in order when the pinned model does not answer or writes too slowly; empty for a model the person chose. */
  fallbacks: string[];
  /** Tell the router a model was given up on, so the next turn does not pick it. */
  failed: (model: string, ms: number, slow: boolean) => void;
  /** Tell the router a model answered and how fast it wrote, so "auto" learns real speeds from these turns too. */
  answered: (model: string, call: { ms: number; outTokens: number; genMs?: number; firstTokenMs?: number }) => void;
};

/**
 * pinRoutedModel plus the plan's fallbacks. The pinned model alone left a
 * plugin turn on a node writing 0.05 tokens a second for 12 minutes
 * (2026-12-20): these turns had no second model and no pace check.
 */
export async function pinRoutedChain(router: Router | null, req: ChatRequest, raw: Record<string, unknown> | null): Promise<PinnedChain> {
  const none: PinnedChain = { req, fallbacks: [], failed: () => {}, answered: () => {} };
  const route = router ? routeRequest(raw) : null;
  if (!router || !route) return none;
  try {
    const messages: Msg[] = req.messages.filter((m) => !isPoisonedTurn(m));
    const d = await router.route(messages, route);
    return {
      req: { ...req, model: d.plan.primary },
      // The plan's escalation target is its own second opinion: it goes first.
      fallbacks: [...new Set([d.plan.escalate, ...d.plan.fallbacks].filter((m): m is string => !!m && m !== d.plan.primary))].slice(0, 2),
      failed: (model, ms, slow) => (slow ? router.observeSlow(model) : router.observeFailure(model, ms)),
      answered: (model, call) => router.observeCall(model, call),
    };
  } catch {
    return none;
  }
}

// ── persistence ──────────────────────────────────────────────────────────

export const ROUTER_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS router_stats (
     id         TEXT PRIMARY KEY,
     snapshot   TEXT NOT NULL,
     updated_at TEXT NOT NULL
   )`,
];

export function sqlStatsStore(sql: Sql, id = "global"): StatsStore {
  let ready: Promise<void> | null = null;
  const init = () => (ready ??= (async () => {
    for (const q of ROUTER_SCHEMA) await sql.run(q);
  })());
  return {
    async load() {
      await init();
      const rows = await sql.all(`SELECT snapshot FROM router_stats WHERE id = ?`, [id]);
      if (!rows[0]) return null;
      try {
        return JSON.parse(String(rows[0].snapshot)) as Snapshot;
      } catch {
        return null;
      }
    },
    async save(s: Snapshot) {
      await init();
      await sql.run(
        `INSERT INTO router_stats (id, snapshot, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET snapshot = excluded.snapshot, updated_at = excluded.updated_at`,
        [id, JSON.stringify(s), new Date().toISOString()],
      );
    },
  };
}

// ── the pool ─────────────────────────────────────────────────────────────

/** Live models + prices, refreshed at most once a minute. */
export function modelPool(upstream: Upstream, ttlMs = 60_000, served: () => Promise<Served | null> = servedModels) {
  let cached: { at: number; models: ModelProfile[] } | null = null;
  let inflight: Promise<ModelProfile[]> | null = null;
  return async (): Promise<ModelProfile[]> => {
    if (cached && Date.now() - cached.at < ttlMs) return cached.models;
    inflight ??= (async () => {
      try {
        const [ids, prices, on] = await Promise.all([
          listModels(upstream),
          upstream("/api/v1/pricing", { signal: AbortSignal.timeout(10_000) })
            .then((r) => (r.ok ? (r.json() as Promise<PriceTable>) : undefined))
            .catch(() => undefined),
          // Which nodes serve each model right now (GPU or not), from the node board.
          served().catch(() => null),
        ]);
        const models = buildProfiles(ids, prices, on);
        if (models.length) cached = { at: Date.now(), models };
        return models.length ? models : cached?.models ?? [];
      } catch (e) {
        if (cached) return cached.models;
        throw e;
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  };
}

// ── model calls ──────────────────────────────────────────────────────────

/** One non-streamed model call through Infernet, billed via `upstream`. */
export function infernetCall(upstream: Upstream): CallFn {
  return async (model, messages, opts) => {
    const req: ChatRequest = { model, messages, stream: false };
    if (opts.maxTokens) req.max_tokens = opts.maxTokens;
    if (opts.temperature !== undefined) req.temperature = opts.temperature;
    // Streamed underneath: a fixed 280 s ceiling cut slow nodes off mid-answer
    // (2026-11-28); now only a first-token budget and an idle gap apply.
    // The router always has another model to try, so a step that has not
    // started answering in 90 s gives way instead of the 10-minute default.
    const r = await streamChatText(upstream, req, { signal: opts.signal, firstByteMs: ROUTER_STEP_FIRST_BYTE_MS });
    return {
      text: r.text,
      model: r.model || model,
      finishReason: r.finishReason,
      inTokens: r.usage?.prompt_tokens,
      outTokens: r.usage?.completion_tokens,
      genMs: r.genMs,
      firstTokenMs: r.firstTokenMs,
    };
  };
}

// ── responses ────────────────────────────────────────────────────────────

/** Short header form of a receipt: pattern, final model, cost, time. */
export function routeHeader(r: Pick<Receipt, "plan" | "final" | "totalCostUsd" | "totalMs" | "escalated">): string {
  return `pattern=${r.plan.kind}; model=${r.final.model}; escalated=${r.escalated}; cost_usd=${r.totalCostUsd}; ms=${r.totalMs}`;
}

export function completionJson(text: string, model: string, receipt: Receipt) {
  const usage = receipt.steps.reduce(
    (u, s) => ({ prompt_tokens: u.prompt_tokens + s.inTokens, completion_tokens: u.completion_tokens + s.outTokens }),
    { prompt_tokens: 0, completion_tokens: 0 },
  );
  return {
    id: `chatcmpl-c0r-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
    usage: { ...usage, total_tokens: usage.prompt_tokens + usage.completion_tokens },
    x_c0mpute_route: receipt,
  };
}

const enc = new TextEncoder();
const sse = (obj: unknown) => enc.encode(`data: ${JSON.stringify(obj)}\n\n`);

/**
 * SSE for a routed run: keepalive comments while the plan runs (cascades,
 * critique and fusion finish before anything can be shown), then the answer
 * in OpenAI chunk form, the receipt on the last chunk, then [DONE].
 */
export function routedStream(work: Promise<{ text: string; model: string; receipt: Receipt }>): ReadableStream<Uint8Array> {
  return new ReadableStream({
    async start(controller) {
      const ping = setInterval(() => controller.enqueue(enc.encode(": c0mpute routing\n\n")), 10_000);
      const id = `chatcmpl-c0r-${Date.now().toString(36)}`;
      const created = Math.floor(Date.now() / 1000);
      try {
        const { text, model, receipt } = await work;
        clearInterval(ping);
        controller.enqueue(sse({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] }));
        for (let i = 0; i < text.length; i += 400) {
          controller.enqueue(sse({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: { content: text.slice(i, i + 400) }, finish_reason: null }] }));
        }
        controller.enqueue(sse({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], x_c0mpute_route: receipt }));
      } catch (e) {
        clearInterval(ping);
        controller.enqueue(sse({ error: { message: e instanceof Error ? e.message : String(e), type: "c0mpute_error", code: 502 } }));
      }
      controller.enqueue(enc.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
}

/**
 * Pass an upstream SSE body through untouched while collecting the text, so
 * a streamed reply still teaches the router (verified once it ends).
 */
export function teeForLearning(body: ReadableStream<Uint8Array>, done: (text: string, finishReason: string | undefined, ms: number, genMs?: number) => void): ReadableStream<Uint8Array> {
  const dec = new TextDecoder();
  let buf = "";
  let text = "";
  let finish: string | undefined;
  const t0 = Date.now();
  let firstAt = 0;
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        controller.enqueue(chunk);
        buf += dec.decode(chunk, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (data === "[DONE]") continue;
          try {
            const j = JSON.parse(data) as { choices?: { delta?: { content?: string }; finish_reason?: string | null }[] };
            const piece = j.choices?.[0]?.delta?.content ?? "";
            if (piece && !firstAt) firstAt = Date.now();
            text += piece;
            finish = j.choices?.[0]?.finish_reason ?? finish;
          } catch {
            /* not JSON: ignore */
          }
        }
      },
      flush() {
        try {
          done(text, finish, Date.now() - t0, firstAt ? Date.now() - firstAt : undefined);
        } catch {
          /* learning never breaks a reply */
        }
      },
    }),
  );
}

/** How long a routed model call may wait for its first token before the next model is tried. */
export const ROUTER_STEP_FIRST_BYTE_MS = 90_000;
/** Streamed failover: a model with no data line by then (only keepalives) is replaced. */
export const FAILOVER_FIRST_DATA_MS = 45_000;

/** First SSE `data:` payload is an error object (the network turned the job away). */
function isErrorData(data: string): boolean {
  try {
    const j = JSON.parse(data) as { error?: unknown; choices?: unknown };
    return !!j.error && !j.choices;
  } catch {
    return false;
  }
}

/**
 * Stream the first model in `chain` that starts answering. Keepalive comments
 * pass straight through; until the first `data:` line arrives nothing else is
 * sent, so a model that fails first (HTTP error, or an error event) is
 * dropped for the next one. Once data flows it is a plain pass-through, and
 * the reply teaches the router like teeForLearning does.
 */
export function failoverStream(
  chain: string[],
  first: Response,
  open: (model: string) => Promise<Response>,
  on: {
    failed: (model: string, ms: number) => void;
    done: (model: string, text: string, finishReason: string | undefined, ms: number, genMs?: number, firstTokenMs?: number) => void;
  },
  firstDataMs = FAILOVER_FIRST_DATA_MS,
): ReadableStream<Uint8Array> {
  const dec = new TextDecoder();
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      let res: Response | null = first;
      for (let i = 0; i < chain.length; i++) {
        const model = chain[i];
        const t0 = Date.now();
        const last = i === chain.length - 1;
        try {
          if (!res) res = await open(model);
        } catch {
          res = null;
        }
        const type = res?.headers.get("content-type") ?? "";
        if (!res || !res.ok || !res.body || !type.includes("event-stream")) {
          on.failed(model, Date.now() - t0);
          if (last) {
            const msg = res ? `${model}: HTTP ${res.status}` : `${model}: unreachable`;
            controller.enqueue(enc.encode(`data: ${JSON.stringify({ error: { message: msg, type: "c0mpute_error", code: 502 } })}\n\n`));
            controller.enqueue(enc.encode("data: [DONE]\n\n"));
            controller.close();
            return;
          }
          res = null;
          continue;
        }
        const reader = res.body.getReader();
        res = null;
        let buf = "";
        let held = ""; // raw text after the first data line, not yet sent
        let started = false;
        let text = "";
        let finish: string | undefined;
        let failed = false;
        let firstAt = 0;
        const learn = (line: string) => {
          if (!line.startsWith("data:")) return;
          const data = line.slice(5).trim();
          if (data === "[DONE]") return;
          try {
            const j = JSON.parse(data) as { choices?: { delta?: { content?: string }; finish_reason?: string | null }[] };
            const piece = j.choices?.[0]?.delta?.content ?? "";
            if (piece && !firstAt) firstAt = Date.now();
            text += piece;
            finish = j.choices?.[0]?.finish_reason ?? finish;
          } catch {
            /* not JSON */
          }
        };
        try {
          for (;;) {
            // Until a data line arrives, a model that stays silent (only
            // keepalives) is given up on after firstDataMs, unless it is the last.
            const wait = !started && !last ? firstDataMs - (Date.now() - t0) : Infinity;
            let timer: ReturnType<typeof setTimeout> | undefined;
            const next = await (wait === Infinity
              ? reader.read()
              : Promise.race([reader.read(), new Promise<"timeout">((res) => (timer = setTimeout(() => res("timeout"), Math.max(0, wait))))]));
            if (timer) clearTimeout(timer);
            if (next === "timeout") {
              failed = true;
              break;
            }
            const { value, done } = next;
            if (done) break;
            const chunk = dec.decode(value, { stream: true });
            if (started) {
              controller.enqueue(value);
              buf += chunk;
            } else {
              held += chunk;
              buf += chunk;
            }
            let nl: number;
            while ((nl = buf.indexOf("\n")) >= 0) {
              const line = buf.slice(0, nl).trim();
              buf = buf.slice(nl + 1);
              if (!started) {
                if (!line.startsWith("data:")) {
                  // a comment / blank line before any data: forward it now
                  continue;
                }
                const data = line.slice(5).trim();
                if (isErrorData(data) && !last) {
                  failed = true;
                  break;
                }
                started = true;
                controller.enqueue(enc.encode(held));
                held = "";
                learn(line);
                continue;
              }
              learn(line);
            }
            if (failed) break;
            if (!started && held) {
              // forward complete comment/blank lines while still waiting
              const cut = held.lastIndexOf("\n") + 1;
              if (cut > 0 && !held.slice(0, cut).includes("data:")) {
                controller.enqueue(enc.encode(held.slice(0, cut)));
                held = held.slice(cut);
              }
            }
          }
        } catch {
          failed = !started;
        }
        if (failed || (!started && !last)) {
          await reader.cancel().catch(() => {});
          on.failed(model, Date.now() - t0);
          continue;
        }
        if (held) controller.enqueue(enc.encode(held));
        try {
          on.done(model, text, finish, Date.now() - t0, firstAt ? Date.now() - firstAt : undefined, firstAt ? firstAt - t0 : undefined);
        } catch {
          /* learning never breaks a reply */
        }
        controller.close();
        return;
      }
      controller.close();
    },
  });
}

// ── the shared router ────────────────────────────────────────────────────

let _router: Router | null = null;

/** One router per process: learned stats are shared and persisted. */
export function sharedRouter(deps: { pool: () => Promise<ModelProfile[]>; store?: StatsStore; call: CallFn }): Router {
  return (_router ??= new Router({ call: deps.call, models: deps.pool, store: deps.store }));
}

export type RoutedChatArgs = {
  router: Router;
  upstream: Upstream;
  req: ChatRequest;
  route: RouteOptions;
  responseFormatJson?: boolean;
  signal?: AbortSignal;
};

/**
 * Answer one routed chat request.
 * - fast/standard + stream: the plan's model, streamed straight through
 *   (first token as fast as a direct request); the reply is still verified
 *   afterwards and teaches the router.
 * - everything else: the full plan (checks, escalation, critique, fusion),
 *   as JSON or as SSE once it finishes.
 */
export async function routedChat(a: RoutedChatArgs): Promise<Response> {
  // The caller's own messages: forwardChat adds the house prompt to model
  // calls, and its wording must not sway classification.
  const messages: Msg[] = a.req.messages.filter((m) => !isPoisonedTurn(m));
  const opts: RouteOptions = { ...a.route, maxTokens: a.req.max_tokens, temperature: a.req.temperature };
  const headers = { "cache-control": "no-store", "x-accel-buffering": "no" };

  if (a.req.stream && (opts.effort === "fast" || opts.effort === "standard")) {
    const d = await a.router.route(messages, opts, { responseFormatJson: a.responseFormatJson });
    // The planned model first, then its fallbacks: a model that errors before
    // its first token (HTTP error, or "Network is busy" as the first SSE data)
    // hands over to the next one instead of failing the chat (2026-11-30).
    const chain = [d.plan.primary, ...d.plan.fallbacks.filter((m) => m !== d.plan.primary)].slice(0, 3);
    const features = d.features;
    const open = (model: string) => forwardChat(a.upstream, { ...a.req, model, stream: true }, a.signal);
    const first = await open(chain[0]);
    const type = first.headers.get("content-type") ?? "";
    if (chain.length === 1 && (!first.ok || !first.body || !type.includes("event-stream"))) return first;
    const body = failoverStream(chain, first, open, {
      failed: (model, ms) => a.router.observeFailure(model, ms),
      done: (model, text, finish, ms, genMs, firstTokenMs) => a.router.observe(model, features, text, finish, { ms, outTokens: Math.ceil(text.length / 4), genMs, firstTokenMs }),
    });
    return new Response(body, {
      status: 200,
      headers: {
        ...headers,
        "content-type": "text/event-stream",
        [ROUTE_HEADER]: `pattern=single; model=${chain[0]}; streamed=true; fallbacks=${encodeURIComponent(chain.slice(1).join(","))}; reasons=${encodeURIComponent(d.plan.reasons.slice(-2).join(" | "))}`,
      },
    });
  }

  const call = infernetCall(a.upstream);
  const work = a.router.run(messages, opts, { responseFormatJson: a.responseFormatJson, signal: a.signal, call });
  if (a.req.stream) {
    return new Response(routedStream(work), { headers: { ...headers, "content-type": "text/event-stream" } });
  }
  const { text, model, receipt } = await work;
  return new Response(JSON.stringify(completionJson(text, model, receipt)), {
    headers: { ...headers, "content-type": "application/json", [ROUTE_HEADER]: routeHeader(receipt) },
  });
}

/** A dry run for POST /api/v1/route: classification, plan and alternatives, no model calls. */
export async function explainRoute(router: Router, messages: Msg[], route: RouteOptions, responseFormatJson = false) {
  const d = await router.route(messages, route, { responseFormatJson });
  return { router: "c0mpute-router/1", effort: route.effort, features: d.features, plan: d.plan, alternatives: d.alternatives };
}

export { classify };
