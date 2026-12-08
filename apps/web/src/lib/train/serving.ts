// Serving a managed fine-tune (DIP 0056): `model: "ft:<base>:<job id>"` on
// /v1/chat/completions (and /v1/messages, which maps into it) answers from
// the owner's trained LoRA adapter on a c0mpute worker.
//
// Keys. The training box seals the adapter files to the owner's storage
// identity and, since this change, also hands this site each file's data key
// (the c0mpute-private-v1 object key uploadSealed returns). The site keeps
// those keys sealed under its own master key (C0MPUTE_TRAIN_KEY, else derived
// from C0MPUTE_STORAGE_TICKET_KEY), bound to the job id. Jobs that finished
// before that are served once the owner grants the keys
// (POST /api/v1/train/<id>/serving-key with `c0mpute storage link <ref>` links).
//
// Path. The site opens the sealed objects in memory, server side only, and
// hands the files to the speech gateway (`c0mpute speech serve`,
// POST /v1/text/infer) ONCE: the gateway keeps them as pieces sealed under a
// fresh key that only the winning worker learns, inside the job spec sealed
// to it (DIP 0032), and later chats name the adapter by digest. The worker
// caches the opened adapter under (manifest, key), so repeat chats move no
// weights. No other peer sees the adapter or the prompt.
//
// Money. Tokens are billed to the owner like any chat, at the network's
// posted price for the base model (Infernet /api/v1/pricing: the model's row,
// else the default price), as an Infernet house usage charge. A fine-tune
// never falls back to a paid model: when no worker serves it the caller gets
// 503 no_adapter_worker.
//
// Streaming. With `stream: true` the site asks the gateway for NDJSON
// (`Accept: application/x-ndjson`): the worker sends the text as the model
// writes it (node text_stream.rs, Infernet `model generate --stream`) and each
// piece goes out as a chat.completion.chunk the moment it lands; the bill is
// settled on the gateway's final `done` line (the sealed answer of record). A
// gateway or worker that cannot stream answers whole, and the caller gets that
// answer as one chunk.

import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";

/** The adapter files a worker loads (text.rs ADAPTER_FILES), in digest order. */
export const SERVE_FILES = ["adapter_model.safetensors", "adapter_config.json", "manifest.json"] as const;
export type ServeFile = (typeof SERVE_FILES)[number];
/** What the training box may hand over keys for. */
export const KEYED_FILES = new Set<string>(SERVE_FILES);

/** One file's c0mpute storage object and its data key. */
export type ServingKey = { ref: string; key: string };
export type ServingKeys = Partial<Record<ServeFile, ServingKey>>;

export const MAX_NEW_TOKENS = 1024;
export const DEFAULT_NEW_TOKENS = 512;
/** text.rs TextInferSpec limits. */
export const MAX_MESSAGES = 24;
export const MAX_PROMPT_BYTES = 32 * 1024;
export const KIND = "chat.adapter";

const REF = /^c0p1:[0-9a-f]{20}$/;
/** A libp2p peer id (base58), as Infernet's usage-charge takes it. */
const PEER = /^[1-9A-HJ-NP-Za-km-z]{32,64}$/;
const KEY = /^[A-Za-z0-9_-]{43}$/;

// ── keys at rest ───────────────────────────────────────────────────────

/**
 * The master key serving keys are sealed under: C0MPUTE_TRAIN_KEY (64 hex),
 * else derived from the storage ticket seed under its own label, else null
 * (serving keys are then not kept and fine-tunes answer 503).
 */
export function servingMaster(trainKeyHex: string, ticketSeedHex: string): Buffer | null {
  const own = trainKeyHex.trim();
  if (/^[0-9a-fA-F]{64}$/.test(own)) return Buffer.from(own, "hex");
  const seed = ticketSeedHex.trim();
  if (/^[0-9a-fA-F]{64}$/.test(seed)) return Buffer.from(hkdfSync("sha256", Buffer.from(seed, "hex"), "c0mpute-train", "c0mpute-train-serving-master-v1", 32));
  return null;
}

const aad = (jobId: string) => Buffer.from(`c0train-serving-v1\n${jobId}`, "utf8");

