// c0mpute.com's SIE API: embeddings, rerank and extraction on c0mpute nodes
// running SIE (Superlinked Inference Engine). Pure: the routes pass in the
// jobs bridge, the balance read and the charge (lib/sie/server.ts).
//
//   POST /v1/embeddings       OpenAI-compatible -> sie.encode (dense)
//   POST /v1/rerank           Cohere/Jina-style -> sie.score
//   POST /v1/sie/encode|score|extract   SIE's native body + "model"
//
// Billing: one Infernet usage charge per successful call (kind "sie.call"),
// provider c0mpute:<the worker's peer id>, so the node that served it earns.
// Price = input tokens x the per-1M rate for the task, plus images/audio/
// documents at the per-1,000 media rate for extraction; at least one
// micro-dollar. Checked against the balance before the job runs; the answer
// is handed over only once the charge went through.

import allowlist from "../../../../../node/crates/c0mpute-core/src/sie_models.json";

export type Task = "encode" | "score" | "extract";
export type SieModel = { id: string; hf: string; license: string; tasks: Task[] };
export const MODELS: SieModel[] = (allowlist as { models: SieModel[] }).models;
export const modelById = (id: string) => MODELS.find((m) => m.id === id) ?? null;

export const KIND = "sie.call";
export const MAX_ENCODE_ITEMS = 256;
export const MAX_SCORE_ITEMS = 1000;
export const MAX_EXTRACT_ITEMS = 64;
/** The node's job spec limit (workflow::MAX_SPEC_BYTES) less the envelope. */
export const MAX_REQUEST_BYTES = 1024 * 1024 - 4096;
const MIN_CHARGE_USD = 0.000001;

export type Rates = { encodePerM: number; scorePerM: number; extractPerM: number; mediaPer1k: number };

/**
 * Default prices (USD). Embeddings and sparse $0.02 / 1M input tokens,
 * rerank/score $0.03 / 1M, extraction $0.10 / 1M tokens plus $0.50 per
 * 1,000 images, audio clips or document pages. Env overrides:
 * C0MPUTE_SIE_ENCODE_PER_M, C0MPUTE_SIE_SCORE_PER_M, C0MPUTE_SIE_EXTRACT_PER_M,
 * C0MPUTE_SIE_MEDIA_PER_1K.
 */
export const DEFAULT_RATES: Rates = { encodePerM: 0.02, scorePerM: 0.03, extractPerM: 0.1, mediaPer1k: 0.5 };

export function ratesFrom(env: (k: string) => string): Rates {
  const n = (k: string, d: number) => {
    const v = Number(env(k));
    return env(k) !== "" && Number.isFinite(v) && v >= 0 ? v : d;
  };
  return {
    encodePerM: n("C0MPUTE_SIE_ENCODE_PER_M", DEFAULT_RATES.encodePerM),
    scorePerM: n("C0MPUTE_SIE_SCORE_PER_M", DEFAULT_RATES.scorePerM),
    extractPerM: n("C0MPUTE_SIE_EXTRACT_PER_M", DEFAULT_RATES.extractPerM),
    mediaPer1k: n("C0MPUTE_SIE_MEDIA_PER_1K", DEFAULT_RATES.mediaPer1k),
  };
}

const perM = (task: Task, r: Rates) => (task === "encode" ? r.encodePerM : task === "score" ? r.scorePerM : r.extractPerM);

/** What one call costs: tokens at the task rate, media at the per-1k rate (extract only), at least one micro-dollar. */
export function costUsd(task: Task, usage: { tokens: number; media: number }, r: Rates): number {
  const c = (usage.tokens * perM(task, r)) / 1e6 + (task === "extract" ? (usage.media * r.mediaPer1k) / 1000 : 0);
  return Math.max(MIN_CHARGE_USD, Math.round(c * 1e6) / 1e6);
}

export type Item = Record<string, unknown>;
export type Call = { task: Task; model: SieModel; request: { items: Item[]; query?: Item; [k: string]: unknown } };

