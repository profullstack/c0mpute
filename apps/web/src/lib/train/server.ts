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
// The hourly GPU price and margin are lib/gpu-cloud's (C0MPUTE_GPU_MARGIN, C0MPUTE_GPU_MAX_COST_PER_HOUR).

import { balanceFor, cloudSql, env, json, siteUrl, storageIngestUrl, storageStore } from "../chat/server";
import { StorageError } from "../chat/storage";
import { charge } from "../rentals/charge";
import { gpuService } from "../gpu-cloud/server";
import { GpuRentalError } from "../gpu-cloud/service";
import { safeFetch, ToolNetError } from "../tools/net";
import { createTrainService, DEFAULT_MAX_COST_USD, DEFAULT_MAX_DATASET_BYTES, DEFAULT_MAX_HOURS, DEFAULT_TOKENS_PER_SECOND, TrainError, type TrainService } from "./service";
import { createTrainStore } from "./store";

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

let _svc: TrainService | null = null;
export const trainService = () =>
  (_svc ??= createTrainService({
    store: createTrainStore(cloudSql),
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

/** The 501 a finished adapter gets on /v1/chat/completions until nodes serve adapters. */
export function adapterServingNotLive(model: string, adapterRef: string | null) {
  return json(
    {
      error: {
        message: `${model} finished training, but serving fine-tuned adapters on /v1/chat/completions is not live yet. The adapter is sealed in your c0mpute storage (${adapterRef ?? "no ref"}): fetch it with \`c0mpute storage get ${adapterRef ?? "<ref>"}\` and chat with it locally via \`c0mpute infernet text chat --adapter <dir>\`.`,
        type: "c0mpute_error",
        code: "adapter_serving_not_live",
        status: 501,
        adapter_ref: adapterRef,
      },
    },
    501,
  );
}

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
 * job answers 501 (adapter serving is not live on the network yet); anyone
 * else's, or an unknown one, 404; an unfinished one, 409.
 */
export async function fineTunedChatResponse(user: { id: string; coinpay_sub?: string | null }, model: string): Promise<Response> {
  try {
    const j = await trainService().resolveModel({ id: user.id, coinpay_sub: user.coinpay_sub ?? null }, model);
    return adapterServingNotLive(model, j.adapter_ref);
  } catch (e) {
    if (e instanceof TrainError) return json({ error: { message: e.message, type: "c0mpute_error", code: e.code, status: e.status } }, e.status);
    return trainErrorResponse(e);
  }
}
