// Server wiring for managed fine-tuning (DIP 0056). No "server-only" import,
// so instrumentation.ts can load it for the ticker.
//
// Env (c0mpute--prod vault):
//   C0MPUTE_TRAIN=0                      switch the ticker off
//   C0MPUTE_TRAIN_DRY_RUN=1              every create answers with its plan; nothing is rented
//   C0MPUTE_TRAIN_SETUP_FEE_USD          per-job fee charged once training starts (default 0; Anthony's call)
//   C0MPUTE_TRAIN_MAX_COST_USD           the highest max_cost_usd a job may set (default 100)
//   C0MPUTE_TRAIN_MAX_HOURS              GPU hours any one job may run (default 24)
//   C0MPUTE_TRAIN_MAX_DATASET_BYTES      dataset cap (default 16 MiB)
//   C0MPUTE_TRAIN_BASE_MODELS            comma list of allowed base models (default: any Hugging Face id)
//   C0MPUTE_TRAIN_TOKENS_PER_SECOND      throughput used for the estimate (default 1500)
//   C0MPUTE_TRAIN_SSH_PUBKEY             a key to put on the boxes for debugging (default: a throwaway key)
//   C0MPUTE_TRAIN_KEY                    64 hex: master key adapter serving keys are sealed under (default: derived from C0MPUTE_STORAGE_TICKET_KEY)
//   C0MPUTE_TRAIN_STORAGE_GATEWAY        where sealed adapter objects are read back (default: C0MPUTE_STORAGE_INGEST_URL)
//   C0MPUTE_TEXT_INFER_URL / _TOKEN      the speech gateway (`c0mpute speech serve`) whose /v1/text/infer serves adapters
//                                        (default: C0MPUTE_SCREENSHOT_URL / C0MPUTE_CAPTCHA_URL and their tokens)
// The hourly GPU price and margin are lib/gpu-cloud's (C0MPUTE_GPU_MARGIN, C0MPUTE_GPU_MAX_COST_PER_HOUR).

import { openSealed } from "@profullstack/c0mpute-sealed";
import { balanceFor, cloudSql, env, infernet, json, siteUrl, storageIngestUrl, storageStore } from "../chat/server";
import { StorageError } from "../chat/storage";
import { charge } from "../rentals/charge";
import { gpuService } from "../gpu-cloud/server";
import { GpuRentalError } from "../gpu-cloud/service";
import { safeFetch, ToolNetError } from "../tools/net";
import { createTrainService, DEFAULT_MAX_COST_USD, DEFAULT_MAX_DATASET_BYTES, DEFAULT_MAX_HOURS, DEFAULT_TOKENS_PER_SECOND, TrainError, type TrainService } from "./service";
import { createAdapterServing, completionBody, completionSse, ndjsonEvents, priceFrom, ServeError, servingMaster, type AdapterServing, type GatewayAnswer, type Price } from "./serving";
import { createTrainStore, type TrainStore } from "./store";

const numEnv = (name: string, d: number, lo: number, hi: number) => {
  const n = Number(env(name));
  return env(name) && Number.isFinite(n) && n >= lo && n <= hi ? n : d;
};

/** Hugging Face model lookup: true / false, or null when it cannot be told. */
async function hfModelExists(id: string): Promise<boolean | null> {
  try {
    const r = await fetch(`https://huggingface.co/api/models/${id.split("/").map(encodeURIComponent).join("/")}`, { signal: AbortSignal.timeout(6000), cache: "no-store" });
    if (r.ok) return true;
    if (r.status === 404 || r.status === 401) return false;
    return null;
  } catch {
    return null;
  }
}

async function fetchDataset(url: string, maxBytes: number): Promise<Uint8Array> {
  try {
    const r = await safeFetch(url, {}, { maxBytes: maxBytes + 1, timeoutMs: 30_000 });
    if (r.status !== 200) throw new Error(`it answered HTTP ${r.status}`);
    if (r.truncated || r.bytes.length > maxBytes) throw new Error(`it is over the ${(maxBytes / 1048576).toFixed(0)} MiB limit`);
    return r.bytes;
  } catch (e) {
    if (e instanceof ToolNetError) throw new Error(e.message);
    throw e;
  }
}

const master = () => servingMaster(env("C0MPUTE_TRAIN_KEY"), env("C0MPUTE_STORAGE_TICKET_KEY"));

