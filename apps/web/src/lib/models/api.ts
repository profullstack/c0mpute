// c0mpute.com's API for the models c0mpute hosts itself (DIP 0058):
// embeddings, sparse embeddings and reranking on c0mpute nodes, with c0mpute's
// own runtime and weights from c0mpute storage. Pure: the routes pass in the
// jobs bridge, the balance read and the charge (lib/models/hosting.ts).
//
//   POST /v1/embeddings   OpenAI-compatible -> models.encode (dense or sparse)
//   POST /v1/rerank       Cohere/Jina-style -> models.score (rerankers, dense, ColBERT)
//   POST /v1/extract      texts + labels -> models.extract (GLiNER spans, zero-shot labels)
//   POST /v1/tasks/{task} a file or numbers -> models.run (lib/models/tasks.ts), priced per unit
//
// Billing: one Infernet usage charge per successful call (kind "models.call"),
// provider c0mpute:<the worker's peer id>, so the node that served it earns.
// Price = input tokens (counted by the model's own tokenizer on the node) x the
// per-1M rate for the task; at least one micro-dollar. Checked against the
// balance before the job runs; the answer is handed over only once the charge
// went through.

import catalog from "../../../../../node/crates/c0mpute-core/src/models_catalog.json";

export type Task = "encode" | "score" | "extract" | "run";
/** Families the node's task worker runs (task_worker.py). */
export type TaskFamily = "cutout" | "upscale" | "detect" | "mesh" | "diarize" | "forecast";
export type Family = TaskFamily | "dense" | "rerank" | "sparse" | "colbert" | "image" | "gliner" | "zero-shot" | "visual-document" | "detection" | "ocr" | "speech";
export type CatalogModel = { id: string; hf: string; license: string; tasks: Task[]; family: Family; bytes?: number; refused?: string };
export type ModelCatalog = { version: number; models: CatalogModel[]; excluded: { hf: string; license: string | null; reason: string | null }[] };

export const CATALOG = catalog as ModelCatalog;

/** Families this release hosts (DIP 0058). */
export const BUILT: Family[] = ["dense", "rerank", "sparse", "colbert", "gliner", "zero-shot", "cutout", "upscale", "detect", "mesh", "diarize", "forecast"];
export const PHASE: Record<Family, 1 | 2 | 3 | 4> = { dense: 1, rerank: 1, sparse: 1, colbert: 2, image: 2, gliner: 2, "zero-shot": 2, "visual-document": 3, detection: 3, ocr: 3, speech: 3, cutout: 4, upscale: 4, detect: 4, mesh: 4, diarize: 4, forecast: 4 };

/** Hosted now: a built family and not refused. */
export const isHosted = (m: CatalogModel) => BUILT.includes(m.family) && !m.refused;
/** Every model c0mpute nodes serve today. */
export const MODELS: CatalogModel[] = CATALOG.models.filter(isHosted);
export const modelById = (id: string) => MODELS.find((m) => m.id === id) ?? null;
export const catalogModel = (id: string) => CATALOG.models.find((m) => m.id === id) ?? null;

export const KIND = "models.call";
export const MAX_ENCODE_ITEMS = 256;
export const MAX_SCORE_ITEMS = 1000;
/** The node's job spec limit (workflow::MAX_SPEC_BYTES) less the envelope. */
export const MAX_REQUEST_BYTES = 1024 * 1024 - 4096;
const MIN_CHARGE_USD = 0.000001;

export const MAX_EXTRACT_ITEMS = 32;
export const MAX_LABELS = 50;

export type Rates = { encodePerM: number; scorePerM: number; extractPerM: number };

/**
 * Default prices (USD): embeddings (dense and sparse) $0.02 / 1M input
 * tokens, rerank $0.03 / 1M, extraction $0.05 / 1M. Env overrides:
 * C0MPUTE_MODELS_{ENCODE,SCORE,EXTRACT}_PER_M.
 */
export const DEFAULT_RATES: Rates = { encodePerM: 0.02, scorePerM: 0.03, extractPerM: 0.05 };

export function ratesFrom(env: (k: string) => string): Rates {
  const n = (k: string, d: number) => {
    const v = Number(env(k));
    return env(k) !== "" && Number.isFinite(v) && v >= 0 ? v : d;
  };
  return {
    encodePerM: n("C0MPUTE_MODELS_ENCODE_PER_M", DEFAULT_RATES.encodePerM),
    scorePerM: n("C0MPUTE_MODELS_SCORE_PER_M", DEFAULT_RATES.scorePerM),
    extractPerM: n("C0MPUTE_MODELS_EXTRACT_PER_M", DEFAULT_RATES.extractPerM),
  };
}