/** Seal the keys to one job (AES-256-GCM, job id as associated data). */
export function sealKeys(master: Buffer, jobId: string, keys: ServingKeys): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", master, iv);
  c.setAAD(aad(jobId));
  const ct = Buffer.concat([c.update(JSON.stringify(keys), "utf8"), c.final()]);
  return `k1.${Buffer.concat([iv, ct, c.getAuthTag()]).toString("base64url")}`;
}

export function openKeys(master: Buffer, jobId: string, sealed: string): ServingKeys {
  if (!sealed.startsWith("k1.")) throw new Error("not sealed serving keys");
  const box = Buffer.from(sealed.slice(3), "base64url");
  if (box.length < 29) throw new Error("sealed serving keys too short");
  const d = createDecipheriv("aes-256-gcm", master, box.subarray(0, 12));
  d.setAAD(aad(jobId));
  d.setAuthTag(box.subarray(box.length - 16));
  return JSON.parse(Buffer.concat([d.update(box.subarray(12, box.length - 16)), d.final()]).toString("utf8")) as ServingKeys;
}

/**
 * The keys a body names: `{keys: {"<file>": "<data key>" | "<storage link …#k=…>"}}`.
 * Refs come from the job's own artifacts (a link's object id must match).
 */
export function parseGrant(body: unknown, artifacts: { name: string; ref: string }[]): ServingKeys {
  const keys = (body && typeof body === "object" ? (body as { keys?: unknown }).keys : null) as Record<string, unknown> | null;
  if (!keys || typeof keys !== "object" || Array.isArray(keys)) throw new Error('body must be {"keys": {"adapter_model.safetensors": "<key or c0mpute storage link>", ...}}');
  const out: ServingKeys = {};
  for (const [name, v] of Object.entries(keys)) {
    if (!KEYED_FILES.has(name)) throw new Error(`keys may name only ${SERVE_FILES.join(", ")}, not ${JSON.stringify(name).slice(0, 60)}`);
    const art = artifacts.find((a) => a.name === name);
    if (!art) throw new Error(`this job has no ${name} artifact`);
    if (typeof v !== "string") throw new Error(`${name}: give the data key or the link \`c0mpute storage link ${art.ref}\` prints`);
    let key = v.trim();
    const hash = key.indexOf("#k=");
    if (hash >= 0) {
      const id = key.match(/\/p\/([0-9a-f]{20})\//)?.[1];
      if (id && `c0p1:${id}` !== art.ref) throw new Error(`${name}: that link opens another object, not ${art.ref}`);
      key = key.slice(hash + 3).split("&")[0]!;
    }
    if (!KEY.test(key)) throw new Error(`${name}: not a c0mpute storage data key`);
    out[name as ServeFile] = { ref: art.ref, key };
  }
  if (!out["adapter_model.safetensors"]) throw new Error("keys must include adapter_model.safetensors");
  if (artifacts.some((a) => a.name === "adapter_config.json") && !out["adapter_config.json"]) throw new Error("keys must include adapter_config.json too (the worker cannot load the adapter without it)");
  return out;
}

/** The keys the box reported at finish, for the files it uploaded. */
export function keysFromFinish(list: unknown[]): ServingKeys | null {
  const out: ServingKeys = {};
  for (const a of list) {
    const o = (a && typeof a === "object" ? a : {}) as Record<string, unknown>;
    if (typeof o.name === "string" && KEYED_FILES.has(o.name) && typeof o.ref === "string" && REF.test(o.ref) && typeof o.key === "string" && KEY.test(o.key)) {
      out[o.name as ServeFile] = { ref: o.ref, key: o.key };
    }
  }
  return out["adapter_model.safetensors"] ? out : null;
}

// ── the adapter ────────────────────────────────────────────────────────

const sha256Ref = (b: Uint8Array) => `sha256:${createHash("sha256").update(b).digest("hex")}`;

/**
 * text.rs adapter_cache_key: sha256 over every SERVE_FILE, in order, as
 * `name \0 sha256:<hex> \n` (or `-` when absent). Returns it with the
 * weights' hash.
 */
export function adapterDigest(files: Partial<Record<ServeFile, Uint8Array>>): { digest: string; adapter_hash: string } {
  const w = files["adapter_model.safetensors"];
  if (!w) throw new Error("no adapter_model.safetensors");
  const h = createHash("sha256");
  for (const f of SERVE_FILES) {
    const b = files[f];
    h.update(f, "utf8");
    h.update(Buffer.from([0]));
    h.update(b ? sha256Ref(b) : "-", "utf8");
    h.update("\n", "utf8");
  }
  return { digest: h.digest("hex"), adapter_hash: sha256Ref(w) };
}

// ── the request ────────────────────────────────────────────────────────

export type InferMessage = { role: "system" | "user" | "assistant"; content: string };

export class ServeError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

function textOf(content: unknown): string | null {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const p of content) {
      if (typeof p === "string") parts.push(p);
      else if (p && typeof p === "object" && (p as { type?: unknown }).type === "text" && typeof (p as { text?: unknown }).text === "string") parts.push((p as { text: string }).text);
      else return null;
    }
    return parts.join("\n");
  }
  return null;
}