/** Read a c0mpute storage object back from the gateway and open it (multipart parts too), in memory. */
async function openObject(ref: string, key: string): Promise<Uint8Array> {
  const gateway = (env("C0MPUTE_TRAIN_STORAGE_GATEWAY") || storageIngestUrl()).replace(/\/$/, "");
  const fetchObject = async (siteId: string) => {
    const r = await fetch(`${gateway}/s/${siteId}/o`, { cache: "no-store", signal: AbortSignal.timeout(120_000) });
    if (!r.ok) throw new Error(`storage gateway answered ${r.status} for ${siteId}`);
    return new Uint8Array(await r.arrayBuffer());
  };
  const siteId = ref.replace(/^c0p1:/, "");
  const root = await openSealed(await fetchObject(siteId), key, siteId);
  const parts = Array.isArray(root.meta.parts) ? (root.meta.parts as { site_id: string; key: string }[]) : [];
  if (!parts.length) return root.content;
  const out: Uint8Array[] = [];
  for (const p of parts) out.push((await openSealed(await fetchObject(p.site_id), p.key, p.site_id)).content);
  return Buffer.concat(out);
}

let _store: TrainStore | null = null;
const trainStore = () => (_store ??= createTrainStore(cloudSql));

let _svc: TrainService | null = null;
export const trainService = () =>
  (_svc ??= createTrainService({
    store: trainStore(),
    serving: { master, verify: async (ref, key) => void (await openObject(ref, key)) },
    gpu: {
      offers: (q) => gpuService().offers(q),
      create: (u, b, i) => gpuService().create(u, b, i),
      get: (u, id) => gpuService().get(u, id),
      stop: (u, id) => gpuService().stop(u, id),
      bootProviders: () => ["vast"],
    },
    storage: {
      identity: async (uid) => (await storageStore().identity(uid))?.identity ?? null,
      startUpload: (uid, body, app) => storageStore().startUpload(uid, body, app) as Promise<Record<string, unknown>>,
      completeUpload: (uid, up, body) => storageStore().completeUpload(uid, up, body),
      ingestUrl: storageIngestUrl,
    },
    charge,
    balance: async (sub) => {
      const b = (await balanceFor(sub)) as { total_spendable_usd?: unknown; balance_usd?: unknown } | null;
      const n = Number(b?.total_spendable_usd ?? b?.balance_usd);
      return b && Number.isFinite(n) ? n : null;
    },
    modelExists: hfModelExists,
    fetchDataset,
    siteUrl: siteUrl(),
    topUpUrl: `${siteUrl()}/checkout`,
    limits: () => ({
      maxCostUsd: numEnv("C0MPUTE_TRAIN_MAX_COST_USD", DEFAULT_MAX_COST_USD, 1, 10_000),
      maxDatasetBytes: numEnv("C0MPUTE_TRAIN_MAX_DATASET_BYTES", DEFAULT_MAX_DATASET_BYTES, 1024, 512 * 1024 * 1024),
      baseModels: env("C0MPUTE_TRAIN_BASE_MODELS").split(",").map((s) => s.trim()).filter(Boolean),
    }),
    setupFeeUsd: () => numEnv("C0MPUTE_TRAIN_SETUP_FEE_USD", 0, 0, 1000),
    maxHours: () => numEnv("C0MPUTE_TRAIN_MAX_HOURS", DEFAULT_MAX_HOURS, 1, 720),
    tokensPerSecond: () => numEnv("C0MPUTE_TRAIN_TOKENS_PER_SECOND", DEFAULT_TOKENS_PER_SECOND, 1, 1e7),
    forceDryRun: () => env("C0MPUTE_TRAIN_DRY_RUN") === "1",
    sshKey: () => env("C0MPUTE_TRAIN_SSH_PUBKEY"),
  }));

export function trainErrorResponse(e: unknown) {
  if (e instanceof TrainError) return json({ error: { message: e.message, code: e.code, status: e.status, ...e.extra } }, e.status);
  if (e instanceof GpuRentalError || e instanceof StorageError) {
    const extra = e instanceof GpuRentalError ? e.extra : {};
    return json({ error: { message: e.message, code: e.code, status: e.status, ...extra } }, e.status);
  }
  console.error("train:", e);
  return json({ error: { message: e instanceof Error ? e.message : String(e), code: "internal", status: 500 } }, 500);
}

let priceCache: { at: number; table: unknown } | null = null;
async function postedPrice(model: string): Promise<Price> {
  if (!priceCache || Date.now() - priceCache.at > 10 * 60_000) {
    try {
      const r = await infernet("/api/v1/pricing", { signal: AbortSignal.timeout(8_000), cache: "no-store" });
      if (r.ok) priceCache = { at: Date.now(), table: await r.json() };
    } catch {
      /* keep the last table, else the defaults */
    }
  }
  return priceFrom(priceCache?.table ?? null, model);
}