/** Rough tokens in an item's text (chars / 4) and whether it carries media. */
function itemUsage(it: Item | undefined): { tokens: number; media: number } {
  if (!it) return { tokens: 0, media: 0 };
  const text = typeof it.text === "string" ? it.text : "";
  const media = (Array.isArray(it.images) ? it.images.length : 0) + (it.audio ? 1 : 0) + (it.document ? 1 : 0) + (it.video ? 1 : 0);
  return { tokens: Math.ceil(text.length / 4), media };
}

/** The usage we bill when SIE reports none: estimated from the request. */
export function estimateUsage(call: Call): { tokens: number; media: number } {
  const all = [...call.request.items, ...(call.request.query ? [call.request.query] : [])].map(itemUsage);
  // A score request pairs the query with every document.
  const q = call.task === "score" ? itemUsage(call.request.query).tokens * Math.max(0, call.request.items.length - 1) : 0;
  return { tokens: all.reduce((n, u) => n + u.tokens, 0) + q, media: all.reduce((n, u) => n + u.media, 0) };
}

/** SIE's reported usage when present (input_tokens, images), else the estimate. */
export function billedUsage(call: Call, response: Record<string, unknown>): { tokens: number; media: number } {
  const est = estimateUsage(call);
  const u = (response.usage ?? null) as { input_tokens?: unknown; images?: unknown } | null;
  const tokens = Number(u?.input_tokens);
  const images = Number(u?.images);
  return {
    tokens: Number.isFinite(tokens) && tokens >= 0 ? tokens : est.tokens,
    media: Math.max(est.media, Number.isFinite(images) && images >= 0 ? images : 0),
  };
}

type Parsed<T> = { ok: true; value: T } | { ok: false; status: number; error: string };
const bad = (error: string, status = 400): { ok: false; status: number; error: string } => ({ ok: false, status, error });

function pickModel(raw: unknown, task: Task): Parsed<SieModel> {
  if (typeof raw !== "string" || !raw) return bad("model is required (see https://c0mpute.com/models)");
  const m = modelById(raw);
  if (!m) return bad(`model ${JSON.stringify(raw)} is not served on c0mpute; see https://c0mpute.com/models`, 404);
  if (!m.tasks.includes(task)) return bad(`model ${raw} does not do ${task} (it does ${m.tasks.join(", ")})`);
  return { ok: true, value: m };
}

const max = (task: Task) => (task === "encode" ? MAX_ENCODE_ITEMS : task === "score" ? MAX_SCORE_ITEMS : MAX_EXTRACT_ITEMS);

/** OpenAI /v1/embeddings: { model, input: string | string[], encoding_format?, dimensions? }. */
export function parseEmbeddings(body: unknown): Parsed<Call & { encoding: "float" | "base64" }> {
  const b = (body && typeof body === "object" && !Array.isArray(body) ? body : null) as Record<string, unknown> | null;
  if (!b) return bad("a JSON object is required");
  const model = pickModel(b.model, "encode");
  if (!model.ok) return model;
  const input = typeof b.input === "string" ? [b.input] : Array.isArray(b.input) && b.input.every((s) => typeof s === "string") ? (b.input as string[]) : null;
  if (!input) return bad("input must be a string or an array of strings (token arrays are not supported)");
  if (input.length === 0 || input.length > MAX_ENCODE_ITEMS) return bad(`input must hold 1 to ${MAX_ENCODE_ITEMS} strings`);
  const enc = b.encoding_format ?? "float";
  if (enc !== "float" && enc !== "base64") return bad('encoding_format must be "float" or "base64"');
  if (b.dimensions != null && !(Number.isInteger(b.dimensions) && (b.dimensions as number) > 0)) return bad("dimensions must be a positive integer");
  return {
    ok: true,
    value: { task: "encode", model: model.value, encoding: enc, request: { items: input.map((text) => ({ text })), params: { output_types: ["dense"] } } },
  };
}