/**
 * The chat body as the worker takes it: role + content strings only, at most
 * MAX_MESSAGES (oldest non-system turns dropped first) and MAX_PROMPT_BYTES.
 * `systemPrompt` (the job's) leads when the caller sends no system message.
 */
export function inferRequest(raw: Record<string, unknown>, systemPrompt: string | null): { messages: InferMessage[]; max_new_tokens: number; stream: boolean; include_usage: boolean } {
  if (Array.isArray(raw.tools) && raw.tools.length) throw new ServeError(400, "bad_request", "fine-tuned adapters do not take tools; drop `tools`");
  if (!Array.isArray(raw.messages) || raw.messages.length === 0) throw new ServeError(400, "bad_request", "messages must be a non-empty array");
  let msgs: InferMessage[] = [];
  for (const m of raw.messages as unknown[]) {
    const o = (m && typeof m === "object" ? m : {}) as Record<string, unknown>;
    const role = o.role === "developer" ? "system" : o.role;
    if (role !== "system" && role !== "user" && role !== "assistant") throw new ServeError(400, "bad_request", `fine-tuned adapters take system, user and assistant messages, not ${JSON.stringify(o.role)}`);
    const content = textOf(o.content);
    if (content === null) throw new ServeError(400, "bad_request", "fine-tuned adapters read text only (message content must be a string or text parts)");
    if (role === "assistant" && !content) continue;
    msgs.push({ role, content });
  }
  if (systemPrompt && !msgs.some((m) => m.role === "system")) msgs.unshift({ role: "system", content: systemPrompt });
  const bytes = (l: InferMessage[]) => l.reduce((n, m) => n + Buffer.byteLength(m.content, "utf8"), 0);
  while ((msgs.length > MAX_MESSAGES || bytes(msgs) > MAX_PROMPT_BYTES) && msgs.filter((m) => m.role !== "system").length > 1) {
    const i = msgs.findIndex((m) => m.role !== "system");
    msgs = [...msgs.slice(0, i), ...msgs.slice(i + 1)];
  }
  if (msgs.length > MAX_MESSAGES) msgs = msgs.slice(msgs.length - MAX_MESSAGES);
  if (bytes(msgs) > MAX_PROMPT_BYTES) throw new ServeError(400, "bad_request", `the conversation is over the ${MAX_PROMPT_BYTES / 1024} KiB an adapter request may carry`);
  if (!msgs.some((m) => m.role === "user")) throw new ServeError(400, "bad_request", "messages need at least one user message");
  const want = Number(raw.max_completion_tokens ?? raw.max_tokens ?? DEFAULT_NEW_TOKENS);
  const max_new_tokens = Number.isFinite(want) ? Math.max(1, Math.min(MAX_NEW_TOKENS, Math.floor(want))) : DEFAULT_NEW_TOKENS;
  const so = raw.stream_options as { include_usage?: unknown } | undefined;
  return { messages: msgs, max_new_tokens, stream: raw.stream === true, include_usage: so?.include_usage === true };
}

/** Rough token count (4 bytes a token), for billing when the worker gives none. */
export const roughTokens = (s: string) => Math.max(1, Math.ceil(Buffer.byteLength(s, "utf8") / 4));

// ── the response ───────────────────────────────────────────────────────

export type Answer = { text: string; promptTokens: number; completionTokens: number; jobId: string; worker: string; costUsd: number };

/**
 * What an adapter answer cost, on the answer (JSON) or its last chunk (SSE):
 * the Grid meter (lib/grid/policy.ts) records `cost_usd` as the call's spend,
 * so a key's cap counts what was charged, not an estimate.
 */