/** What one call costs: tokens at the task rate, at least one micro-dollar. */
export function costUsd(task: Exclude<Task, "run">, tokens: number, r: Rates): number {
  const c = (tokens * { encode: r.encodePerM, score: r.scorePerM, extract: r.extractPerM }[task]) / 1e6;
  return Math.max(MIN_CHARGE_USD, Math.round(c * 1e6) / 1e6);
}

export type EncodeCall = { task: "encode"; model: CatalogModel; spec: { v: 1; model: string; texts: string[]; input_type?: "query" | "document" }; encoding: "float" | "base64" };
export type ScoreCall = { task: "score"; model: CatalogModel; spec: { v: 1; model: string; query: string; documents: string[] }; topN: number; returnDocuments: boolean };
export type ExtractCall = { task: "extract"; model: CatalogModel; spec: { v: 1; model: string; texts: string[]; labels: string[]; threshold?: number; multi_label?: boolean } };
/** A task model's call: `priceUsd` a unit, `units` guessed before the run (the node reports the real count). */
export type RunCall = { task: "run"; model: CatalogModel; spec: { v: 1; model: string; input: Record<string, unknown> }; priceUsd: number; units: number };
export type Call = EncodeCall | ScoreCall | ExtractCall | RunCall;

/** Rough tokens (chars / 4): the balance check before the job; the node reports the real count. */
export function estimateTokens(call: Call): number {
  const t = (s: string) => Math.ceil(s.length / 4);
  if (call.task === "run") return call.units;
  if (call.task === "encode") return call.spec.texts.reduce((n, s) => n + t(s), 0);
  if (call.task === "extract") return call.spec.texts.reduce((n, s) => n + t(s) + call.spec.labels.reduce((k, l) => k + t(l), 0), 0);
  return call.spec.documents.reduce((n, d) => n + t(d) + t(call.spec.query), 0);
}

/** The tokens we bill: the node's count (the model's tokenizer) when present, else the estimate. */
export function billedTokens(call: Call, result: Record<string, unknown>): number {
  const u = result.usage as { input_tokens?: unknown; units?: unknown } | undefined;
  const n = Number(call.task === "run" ? u?.units : u?.input_tokens);
  return Number.isFinite(n) && n > 0 ? n : estimateTokens(call);
}

/** What a call costs for `n` tokens (units, for a task model). */
export const priceOf = (call: Call, n: number, r: Rates): number => (call.task === "run" ? Math.max(MIN_CHARGE_USD, Math.round(call.priceUsd * n * 1e6) / 1e6) : costUsd(call.task, n, r));

type Parsed<T> = { ok: true; value: T } | { ok: false; status: number; error: string };
const bad = (error: string, status = 400): { ok: false; status: number; error: string } => ({ ok: false, status, error });

export function pickModel(raw: unknown, task: Task): Parsed<CatalogModel> {
  if (typeof raw !== "string" || !raw) return bad("model is required (see https://c0mpute.com/models)");
  const any = catalogModel(raw);
  if (!any) return bad(`model ${JSON.stringify(raw)} is not served on c0mpute; see https://c0mpute.com/models`, 404);
  if (any.refused) return bad(`${raw} is not hosted: ${any.refused}`, 422);
  if (!BUILT.includes(any.family)) return bad(`${raw} is a ${any.family} model; c0mpute hosts that family from phase ${PHASE[any.family]} (coming soon)`, 422);
  if (any.tasks.includes("extract") && task !== "extract") return bad(`${raw} extracts; call it with /v1/extract`);
  if (any.tasks.includes("run") && task !== "run") return bad(`${raw} is a ${any.family} model; call it with /v1/tasks`);
  if (!any.tasks.includes(task)) return bad(`model ${raw} does not do ${task} (it does ${any.tasks.join(", ")})`);
  if (task === "encode" && any.family === "rerank") return bad(`${raw} is a reranker; call it with /v1/rerank`);
  if (task === "encode" && any.family === "colbert") return bad(`${raw} is a multi-vector model; call it with /v1/rerank`);
  if (task === "score" && any.family === "sparse") return bad(`${raw} is a sparse encoder; call it with /v1/embeddings`);
  return { ok: true, value: any };
}