function inferGateway() {
  const url = (env("C0MPUTE_TEXT_INFER_URL") || env("C0MPUTE_SCREENSHOT_URL") || env("C0MPUTE_CAPTCHA_URL")).replace(/\/$/, "");
  if (!url) return null;
  const token = env("C0MPUTE_TEXT_INFER_TOKEN") || (env("C0MPUTE_TEXT_INFER_URL") ? "" : env("C0MPUTE_SCREENSHOT_URL") ? env("C0MPUTE_SCREENSHOT_TOKEN") || env("C0MPUTE_CAPTCHA_TOKEN") : env("C0MPUTE_CAPTCHA_TOKEN"));
  return async (body: Record<string, unknown>, signal?: AbortSignal, opts?: { stream?: boolean }): Promise<GatewayAnswer> => {
    const s = AbortSignal.timeout(280_000);
    const r = await fetch(`${url}/v1/text/infer`, {
      method: "POST",
      // A gateway that can stream answers NDJSON when it has text to send; an
      // older one ignores the Accept header and answers JSON.
      headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...(opts?.stream ? { accept: "application/x-ndjson, application/json" } : {}) },
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, s]) : s,
    });
    if (r.ok && r.body && (r.headers.get("content-type") ?? "").includes("ndjson")) return { status: r.status, body: {}, events: ndjsonEvents(r.body) };
    const parsed = (await r.json().catch(() => ({}))) as Record<string, unknown>;
    return { status: r.status, body: parsed && typeof parsed === "object" ? parsed : {} };
  };
}

let _serving: AdapterServing | null = null;
const adapterServing = () =>
  (_serving ??= createAdapterServing({
    load: (id) => trainStore().serving(id),
    remember: (id, digest, hash) => trainStore().rememberDigest(id, digest, hash),
    master,
    openObject,
    gateway: inferGateway(),
    price: postedPrice,
    balance: async (sub) => {
      const b = (await balanceFor(sub)) as { total_spendable_usd?: unknown; balance_usd?: unknown } | null;
      const n = Number(b?.total_spendable_usd ?? b?.balance_usd);
      return b && Number.isFinite(n) ? n : null;
    },
    charge,
    topUpUrl: `${siteUrl()}/checkout`,
    siteUrl: siteUrl(),
  }));

let started = false;
/** Advance fine-tuning jobs every minute (from instrumentation.ts). */
export function startTrainJobs(everyMs = 60_000) {
  if (started || env("C0MPUTE_TRAIN") === "0" || !(env("DATABASE_PATH") || env("SQLITE_CLOUD_URL"))) return;
  started = true;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await trainService().tick();
    } catch (e) {
      console.error("train: tick failed", e);
    } finally {
      running = false;
    }
  };
  const first = setTimeout(tick, 30_000);
  (first as { unref?: () => void }).unref?.();
  const t = setInterval(tick, everyMs);
  (t as { unref?: () => void }).unref?.();
}

/**
 * `model: "ft:<base>:<job id>"` on /v1/chat/completions: the owner's finished
 * job answers from its LoRA adapter on a c0mpute worker (lib/train/serving.ts);
 * anyone else's, or an unknown one, 404; an unfinished one, 409; no worker
 * serving infernet.text.infer, 503 no_adapter_worker. Never a paid fallback.
 */
export async function fineTunedChatResponse(user: { id: string; coinpay_sub?: string | null }, raw: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
  const model = String(raw.model);
  try {
    const j = await trainService().resolveModel({ id: user.id, coinpay_sub: user.coinpay_sub ?? null }, model);
    const r = await adapterServing().chat(user, j, model, raw, signal);
    const sse = { "content-type": "text/event-stream; charset=utf-8", "x-accel-buffering": "no" };
    if (r.sse) return new Response(r.sse, { headers: { "cache-control": "no-store", "x-c0mpute-adapter": j.id, "x-c0mpute-stream": "tokens", ...sse } });
    const headers = { "cache-control": "no-store", "x-c0mpute-adapter": j.id, ...(r.answer.worker ? { "x-c0mpute-node": r.answer.worker } : {}) };
    // One chunk: the gateway or the worker cannot stream yet.
    if (r.stream) return new Response(completionSse(model, r.answer, r.includeUsage), { headers: { ...headers, ...sse, "x-c0mpute-stream": "whole" } });
    return json(completionBody(model, r.answer), 200, headers);
  } catch (e) {
    if (e instanceof ServeError) return json({ error: { message: e.message, type: "c0mpute_error", code: e.code, status: e.status, ...e.extra } }, e.status);
    if (e instanceof TrainError) return json({ error: { message: e.message, type: "c0mpute_error", code: e.code, status: e.status } }, e.status);
    return trainErrorResponse(e);
  }
}