export function adapterReceipt(a: Answer) {
  return { adapter: true, job_id: a.jobId, worker_peer_id: a.worker, cost_usd: a.costUsd, prompt_tokens: a.promptTokens, completion_tokens: a.completionTokens };
}

export function completionBody(model: string, a: Answer, created = Math.floor(Date.now() / 1000)) {
  return {
    id: `chatcmpl-ft-${a.jobId || randomBytes(6).toString("hex")}`,
    object: "chat.completion",
    created,
    model,
    choices: [{ index: 0, message: { role: "assistant", content: a.text }, finish_reason: "stop" }],
    usage: { prompt_tokens: a.promptTokens, completion_tokens: a.completionTokens, total_tokens: a.promptTokens + a.completionTokens },
    x_c0mpute: adapterReceipt(a),
  };
}

const sseChunk = (id: string, created: number, model: string, delta: Record<string, unknown>, finish: string | null, extra: Record<string, unknown> = {}) =>
  `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`;

/** The stop chunk after an answer: usage when asked for, the receipt always, then [DONE]. */
function sseStop(id: string, created: number, model: string, a: Answer, includeUsage: boolean): string {
  const usage = { prompt_tokens: a.promptTokens, completion_tokens: a.completionTokens, total_tokens: a.promptTokens + a.completionTokens };
  return sseChunk(id, created, model, {}, "stop", { ...(includeUsage ? { usage } : {}), x_c0mpute: adapterReceipt(a) }) + "data: [DONE]\n\n";
}

/**
 * The whole answer as one SSE chunk, then stop and [DONE]: only for a gateway
 * or worker that cannot stream (an older release); see streamedSse.
 */
export function completionSse(model: string, a: Answer, includeUsage: boolean, created = Math.floor(Date.now() / 1000)): string {
  const id = `chatcmpl-ft-${a.jobId || randomBytes(6).toString("hex")}`;
  return sseChunk(id, created, model, { role: "assistant", content: a.text }, null) + sseStop(id, created, model, a, includeUsage);
}

/** One line of the gateway's NDJSON answer stream (speech_gateway.rs text_infer_streamed). */
export type GatewayEvent = Record<string, unknown> & { type?: unknown };