/** Cohere/Jina rerank: { model, query, documents: (string | {text})[], top_n?, return_documents? }. */
export function parseRerank(body: unknown): Parsed<Call & { topN: number; returnDocuments: boolean; documents: string[] }> {
  const b = (body && typeof body === "object" && !Array.isArray(body) ? body : null) as Record<string, unknown> | null;
  if (!b) return bad("a JSON object is required");
  const model = pickModel(b.model, "score");
  if (!model.ok) return model;
  if (typeof b.query !== "string" || !b.query) return bad("query must be a non-empty string");
  if (!Array.isArray(b.documents) || b.documents.length === 0 || b.documents.length > MAX_SCORE_ITEMS) return bad(`documents must hold 1 to ${MAX_SCORE_ITEMS} entries`);
  const docs: string[] = [];
  for (const d of b.documents as unknown[]) {
    const t = typeof d === "string" ? d : d && typeof d === "object" && typeof (d as { text?: unknown }).text === "string" ? (d as { text: string }).text : null;
    if (t === null) return bad("each document must be a string or { text }");
    docs.push(t);
  }
  const topN = b.top_n == null ? docs.length : Number(b.top_n);
  if (!Number.isInteger(topN) || topN < 1) return bad("top_n must be a positive integer");
  return {
    ok: true,
    value: {
      task: "score",
      model: model.value,
      topN: Math.min(topN, docs.length),
      returnDocuments: b.return_documents === true,
      documents: docs,
      request: { query: { text: b.query }, items: docs.map((text, i) => ({ id: String(i), text })) },
    },
  };
}

/** Native SIE body plus "model" for /v1/sie/{task}. */
export function parseNative(task: Task, body: unknown): Parsed<Call> {
  const b = (body && typeof body === "object" && !Array.isArray(body) ? { ...(body as Record<string, unknown>) } : null) as Record<string, unknown> | null;
  if (!b) return bad("a JSON object is required");
  const model = pickModel(b.model, task);
  if (!model.ok) return model;
  delete b.model;
  const items = b.items;
  if (!Array.isArray(items) || items.length === 0 || items.length > max(task)) return bad(`items must hold 1 to ${max(task)} items`);
  if (!items.every((i) => i && typeof i === "object" && !Array.isArray(i))) return bad('each item must be an object ({"text": ...}, {"images": [{"data": "<base64>"}]}, ...)');
  if (task === "score" && !(b.query && typeof b.query === "object" && !Array.isArray(b.query))) return bad("a score request needs a query item");
  return { ok: true, value: { task, model: model.value, request: b as Call["request"] } };
}

/** The jobs-bridge spec for a call. */
export const specFor = (call: Call) => ({ v: 1, model: call.model.id, request: call.request });
export const workloadFor = (task: Task) => `sie.${task}`;

/** Little-endian float32 base64, what OpenAI's encoding_format "base64" returns. */
export function floatsToBase64(values: number[]): string {
  const buf = new Float32Array(values);
  return Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength).toString("base64");
}

/** SIE encode response -> OpenAI embeddings response. */
export function toOpenAIEmbeddings(call: Call, response: Record<string, unknown>, encoding: "float" | "base64", promptTokens: number) {
  const items = (Array.isArray(response.items) ? response.items : []) as { dense?: { values?: number[] } }[];
  return {
    object: "list",
    data: items.map((it, index) => {
      const values = Array.isArray(it.dense?.values) ? it.dense.values : [];
      return { object: "embedding", index, embedding: encoding === "base64" ? floatsToBase64(values) : values };
    }),
    model: call.model.id,
    usage: { prompt_tokens: promptTokens, total_tokens: promptTokens },
  };
}

/** SIE score response -> Cohere/Jina rerank response (sorted, top_n). */
export function toRerank(call: Call & { topN: number; returnDocuments: boolean; documents: string[] }, response: Record<string, unknown>, tokens: number) {
  const scores = (Array.isArray(response.scores) ? response.scores : []) as { item_id?: string; score?: number; rank?: number }[];
  const index = (id: string | undefined, fallback: number) => {
    const m = String(id ?? "").match(/(\d+)$/);
    return m ? Number(m[1]) : fallback;
  };
  const results = scores
    .map((s, i) => ({ index: index(s.item_id, i), relevance_score: Number(s.score) }))
    .sort((a, b) => b.relevance_score - a.relevance_score)
    .slice(0, call.topN)
    .map((r) => (call.returnDocuments ? { ...r, document: { text: call.documents[r.index] ?? "" } } : r));
  return { object: "list", model: call.model.id, results, usage: { total_tokens: tokens } };
}

// ── the call, end to end ──────────────────────────────────────────────────