/** OpenAI /v1/embeddings: { model, input: string | string[], encoding_format?, input_type? }. */
export function parseEmbeddings(body: unknown): Parsed<EncodeCall> {
  const b = (body && typeof body === "object" && !Array.isArray(body) ? body : null) as Record<string, unknown> | null;
  if (!b) return bad("a JSON object is required");
  const model = pickModel(b.model, "encode");
  if (!model.ok) return model;
  const input = typeof b.input === "string" ? [b.input] : Array.isArray(b.input) && b.input.every((s) => typeof s === "string") ? (b.input as string[]) : null;
  if (!input) return bad("input must be a string or an array of strings (token arrays are not supported)");
  if (input.length === 0 || input.length > MAX_ENCODE_ITEMS) return bad(`input must hold 1 to ${MAX_ENCODE_ITEMS} strings`);
  const enc = b.encoding_format ?? "float";
  if (enc !== "float" && enc !== "base64") return bad('encoding_format must be "float" or "base64"');
  if (enc === "base64" && model.value.family === "sparse") return bad("sparse embeddings come back as {indices, values}; use encoding_format float");
  const it = b.input_type;
  if (it != null && it !== "query" && it !== "document") return bad('input_type must be "query" or "document"');
  const spec: EncodeCall["spec"] = { v: 1, model: model.value.id, texts: input };
  if (it) spec.input_type = it as "query" | "document";
  return { ok: true, value: { task: "encode", model: model.value, encoding: enc, spec } };
}

/** Cohere/Jina rerank: { model, query, documents: (string | {text})[], top_n?, return_documents? }. */
export function parseRerank(body: unknown): Parsed<ScoreCall> {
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
    value: { task: "score", model: model.value, topN: Math.min(topN, docs.length), returnDocuments: b.return_documents === true, spec: { v: 1, model: model.value.id, query: b.query, documents: docs } },
  };
}

/** /v1/extract: { model, input: string | string[], labels: string[], threshold?, multi_label? }. */
export function parseExtract(body: unknown): Parsed<ExtractCall> {
  const b = (body && typeof body === "object" && !Array.isArray(body) ? body : null) as Record<string, unknown> | null;
  if (!b) return bad("a JSON object is required");
  const model = pickModel(b.model, "extract");
  if (!model.ok) return model;
  const strings = (v: unknown) => (Array.isArray(v) && v.length > 0 && v.every((s) => typeof s === "string" && s.trim()) ? (v as string[]) : null);
  const texts = strings(typeof b.input === "string" ? [b.input] : b.input);
  if (!texts || texts.length > MAX_EXTRACT_ITEMS) return bad(`input must be a string or 1 to ${MAX_EXTRACT_ITEMS} strings`);
  const labels = strings(b.labels);
  if (!labels || labels.length > MAX_LABELS || labels.some((l) => l.length > 200)) return bad(`labels must hold 1 to ${MAX_LABELS} strings of at most 200 characters`);
  const spec: ExtractCall["spec"] = { v: 1, model: model.value.id, texts, labels };
  if (b.threshold != null) {
    if (typeof b.threshold !== "number" || !(b.threshold >= 0 && b.threshold <= 1)) return bad("threshold must be a number from 0 to 1");
    spec.threshold = b.threshold;
  }
  if (b.multi_label != null) {
    if (typeof b.multi_label !== "boolean") return bad("multi_label must be true or false");
    spec.multi_label = b.multi_label;
  }
  return { ok: true, value: { task: "extract", model: model.value, spec } };
}

export const workloadFor = (call: Call) => `models.${call.task}`;

/** A node's extract result -> the /v1/extract response: `entities` or `labels` per input. */
export function toExtract(call: ExtractCall, result: Record<string, unknown>, tokens: number) {
  const rows = (Array.isArray(result.results) ? result.results : []) as Record<string, unknown>[];
  return { object: "list", model: call.model.id, data: rows.map((r, index) => ({ index, ...r })), usage: { total_tokens: tokens } };
}

/** Little-endian float32 base64, what OpenAI's encoding_format "base64" returns. */
export function floatsToBase64(values: number[]): string {
  const buf = new Float32Array(values);
  return Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength).toString("base64");
}

/** A node's encode result -> OpenAI embeddings response. Sparse rows are `{indices, values}`. */
export function toOpenAIEmbeddings(call: EncodeCall, result: Record<string, unknown>, promptTokens: number) {
  const vectors = (Array.isArray(result.vectors) ? result.vectors : []) as (number[] | { indices: number[]; values: number[] })[];
  const sparse = result.kind === "sparse";
  return {
    object: "list",
    data: vectors.map((v, index) => ({
      object: sparse ? "sparse_embedding" : "embedding",
      index,
      embedding: !sparse && call.encoding === "base64" ? floatsToBase64(v as number[]) : v,
    })),
    model: call.model.id,
    ...(sparse ? { dimensions: Number(result.dims) || undefined } : {}),
    usage: { prompt_tokens: promptTokens, total_tokens: promptTokens },
  };
}