/** NDJSON lines from a body as objects (blank or non-object lines skipped); cancels the body when the reader stops early. */
export async function* ndjsonEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<GatewayEvent> {
  const reader = body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const parse = (line: string): GatewayEvent | null => {
    const t = line.trim();
    if (!t.startsWith("{")) return null;
    try {
      const v = JSON.parse(t) as unknown;
      return v && typeof v === "object" && !Array.isArray(v) ? (v as GatewayEvent) : null;
    } catch {
      return null;
    }
  };
  let ended = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const ev = parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        if (ev) yield ev;
      }
    }
    ended = true;
    const last = parse(buf + dec.decode());
    if (last) yield last;
  } finally {
    if (!ended) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/**
 * The gateway's answer stream as OpenAI chat.completion.chunk SSE: each
 * `delta` line is sent on as it arrives; `done` is settled (`settle` bills it)
 * and closes with the stop chunk; `error` (or a stream that ends early)
 * closes with an error chunk and nothing is billed.
 */
export function streamedSse(
  model: string,
  events: AsyncIterable<GatewayEvent>,
  settle: (done: GatewayEvent) => Promise<Answer>,
  includeUsage: boolean,
  log: (l: string) => void = () => {},
  created = Math.floor(Date.now() / 1000),
): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  const id = `chatcmpl-ft-${randomBytes(8).toString("hex")}`;
  const it = events[Symbol.asyncIterator]();
  let first = true;
  let finished = false;
  const fail = (ctl: ReadableStreamDefaultController<Uint8Array>, status: number, code: string, message: string) => {
    finished = true;
    // cost 0 on the error chunk: a Grid key is not charged for an answer that never finished.
    ctl.enqueue(enc.encode(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [], error: { message, type: "c0mpute_error", code, status }, x_c0mpute: { adapter: true, cost_usd: 0 } })}\n\ndata: [DONE]\n\n`));
    ctl.close();
  };
  return new ReadableStream<Uint8Array>({
    async pull(ctl) {
      if (finished) return;
      for (;;) {
        let next: IteratorResult<GatewayEvent>;
        try {
          next = await it.next();
        } catch (e) {
          return fail(ctl, 502, "adapter_infer_failed", `the adapter answer stream broke: ${e instanceof Error ? e.message : e}`);
        }
        if (next.done) return fail(ctl, 502, "adapter_infer_failed", "the adapter gateway ended the stream without an answer");
        const ev = next.value;
        if (ev.type === "delta") {
          if (typeof ev.text !== "string" || !ev.text) continue;
          ctl.enqueue(enc.encode(sseChunk(id, created, model, first ? { role: "assistant", content: ev.text } : { content: ev.text }, null)));
          first = false;
          return;
        }
        if (ev.type === "error") {
          return fail(ctl, Number(ev.status) || 502, String(ev.error ?? "adapter_infer_failed"), `the adapter worker did not answer: ${String(ev.detail ?? ev.error ?? "unknown error")}`);
        }
        if (ev.type === "done") {
          if (ev.ok !== true || typeof ev.text !== "string") return fail(ctl, 502, "adapter_infer_failed", `the adapter worker did not answer: ${String(ev.detail ?? ev.error ?? "no text")}`);
          let a: Answer;
          try {
            a = await settle(ev);
          } catch (e) {
            log(`train: streamed adapter answer could not be settled: ${e instanceof Error ? e.message : e}`);
            return fail(ctl, 502, "adapter_infer_failed", "the adapter answer could not be settled");
          }
          finished = true;
          ctl.enqueue(enc.encode((first ? sseChunk(id, created, model, { role: "assistant", content: "" }, null) : "") + sseStop(id, created, model, a, includeUsage)));
          ctl.close();
          return;
        }
      }
    },
    async cancel() {
      finished = true;
      await it.return?.().catch(() => {});
    },
  });
}

// ── the service ────────────────────────────────────────────────────────

export type Price = { inPerM: number; outPerM: number };
/**
 * The gateway's answer: JSON (`body`), or, for a streamed request the
 * gateway and worker could stream, `events` (NDJSON lines) with an empty body.
 */
export type GatewayAnswer = { status: number; body: Record<string, unknown>; events?: AsyncIterable<GatewayEvent> };

export type ServingDeps = {
  /** Sealed keys and the remembered digest for a job, or null. */
  load(jobId: string): Promise<{ sealed: string; digest: string | null; adapter_hash: string | null } | null>;
  remember(jobId: string, digest: string, adapterHash: string): Promise<void>;
  master: () => Buffer | null;
  /** Fetch a c0mpute storage object and open it with its data key (multipart parts included). */
  openObject(ref: string, key: string): Promise<Uint8Array>;
  /** POST the speech gateway's /v1/text/infer (`stream`: ask for NDJSON); null when no gateway is configured. */
  gateway: ((body: Record<string, unknown>, signal?: AbortSignal, opts?: { stream?: boolean }) => Promise<GatewayAnswer>) | null;
  price(baseModel: string): Promise<Price>;
  balance(subject: string): Promise<number | null>;
  charge(subject: string, body: { idem_key: string; kind: string; cost_usd: number; provider: string; meta: Record<string, unknown> }): Promise<{ charged?: boolean; reason?: string; error?: string }>;
  topUpUrl: string;
  siteUrl: string;
  log?: (line: string) => void;
};

/**
 * One chat's outcome: the whole `answer` (JSON, or one SSE chunk when
 * `stream`), or `sse`, the token stream already flowing (billed at its end).
 */
export type ChatResult =
  | { answer: Answer; sse: null; stream: boolean; includeUsage: boolean }
  | { answer: null; sse: ReadableStream<Uint8Array>; stream: true; includeUsage: boolean };

export type ServeJob = { id: string; base_model: string; coinpay_sub: string; artifacts: { name: string; ref: string }[]; lora: Record<string, unknown> };

/** Opened adapters kept in memory, newest last (a couple: they can be tens of MiB). */
const OPEN_CACHE_MAX = 2;

export function createAdapterServing(d: ServingDeps) {
  const log = d.log ?? ((l: string) => console.warn(l));
  const opened = new Map<string, Partial<Record<ServeFile, Uint8Array>>>();

  async function files(jobId: string, keys: ServingKeys): Promise<Partial<Record<ServeFile, Uint8Array>>> {
    const hit = opened.get(jobId);
    if (hit) {
      opened.delete(jobId);
      opened.set(jobId, hit);
      return hit;
    }
    const out: Partial<Record<ServeFile, Uint8Array>> = {};
    for (const f of SERVE_FILES) {
      const k = keys[f];
      if (!k) continue;
      try {
        out[f] = await d.openObject(k.ref, k.key);
      } catch (e) {
        throw new ServeError(502, "adapter_unreadable", `could not read ${f} (${k.ref}) from c0mpute storage: ${e instanceof Error ? e.message : e}`);
      }
    }
    opened.set(jobId, out);
    while (opened.size > OPEN_CACHE_MAX) opened.delete(opened.keys().next().value!);
    return out;
  }

  return {
    /** Answer one chat from the job's adapter. `user.coinpay_sub` pays. */
    async chat(user: { id: string; coinpay_sub?: string | null }, job: ServeJob, model: string, raw: Record<string, unknown>, signal?: AbortSignal): Promise<ChatResult> {
      const sp = typeof job.lora?.system_prompt === "string" && job.lora.system_prompt ? job.lora.system_prompt : null;
      const req = inferRequest(raw, sp);
      const subject = user.coinpay_sub ?? null;
      if (!subject) throw new ServeError(402, "payment_required", "chatting with a fine-tuned adapter is billed to your c0mpute balance: link a CoinPay account first", { top_up_url: d.topUpUrl });
      const price = await d.price(job.base_model);
      const promptTokens = req.messages.reduce((n, m) => n + roughTokens(m.content), 0);
      const most = (promptTokens * price.inPerM + req.max_new_tokens * price.outPerM) / 1e6;
      const bal = await d.balance(subject);
      if (bal !== null && bal < most) throw new ServeError(402, "insufficient_balance", `this chat can cost up to $${most.toFixed(6)} and your balance is $${bal.toFixed(6)}`, { top_up_url: d.topUpUrl });

      if (!d.gateway) throw new ServeError(503, "no_adapter_worker", "no adapter gateway is configured on this server (C0MPUTE_TEXT_INFER_URL), so no worker can be reached for infernet.text.infer");
      const master = d.master();
      if (!master) throw new ServeError(503, "adapter_serving_not_configured", "this server keeps no master key for adapter serving (C0MPUTE_TRAIN_KEY or C0MPUTE_STORAGE_TICKET_KEY)");
      const row = await d.load(job.id);
      const adapterArt = job.artifacts.find((a) => a.name === "adapter_model.safetensors");
      if (!row) {
        throw new ServeError(409, "adapter_key_missing", `${model} was sealed only to your storage identity, so c0mpute.com cannot load it for serving yet. Grant it the keys: run \`c0mpute storage link ${adapterArt?.ref ?? "<adapter ref>"}\` (and the same for adapter_config.json${job.artifacts.some((a) => a.name === "manifest.json") ? " and manifest.json" : ""}), then POST ${d.siteUrl}/api/v1/train/${job.id}/serving-key with {"keys": {"adapter_model.safetensors": "<link>", "adapter_config.json": "<link>"}}.`, { grant_url: `${d.siteUrl}/api/v1/train/${job.id}/serving-key`, artifacts: job.artifacts.filter((a) => KEYED_FILES.has(a.name)) });
      }
      const keys = openKeys(master, job.id, row.sealed);

      let digest = row.digest;
      let adapterHash = row.adapter_hash;
      let bundle: Partial<Record<ServeFile, Uint8Array>> | null = null;
      if (!digest || !adapterHash) {
        bundle = await files(job.id, keys);
        ({ digest, adapter_hash: adapterHash } = adapterDigest(bundle));
        await d.remember(job.id, digest, adapterHash).catch(() => {});
      }
      const call = async (withFiles: boolean) => {
        const body: Record<string, unknown> = { adapter_hash: adapterHash, adapter_digest: digest, base_model: job.base_model, messages: req.messages, max_new_tokens: req.max_new_tokens, timeout_ms: 240_000 };
        if (withFiles) {
          bundle ??= await files(job.id, keys);
          body.adapter_files = Object.fromEntries(Object.entries(bundle).map(([k, v]) => [k, Buffer.from(v).toString("base64")]));
        }
        try {
          return await d.gateway!(body, signal, req.stream ? { stream: true } : undefined);
        } catch (e) {
          if (signal?.aborted) throw e;
          throw new ServeError(503, "no_adapter_worker", `the adapter gateway is unreachable: ${e instanceof Error ? e.message : e}`);
        }
      };
      let r = await call(bundle !== null);
      if (r.status === 409 && r.body.error === "adapter_unknown") r = await call(true);
      if (r.status === 404 || r.status === 405) throw new ServeError(503, "no_adapter_worker", "the adapter gateway does not serve /v1/text/infer yet (it needs the c0mpute release with fine-tune serving)");
      if (r.status === 503 || r.body.error === "no_adapter_worker") {
        throw new ServeError(503, "no_adapter_worker", `no worker serving infernet.text.infer for ${job.base_model} is online: ${String(r.body.detail ?? "nobody bid")}`, { workload: "infernet.text.infer", base_model: job.base_model });
      }
      // Bill one finished answer: the network's posted price for the base
      // model, as Infernet usage kind chat.adapter (the node that generated
      // it earns it, minus the house fee), like any chat.
      const settle = async (b: Record<string, unknown>): Promise<Answer> => {
        const text = String(b.text ?? "");
        const tok = Number(b.tokens);
        const completionTokens = Number.isFinite(tok) && tok > 0 ? Math.floor(tok) : roughTokens(text);
        const costUsd = Math.max(0.000001, Math.round(((promptTokens * price.inPerM + completionTokens * price.outPerM) / 1e6) * 1e6) / 1e6);
        const jobId = String(b.job_id ?? "");
        const worker = String(b.worker_peer_id ?? "");
        const c = !PEER.test(worker)
          ? { error: `the gateway named no serving node (${JSON.stringify(worker).slice(0, 80)})` }
          : await d.charge(subject, {
          idem_key: `ft:${job.id}:${jobId || randomBytes(8).toString("hex")}`,
          kind: KIND,
          cost_usd: costUsd,
          provider: `c0mpute:${worker}`,
          meta: { c0mpute_user: user.id, train_job: job.id, base_model: job.base_model, prompt_tokens: promptTokens, completion_tokens: completionTokens, worker, network_job: jobId },
        }).catch((e): { charged?: boolean; reason?: string; error?: string } => ({ error: e instanceof Error ? e.message : String(e) }));
        if (!c.charged) log(`train: adapter chat ${job.id} served but not charged ($${costUsd}): ${c.error ?? c.reason ?? "unknown"}`);
        return { text, promptTokens, completionTokens, jobId, worker, costUsd };
      };
      if (r.status === 200 && r.events) {
        return { answer: null, sse: streamedSse(model, r.events, settle, req.include_usage, log), stream: true, includeUsage: req.include_usage };
      }
      if (r.status !== 200 || r.body.ok !== true || typeof r.body.text !== "string") {
        throw new ServeError(502, "adapter_infer_failed", `the adapter worker did not answer: ${String(r.body.detail ?? r.body.error ?? `gateway HTTP ${r.status}`)}`);
      }
      return { answer: await settle(r.body), sse: null, stream: req.stream, includeUsage: req.include_usage };
    },
  };
}

export type AdapterServing = ReturnType<typeof createAdapterServing>;

/** The posted price row for a model in Infernet's /api/v1/pricing body, else its default price. */
export function priceFrom(table: unknown, model: string): Price {
  const t = (table && typeof table === "object" && "data" in (table as object) ? (table as { data: unknown }).data : table) as { default_model_price?: { input_per_m_usd?: unknown; output_per_m_usd?: unknown }; models?: unknown[] } | null;
  const row = (Array.isArray(t?.models) ? t!.models : []).find((r) => r && typeof r === "object" && (r as { model?: unknown }).model === model) as { input_per_m_usd?: unknown; output_per_m_usd?: unknown } | undefined;
  const pick = (v: unknown, dflt: number) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : dflt);
  const def = { inPerM: pick(t?.default_model_price?.input_per_m_usd, 0.03), outPerM: pick(t?.default_model_price?.output_per_m_usd, 0.12) };
  return row ? { inPerM: pick(row.input_per_m_usd, def.inPerM), outPerM: pick(row.output_per_m_usd, def.outPerM) } : def;
}