export type BridgeAnswer = { status: number; body: Record<string, unknown> };
export type ChargeOutcome = { charged: true; balance_usd: number | null } | { charged: false; reason: string; balance_usd: number | null } | { error: string };

export type SieDeps = {
  /** POST /v1/jobs on the jobs bridge. */
  submit: (workload: string, spec: unknown, timeoutMs: number) => Promise<BridgeAnswer>;
  balance: (subject: string) => Promise<number | null>;
  charge: (subject: string, body: { idem_key: string; kind: string; cost_usd: number; provider: string; meta: Record<string, unknown> }) => Promise<ChargeOutcome>;
  rates: Rates;
  topUpUrl: string;
};

export type SieResult =
  | { status: 200; response: Record<string, unknown>; usage: { tokens: number; media: number }; cost_usd: number; worker: string; job_id: string; balance_usd: number | null }
  | { status: number; error: { code: string; message: string; top_up_url?: string } };

const fail = (status: number, code: string, message: string, extra: Record<string, string> = {}): SieResult => ({ status, error: { code, message, ...extra } });

/** Run a parsed call on the network and bill it. `subject` is who pays (null: refused). */
export async function runSie(deps: SieDeps, subject: string | null, call: Call, timeoutMs = 280_000): Promise<SieResult> {
  if (!subject) return fail(402, "payment_required", "connect CoinPay and add credit at https://c0mpute.com/checkout to use this API", { top_up_url: deps.topUpUrl });
  const spec = specFor(call);
  if (JSON.stringify(spec).length > MAX_REQUEST_BYTES) return fail(413, "too_large", `request is over ${MAX_REQUEST_BYTES} bytes; send fewer or smaller items`);
  const est = costUsd(call.task, estimateUsage(call), deps.rates);
  const bal = await deps.balance(subject).catch(() => null);
  if (bal === null) return fail(402, "payment_required", "no compute balance on this account; add credit at https://c0mpute.com/checkout", { top_up_url: deps.topUpUrl });
  if (bal < est) return fail(402, "insufficient_balance", `balance $${bal.toFixed(6)} does not cover this call (~$${est.toFixed(6)})`, { top_up_url: deps.topUpUrl });

  let ans: BridgeAnswer;
  try {
    ans = await deps.submit(workloadFor(call.task), spec, timeoutMs);
  } catch (e) {
    return fail(502, "network_unreachable", `could not reach the c0mpute network: ${e instanceof Error ? e.message : e}`);
  }
  if (ans.status !== 200) {
    const detail = String(ans.body.detail ?? ans.body.error ?? `HTTP ${ans.status}`);
    if (ans.status === 400) return fail(400, "bad_request", detail);
    if (ans.status === 504) return fail(504, "timeout", "no node answered in time (a model's first call downloads its weights); try again");
    return fail(503, "no_capacity", `no SIE node could take this call right now (${detail}); try again shortly`);
  }
  const result = (ans.body.result ?? {}) as Record<string, unknown>;
  if (result.ok !== true) {
    const status = Number(result.status);
    return fail(status >= 400 && status < 500 ? status : 502, "model_error", String(result.error ?? "the model refused the request"));
  }
  const response = (result.response ?? {}) as Record<string, unknown>;
  const worker = String(ans.body.worker ?? "");
  const jobId = String(ans.body.job_id ?? "");
  const usage = billedUsage(call, response);
  const cost = costUsd(call.task, usage, deps.rates);
  const charged = await deps.charge(subject, {
    idem_key: `sie:${jobId || crypto.randomUUID()}`,
    kind: KIND,
    cost_usd: cost,
    provider: `c0mpute:${worker}`,
    meta: { task: call.task, model: call.model.id, tokens: usage.tokens, media: usage.media, job: jobId },
  });
  if ("error" in charged) return fail(502, "billing_error", `could not record the charge: ${charged.error}; nothing was billed, try again`);
  if (!charged.charged) return fail(402, "insufficient_balance", `the charge was refused (${charged.reason}); add credit at https://c0mpute.com/checkout`, { top_up_url: deps.topUpUrl });
  return { status: 200, response, usage, cost_usd: cost, worker, job_id: jobId, balance_usd: charged.balance_usd };
}