/** A node's score result (scores in document order) -> Cohere/Jina rerank response (sorted, top_n). */
export function toRerank(call: ScoreCall, result: Record<string, unknown>, tokens: number) {
  const scores = (Array.isArray(result.scores) ? result.scores : []) as number[];
  const results = scores
    .map((s, index) => ({ index, relevance_score: Number(s) }))
    .sort((a, b) => b.relevance_score - a.relevance_score)
    .slice(0, call.topN)
    .map((r) => (call.returnDocuments ? { ...r, document: { text: call.spec.documents[r.index] ?? "" } } : r));
  return { object: "list", model: call.model.id, results, usage: { total_tokens: tokens } };
}

// ── the call, end to end ──────────────────────────────────────────────────

export type BridgeAnswer = { status: number; body: Record<string, unknown> };
export type ChargeOutcome = { charged: true; balance_usd: number | null } | { charged: false; reason: string; balance_usd: number | null } | { error: string };

export type Deps = {
  /** POST /v1/jobs on the jobs bridge. */
  submit: (workload: string, spec: unknown, timeoutMs: number) => Promise<BridgeAnswer>;
  balance: (subject: string) => Promise<number | null>;
  charge: (subject: string, body: { idem_key: string; kind: string; cost_usd: number; provider: string; meta: Record<string, unknown> }) => Promise<ChargeOutcome>;
  rates: Rates;
  topUpUrl: string;
};

export type RunResult =
  | { status: 200; result: Record<string, unknown>; tokens: number; cost_usd: number; worker: string; job_id: string; balance_usd: number | null }
  | { status: number; error: { code: string; message: string; top_up_url?: string } };

const fail = (status: number, code: string, message: string, extra: Record<string, string> = {}): RunResult => ({ status, error: { code, message, ...extra } });

/** Run a parsed call on the network and bill it. `subject` is who pays (null: refused, unless the run is `free`). */
export async function runModel(deps: Deps, subject: string | null, call: Call, timeoutMs = 280_000, free = false): Promise<RunResult> {
  if (!subject && !free) return fail(402, "payment_required", "connect CoinPay and add credit at https://c0mpute.com/checkout to use this API", { top_up_url: deps.topUpUrl });
  if (JSON.stringify(call.spec).length > MAX_REQUEST_BYTES) return fail(413, "too_large", `request is over ${MAX_REQUEST_BYTES} bytes; send fewer or smaller items`);
  if (!free && subject) {
    const est = priceOf(call, estimateTokens(call), deps.rates);
    const bal = await deps.balance(subject).catch(() => null);
    if (bal === null) return fail(402, "payment_required", "no compute balance on this account; add credit at https://c0mpute.com/checkout", { top_up_url: deps.topUpUrl });
    if (bal < est) return fail(402, "insufficient_balance", `balance $${bal.toFixed(6)} does not cover this call (~$${est.toFixed(6)})`, { top_up_url: deps.topUpUrl });
  }

  let ans: BridgeAnswer;
  try {
    ans = await deps.submit(workloadFor(call), call.spec, timeoutMs);
  } catch (e) {
    return fail(502, "network_unreachable", `could not reach the c0mpute network: ${e instanceof Error ? e.message : e}`);
  }
  if (ans.status !== 200) {
    const detail = String(ans.body.detail ?? ans.body.error ?? `HTTP ${ans.status}`);
    if (ans.status === 400) return fail(400, "bad_request", detail);
    if (ans.status === 504) return fail(504, "timeout", "no node answered in time (a model's first call downloads its weights); try again");
    return fail(503, "no_capacity", `no node could take this call right now (${detail}); try again shortly`);
  }
  const result = (ans.body.result ?? {}) as Record<string, unknown>;
  if (result.ok !== true) {
    const status = Number(result.status);
    return fail(status >= 400 && status < 500 ? status : 502, "model_error", String(result.error ?? "the model refused the request"));
  }
  const worker = String(ans.body.worker ?? "");
  const jobId = String(ans.body.job_id ?? "");
  const tokens = billedTokens(call, result);
  if (free || !subject) return { status: 200, result, tokens, cost_usd: 0, worker, job_id: jobId, balance_usd: null };
  const cost = priceOf(call, tokens, deps.rates);
  const charged = await deps.charge(subject, {
    idem_key: `models:${jobId || crypto.randomUUID()}`,
    kind: KIND,
    cost_usd: cost,
    provider: `c0mpute:${worker}`,
    meta: { task: call.task, model: call.model.id, tokens, job: jobId },
  });
  if ("error" in charged) return fail(502, "billing_error", `could not record the charge: ${charged.error}; nothing was billed, try again`);
  if (!charged.charged) return fail(402, "insufficient_balance", `the charge was refused (${charged.reason}); add credit at https://c0mpute.com/checkout`, { top_up_url: deps.topUpUrl });
  return { status: 200, result, tokens, cost_usd: cost, worker, job_id: jobId, balance_usd: charged.balance_usd };
}
