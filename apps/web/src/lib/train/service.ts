// Managed fine-tuning (DIP 0056): POST a base model, a JSONL dataset and a
// spending cap; c0mpute rents a GPU for it on the customer's balance, trains
// a LoRA adapter there with the same Infernet peft runner a c0mpute worker
// uses, seals the adapter into the customer's own c0mpute storage, and deletes
// the GPU.
//
// Money: the GPU is rented through lib/gpu-cloud as the CUSTOMER's rental, so
// it is billed exactly like rent-a-GPU (nothing while it boots, then each
// hour charged to the customer's balance as an Infernet usage charge, kind
// rent.gpu, the house spend guard behind each hour). The cap is the rental's
// max_hours = floor((max_cost_usd - setup fee) / hourly price): the box is
// deleted at the end of the last hour the cap pays for. Nothing is ever
// rented on the house's own behalf, and a request whose balance does not
// cover the first hour is refused with 402 before anything is ordered.
// The hourly price is the gpu-cloud price (provider cost x (1 + C0MPUTE_GPU_MARGIN));
// the per-job setup fee (C0MPUTE_TRAIN_SETUP_FEE_USD, default 0) is Anthony's call.
//
// State machine (driven by tick() every minute and by the box's own reports):
//   queued -> renting -> booting -> training -> uploading -> done
//   any active state -> failed | cancelled
// Every terminal state stops the rental (lib/gpu-cloud deletes the box and
// retries the delete until the provider confirms).

import { createHash, generateKeyPairSync, randomBytes, timingSafeEqual } from "node:crypto";
import type { OfferView, GpuRentalView } from "../gpu-cloud/service";
import type { Buyer, Charger } from "../rentals/service";
import { ADAPTER_FILES, agentModule, bootScript, jobConfig, runScript } from "./agent";
import { DatasetError, normalizeDataset, type DatasetReport } from "./dataset";
import { ACTIVE, TERMINAL, type Artifact, type LogLine, type TrainJob, type TrainStatus, type TrainStore } from "./store";
import { parseTrainBody, TrainError, type DatasetSource, type Limits, type TrainSpec } from "./validate";
import { keysFromFinish, parseGrant, sealKeys, type ServingKeys } from "./serving";

export { TrainError };

export const JOB_ID = /^ft_[A-Za-z0-9_-]{16}$/;
export const MAX_ACTIVE_PER_USER = 2;
export const DEFAULT_MAX_COST_USD = 100;
export const DEFAULT_MAX_DATASET_BYTES = 16 * 1024 * 1024;
/** No job runs longer than this many GPU hours, whatever its cap. */
export const DEFAULT_MAX_HOURS = 24;
/** Installing Node, the Infernet CLI, peft and the base model, before the first step (estimate). */
export const SETUP_HOURS = 0.35;
/** Rough peft LoRA throughput on one rented 24 GB GPU, for the estimate only. */
export const DEFAULT_TOKENS_PER_SECOND = 1500;
/** A box that is up but never reports in this long is deleted. */
export const AGENT_BOOT_TIMEOUT_MS = 45 * 60_000;
/** A training box silent this long is deleted. */
export const AGENT_STALL_MS = 20 * 60_000;
export const MAX_LOGS = 500;
export const KIND = "rent.gpu";
export const STORAGE_APP = "c0mpute-train";

export type GpuPort = {
  offers(q: Record<string, unknown>): Promise<{ offers: OfferView[] }>;
  create(user: Buyer, body: Record<string, unknown>, internal: { boot?: string; label?: string }): Promise<GpuRentalView>;
  get(user: Buyer, id: string): Promise<GpuRentalView>;
  stop(user: Buyer, id: string): Promise<GpuRentalView>;
  /** Provider ids that run a boot script (lib/gpu-cloud bootScript: true). */
  bootProviders: () => string[];
};

export type StoragePort = {
  identity(userId: string): Promise<string | null>;
  startUpload(userId: string, body: Record<string, unknown>, app: string): Promise<Record<string, unknown>>;
  completeUpload(userId: string, uploadId: string, body: Record<string, unknown>): Promise<unknown>;
  ingestUrl: () => string;
};

export type TrainDeps = {
  store: TrainStore;
  gpu: GpuPort;
  storage: StoragePort;
  charge: Charger;
  /** The buyer's balance in USD, or null when unknown. */
  balance: (subject: string) => Promise<number | null>;
  /** Does this Hugging Face model exist? null when it cannot be told (then it is not held against the request). */
  modelExists?: (id: string) => Promise<boolean | null>;
  /** Fetch a dataset URL (SSRF-guarded, capped at maxBytes); throws with a message the person can act on. */
  fetchDataset: (url: string, maxBytes: number) => Promise<Uint8Array>;
  siteUrl: string;
  topUpUrl: string;
  limits?: () => Partial<Limits>;
  setupFeeUsd?: () => number;
  maxHours?: () => number;
  tokensPerSecond?: () => number;
  /** C0MPUTE_TRAIN_DRY_RUN=1: every create answers with its plan and rents nothing. */
  forceDryRun?: () => boolean;
  /** An SSH public key for the boxes (C0MPUTE_TRAIN_SSH_PUBKEY); default a fresh throwaway key per job. */
  sshKey?: () => string;
  now?: () => Date;
  log?: (line: string) => void;
  /** Adapter serving (lib/train/serving.ts): the master key serving keys are sealed under, and a check that a key opens its object. */
  serving?: { master: () => Buffer | null; verify: (ref: string, key: string) => Promise<void> };
};

/** `ft:<base>:<job id>`, the model id a finished adapter answers to. */
export const modelIdFor = (base: string, id: string) => `ft:${base}:${id}`;

export function parseModelId(model: unknown): { base: string; id: string } | null {
  if (typeof model !== "string" || !model.startsWith("ft:")) return null;
  const rest = model.slice(3);
  const at = rest.lastIndexOf(":");
  if (at <= 0) return null;
  const base = rest.slice(0, at);
  const id = rest.slice(at + 1);
  return JOB_ID.test(id) && base ? { base, id } : null;
}

/** A throwaway OpenSSH ed25519 public key: the box needs one, nobody keeps the private half. */
export function throwawaySshKey(): string {
  const { publicKey } = generateKeyPairSync("ed25519");
  const raw = (publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32);
  const len = (b: Buffer) => {
    const l = Buffer.alloc(4);
    l.writeUInt32BE(b.length);
    return Buffer.concat([l, b]);
  };
  return `ssh-ed25519 ${Buffer.concat([len(Buffer.from("ssh-ed25519")), len(raw)]).toString("base64")} c0mpute-train`;
}

const sha256 = (v: string | Uint8Array) => createHash("sha256").update(v).digest("hex");
const r2 = (n: number) => Math.round(n * 100) / 100;

export type Quote = {
  offer: { id: string; provider: string; gpu_name: string; gpu_ram_gb: number | null; location: string | null; price_usd_per_hour: number } | null;
  setup_fee_usd: number;
  max_hours: number;
  estimate: { steps: number; tokens: number; hours: number; billed_hours: number; cost_usd: number } | null;
  max_cost_usd: number;
  warnings: string[];
};

export function createTrainService(d: TrainDeps) {
  const now = () => d.now?.() ?? new Date();
  const iso = () => now().toISOString();
  const log = d.log ?? ((l: string) => console.log(l));
  const limits = (): Limits => ({ maxCostUsd: DEFAULT_MAX_COST_USD, maxDatasetBytes: DEFAULT_MAX_DATASET_BYTES, baseModels: [], ...(d.limits?.() ?? {}) });
  const fee = () => Math.max(0, r2(d.setupFeeUsd?.() ?? 0));
  const maxHours = () => Math.max(1, Math.floor(d.maxHours?.() ?? DEFAULT_MAX_HOURS));
  const agentUrl = (id: string) => `${d.siteUrl.replace(/\/$/, "")}/api/v1/train/${id}/agent`;
  const buyerOf = (j: TrainJob): Buyer => ({ id: j.user_id, coinpay_sub: j.coinpay_sub });

  async function resolveDataset(src: DatasetSource, maxBytes: number): Promise<{ corpus: string; report: DatasetReport; source: string }> {
    let input: string | Uint8Array;
    let source: string;
    if (src.kind === "storage") {
      throw new TrainError(
        501,
        "dataset_source_not_supported",
        "dataset.storage_ref is not supported yet: c0mpute storage is sealed to your key, so this site cannot read it. Send the JSONL itself (dataset.jsonl or a multipart upload) or an https dataset.url.",
      );
    }
    if (src.kind === "url") {
      try {
        input = await d.fetchDataset(src.url, maxBytes);
      } catch (e) {
        throw new TrainError(400, "bad_dataset", `dataset.url could not be read: ${e instanceof Error ? e.message : String(e)}`);
      }
      source = `url:${new URL(src.url).host}`;
    } else {
      input = src.jsonl;
      source = "upload";
    }
    try {
      const { corpus, report } = normalizeDataset(input, maxBytes);
      return { corpus, report, source };
    } catch (e) {
      if (e instanceof DatasetError) throw new TrainError(400, "bad_dataset", `dataset: ${e.message}`);
      throw e;
    }
  }

  async function quote(spec: TrainSpec, report: DatasetReport): Promise<Quote> {
    const warnings: string[] = [];
    const boot = new Set(d.gpu.bootProviders());
    const res = await d.gpu.offers({ gpu: spec.gpu.name, num_gpus: 1, min_gpu_ram_gb: spec.gpu.min_gpu_ram_gb, max_usd_per_hour: spec.gpu.max_usd_per_hour ?? undefined, limit: 32, all: "1" });
    const offer = res.offers.filter((o) => o.rentable && boot.has(o.provider)).sort((a, b) => a.price_usd_per_hour - b.price_usd_per_hour)[0] ?? null;
    const f = fee();
    const l = spec.lora;
    const tokens = Math.ceil(report.bytes_out / 4);
    const steps = l.max_steps ?? Math.max(1, Math.ceil((report.records * l.epochs) / l.batch_size));
    const seqTokens = Math.min(tokens * l.epochs, steps * l.batch_size * l.seq_len);
    const hours = Math.round((SETUP_HOURS + seqTokens / (d.tokensPerSecond?.() ?? DEFAULT_TOKENS_PER_SECOND) / 3600) * 100) / 100;
    if (!offer) {
      warnings.push("no rentable GPU matches right now (try a lower gpu.min_gpu_ram_gb, another gpu.name or a higher gpu.max_usd_per_hour)");
      return { offer: null, setup_fee_usd: f, max_hours: 0, estimate: null, max_cost_usd: spec.max_cost_usd, warnings };
    }
    const price = offer.price_usd_per_hour;
    const capHours = Math.min(Math.floor((spec.max_cost_usd - f + 1e-9) / price), maxHours());
    const billed = Math.max(1, Math.ceil(hours));
    if (capHours >= 1 && billed > capHours) warnings.push(`the estimate (${billed} GPU hour(s)) is over what max_cost_usd pays for (${capHours}): the GPU is deleted at the cap and the job fails, keeping any checkpoint already sealed`);
    return {
      offer: { id: offer.id, provider: offer.provider, gpu_name: offer.gpu_name, gpu_ram_gb: offer.gpu_ram_gb, location: offer.location, price_usd_per_hour: price },
      setup_fee_usd: f,
      max_hours: Math.max(0, capHours),
      estimate: { steps, tokens, hours, billed_hours: billed, cost_usd: r2(billed * price + f) },
      max_cost_usd: spec.max_cost_usd,
      warnings,
    };
  }

  function view(j: TrainJob, opts: { full?: boolean } = {}) {
    return {
      id: j.id,
      status: j.status,
      model: j.status === "done" ? modelIdFor(j.base_model, j.id) : null,
      model_id: modelIdFor(j.base_model, j.id),
      base_model: j.base_model,
      name: j.name,
      dataset: { source: j.dataset_source, sha256: j.dataset_sha256, ...j.dataset_report },
      lora: j.lora,
      gpu: { name: j.gpu_name, offer_id: j.offer_id, price_usd_per_hour: j.price_usd_per_hour, rental_id: j.rental_id },
      max_cost_usd: j.max_cost_usd,
      max_hours: j.max_hours,
      setup_fee_usd: j.fee_usd,
      cost_usd: j.charged_usd,
      progress: j.progress,
      checkpoints: j.checkpoints,
      artifacts: j.artifacts,
      adapter_ref: j.adapter_ref,
      error: j.error,
      created_at: j.created_at,
      booted_at: j.booted_at,
      finished_at: j.finished_at,
      ...(opts.full ? { logs: j.logs.slice(-200) } : {}),
    };
  }
  type JobView = ReturnType<typeof view>;

  async function owned(user: Buyer, id: string): Promise<TrainJob> {
    const j = JOB_ID.test(id) ? await d.store.get(id) : null;
    if (!j || j.user_id !== user.id) throw new TrainError(404, "not_found", `no fine-tuning job ${id} on this account`);
    return j;
  }

  /** End a job: record it, drop the corpus, stop the rental (lib/gpu-cloud deletes the box). */
  async function finish(j: TrainJob, status: Extract<TrainStatus, "done" | "failed" | "cancelled">, error: string | null, patch: Partial<TrainJob> = {}): Promise<TrainJob> {
    const t = iso();
    const line: LogLine = { at: t, type: status, message: error ?? status };
    const next = await d.store.update(j.id, { ...patch, status, error: status === "done" ? null : error, finished_at: t, logs: [...j.logs, line].slice(-MAX_LOGS) }, ACTIVE);
    const cur = next ?? (await d.store.get(j.id)) ?? j;
    await d.store.dropCorpus(j.id).catch(() => {});
    await stopRental(cur);
    return cur;
  }

  async function stopRental(j: TrainJob): Promise<void> {
    if (!j.rental_id) return;
    try {
      const r = await d.gpu.stop(buyerOf(j), j.rental_id);
      const charged = r2(r.charged_usd + (j.fee_charged ? j.fee_usd : 0));
      if (charged !== j.charged_usd) await d.store.update(j.id, { charged_usd: charged });
    } catch (e) {
      log(`train: stop rental ${j.rental_id} for ${j.id} failed (the tick retries): ${e instanceof Error ? e.message : e}`);
    }
  }

  /** queued -> renting: order the GPU as the customer's rental, capped at max_hours. */
  async function rent(j: TrainJob, token: string | null): Promise<TrainJob> {
    if (!token) return finish(j, "failed", "the job lost its agent token before renting (nothing charged)");
    try {
      const r = await d.gpu.create(
        buyerOf(j),
        { offer_id: j.offer_id, ssh_key: d.sshKey?.() || throwawaySshKey(), hours: j.max_hours, image: "pytorch", min_gpu_ram_gb: (j.gpu_prefs as { min_gpu_ram_gb?: number }).min_gpu_ram_gb ?? 0 },
        { boot: bootScript(agentUrl(j.id), token), label: `train ${j.id}` },
      );
      return (await d.store.update(j.id, { status: "renting", rental_id: r.id, gpu_name: r.gpu_name, price_usd_per_hour: r.price_usd_per_hour }, ["queued"])) ?? j;
    } catch (e) {
      const status = (e as { status?: number }).status;
      const code = (e as { code?: string }).code;
      const msg = e instanceof Error ? e.message : String(e);
      const failed = await finish(j, "failed", `could not rent the GPU (nothing charged): ${msg}`);
      if (status && code) throw new TrainError(status, code, msg, { ...((e as { extra?: Record<string, unknown> }).extra ?? {}), job: view(failed) });
      throw e;
    }
  }

  async function step(j: TrainJob): Promise<void> {
    const t = now().getTime();
    if (j.status === "queued") {
      // A queued job that was not rented inline (the server restarted between insert and rent).
      await finish(j, "failed", "the GPU was never ordered (nothing charged); submit the job again");
      return;
    }
    if (!j.rental_id) {
      await finish(j, "failed", "no GPU rental on record (nothing charged)");
      return;
    }
    let r: GpuRentalView;
    try {
      r = await d.gpu.get(buyerOf(j), j.rental_id);
    } catch (e) {
      if ((e as { status?: number }).status === 404) await finish(j, "failed", "the GPU rental is gone");
      return;
    }
    const charged = r2(r.charged_usd + (j.fee_charged ? j.fee_usd : 0));
    if (charged !== j.charged_usd) j = (await d.store.update(j.id, { charged_usd: charged })) ?? j;
    if (r.status === "failed") {
      await finish(j, "failed", `the GPU did not start: ${r.error ?? "provider error"}`);
      return;
    }
    if (r.status === "expired") {
      const kept = j.checkpoints.filter((c) => c.ref).length;
      await finish(j, "failed", `max_cost_usd ($${j.max_cost_usd}) was reached after ${r.hours_paid} GPU hour(s) before training finished${kept ? `; ${kept} checkpoint(s) are in your storage` : ""}`);
      return;
    }
    if (r.status === "stopped" || r.status === "stopping") {
      await finish(j, "failed", `the GPU was stopped${r.error ? `: ${r.error}` : ""}`);
      return;
    }
    if (j.status === "renting" && r.status === "running") {
      j = (await d.store.update(j.id, { status: "booting", booted_at: new Date(t).toISOString() }, ["renting"])) ?? j;
    }
    const seen = Date.parse(j.agent_seen_at ?? "") || 0;
    if (j.status === "booting" && !seen && j.booted_at && t - Date.parse(j.booted_at) > AGENT_BOOT_TIMEOUT_MS) {
      await finish(j, "failed", "the trainer never started on the GPU (no report in 45 minutes); the GPU was deleted");
      return;
    }
    if ((j.status === "training" || j.status === "uploading" || j.status === "booting") && seen && t - seen > AGENT_STALL_MS) {
      await finish(j, "failed", "the trainer stopped reporting for 20 minutes; the GPU was deleted");
    }
  }

  async function agentJob(id: string, token: string): Promise<TrainJob> {
    const j = JOB_ID.test(id) ? await d.store.get(id) : null;
    const want = j ? Buffer.from(j.token_hash, "hex") : Buffer.alloc(32);
    const got = Buffer.from(sha256(token || "-"), "hex");
    if (!j || !timingSafeEqual(want, got)) throw new TrainError(401, "unauthorized", "bad agent token");
    if (TERMINAL.includes(j.status)) throw new TrainError(410, "job_over", `this job is ${j.status}`);
    return j;
  }

  return {
    view,
    quote,

    /** POST /api/v1/train. Dry runs (body dry_run or C0MPUTE_TRAIN_DRY_RUN=1) validate and quote, and rent nothing. */
    async create(user: Buyer, body: unknown): Promise<{ dry_run: true; plan: Record<string, unknown> } | { dry_run: false; job: JobView }> {
      const lim = limits();
      const spec = parseTrainBody(body, lim);
      const ds = await resolveDataset(spec.dataset, lim.maxDatasetBytes);
      if (d.modelExists) {
        const ok = await d.modelExists(spec.base_model).catch(() => null);
        if (ok === false) throw new TrainError(400, "bad_request", `base_model ${spec.base_model} was not found on Hugging Face`);
      }
      const q = await quote(spec, ds.report);
      const dry = spec.dry_run || !!d.forceDryRun?.();
      const capErr = q.offer && q.max_hours < 1 ? `max_cost_usd ($${spec.max_cost_usd}) does not cover one GPU hour ($${q.offer.price_usd_per_hour.toFixed(2)}${q.setup_fee_usd ? ` + $${q.setup_fee_usd.toFixed(2)} setup` : ""})` : null;
      const firstCharge = q.offer ? r2(q.offer.price_usd_per_hour + q.setup_fee_usd) : null;
      if (dry) {
        const bal = user.coinpay_sub ? await d.balance(user.coinpay_sub).catch(() => null) : null;
        const linked = !!(await d.storage.identity(user.id).catch(() => null));
        const blockers = [
          ...(capErr ? [capErr] : []),
          ...(!q.offer ? ["no rentable GPU matches"] : []),
          ...(!user.coinpay_sub ? ["sign in with CoinPay: jobs are paid from your c0mpute balance"] : bal !== null && firstCharge !== null && bal < firstCharge ? [`your balance ($${bal.toFixed(2)}) does not cover the first GPU hour ($${firstCharge.toFixed(2)})`] : []),
          ...(!linked ? ["link your c0mpute storage first (`c0mpute storage key link`): the adapter is sealed into it"] : []),
        ];
        return {
          dry_run: true,
          plan: {
            ok: blockers.length === 0,
            blockers,
            base_model: spec.base_model,
            name: spec.name,
            model_id: `ft:${spec.base_model}:<job id>`,
            dataset: { source: ds.source, sha256: sha256(ds.corpus), ...ds.report },
            lora: spec.lora,
            job: jobConfig({ name: spec.name, base_model: spec.base_model, lora: spec.lora, system_prompt: spec.lora.system_prompt ?? ds.report.system_prompt }),
            quote: q,
            balance_usd: bal,
            storage_linked: linked,
            top_up_url: d.topUpUrl,
            note: "Dry run: nothing was rented or charged. Send the same body without dry_run to start the job.",
          },
        };
      }
      if (!user.coinpay_sub) throw new TrainError(402, "no_account", "fine-tuning is paid from your c0mpute balance: sign in with CoinPay first", { top_up_url: d.topUpUrl });
      if (!q.offer || firstCharge === null) throw new TrainError(409, "no_capacity", q.warnings[0] ?? "no rentable GPU matches right now", { quote: q });
      if (capErr) throw new TrainError(400, "bad_request", capErr, { quote: q });
      const active = (await d.store.forUser(user.id, 100)).filter((j) => ACTIVE.includes(j.status));
      if (active.length >= MAX_ACTIVE_PER_USER) throw new TrainError(429, "too_many", `at most ${MAX_ACTIVE_PER_USER} fine-tuning jobs at once`);
      const bal = await d.balance(user.coinpay_sub);
      if (bal !== null && bal < firstCharge) {
        throw new TrainError(402, "insufficient_balance", `a fine-tuning job needs at least its first GPU hour ($${firstCharge.toFixed(2)}) on your balance (you have $${bal.toFixed(2)})`, { balance_usd: bal, top_up_url: d.topUpUrl, quote: q });
      }
      if (!(await d.storage.identity(user.id))) {
        throw new TrainError(409, "storage_not_linked", "link your c0mpute storage first: run `c0mpute storage key link` (the adapter is sealed into your storage, readable only by you)");
      }
      const id = `ft_${randomBytes(12).toString("base64url")}`;
      const token = `c0t_${randomBytes(24).toString("base64url")}`;
      const t = iso();
      const job = await d.store.insert(
        {
          id,
          user_id: user.id,
          coinpay_sub: user.coinpay_sub,
          status: "queued",
          base_model: spec.base_model,
          name: spec.name,
          dataset_source: ds.source,
          dataset_sha256: sha256(ds.corpus),
          dataset_report: ds.report as unknown as Record<string, unknown>,
          lora: { ...spec.lora, system_prompt: spec.lora.system_prompt ?? ds.report.system_prompt },
          gpu_prefs: spec.gpu as unknown as Record<string, unknown>,
          max_cost_usd: spec.max_cost_usd,
          fee_usd: q.setup_fee_usd,
          fee_charged: false,
          price_usd_per_hour: q.offer.price_usd_per_hour,
          max_hours: q.max_hours,
          offer_id: q.offer.id,
          gpu_name: q.offer.gpu_name,
          rental_id: null,
          token_hash: sha256(token),
          progress: {},
          logs: [{ at: t, type: "queued", message: `quoted ${q.offer.gpu_name} at $${q.offer.price_usd_per_hour.toFixed(2)}/h, cap ${q.max_hours} h` }],
          checkpoints: [],
          artifacts: [],
          adapter_ref: null,
          charged_usd: 0,
          error: null,
          created_at: t,
          booted_at: null,
          agent_seen_at: null,
          finished_at: null,
          updated_at: t,
        },
        ds.corpus,
      );
      return { dry_run: false, job: view(await rent(job, token)) };
    },

    async list(user: Buyer): Promise<JobView[]> {
      return (await d.store.forUser(user.id)).map((j) => view(j));
    },

    async get(user: Buyer, id: string): Promise<JobView> {
      return view(await owned(user, id), { full: true });
    },

    /** POST /api/v1/train/<id>/cancel: stop now and delete the GPU; hours already charged are not refunded. */
    async cancel(user: Buyer, id: string): Promise<JobView> {
      const j = await owned(user, id);
      if (TERMINAL.includes(j.status)) return view(j, { full: true });
      return view(await finish(j, "cancelled", "cancelled by the owner; the GPU was deleted"), { full: true });
    },

    /** Resolve `ft:<base>:<id>` for chat: the owner's finished job, or a TrainError (404 / 409). */
    /**
     * The owner lets c0mpute.com serve a finished adapter: the data keys of
     * its files (or the links `c0mpute storage link <ref>` prints). Each key
     * must open its object before anything is kept.
     */
    async grantServing(user: Buyer, id: string, body: unknown): Promise<{ id: string; model: string; files: string[] }> {
      const j = await owned(user, id);
      if (j.status !== "done") throw new TrainError(409, "model_not_ready", `fine-tuning job ${j.id} is ${j.status}, not done`);
      const master = d.serving?.master() ?? null;
      if (!d.serving || !master) throw new TrainError(503, "adapter_serving_not_configured", "this server keeps no master key for adapter serving");
      let keys: ServingKeys;
      try {
        keys = parseGrant(body, j.artifacts.filter((a) => a.kind !== "checkpoint"));
      } catch (e) {
        throw new TrainError(400, "bad_request", e instanceof Error ? e.message : String(e));
      }
      for (const [name, k] of Object.entries(keys)) {
        try {
          await d.serving.verify(k!.ref, k!.key);
        } catch (e) {
          throw new TrainError(400, "bad_key", `${name}: the key does not open ${k!.ref} (${e instanceof Error ? e.message : e})`);
        }
      }
      await d.store.putServing(j.id, sealKeys(master, j.id, keys));
      return { id: j.id, model: modelIdFor(j.base_model, j.id), files: Object.keys(keys) };
    },

    async resolveModel(user: Buyer, model: string): Promise<TrainJob> {
      const p = parseModelId(model);
      if (!p) throw new TrainError(400, "bad_model", "a fine-tuned model id looks like ft:<org/base>:<job id>");
      const j = await d.store.get(p.id);
      if (!j || j.user_id !== user.id || j.base_model !== p.base) throw new TrainError(404, "model_not_found", `no fine-tuned model ${model} on this account`);
      if (j.status !== "done") throw new TrainError(409, "model_not_ready", `fine-tuning job ${j.id} is ${j.status}, not done`);
      return j;
    },

    /** One pass over active jobs (every minute), plus a retry of rental stops for jobs that ended recently. */
    async tick(): Promise<{ checked: number }> {
      const rows = await d.store.withStatus(ACTIVE);
      for (const j of rows) {
        try {
          await step(j);
        } catch (e) {
          log(`train: tick ${j.id} failed: ${e instanceof Error ? e.message : e}`);
        }
      }
      const since = now().getTime() - 6 * 3_600_000;
      for (const j of await d.store.withStatus(TERMINAL)) {
        if (!j.rental_id || Date.parse(j.finished_at ?? "") < since) continue;
        try {
          const r = await d.gpu.get(buyerOf(j), j.rental_id);
          if (r.status === "creating" || r.status === "running") await stopRental(j);
        } catch {
          // gone
        }
      }
      return { checked: rows.length };
    },

    // ── the box's side (Bearer job token) ───────────────────────────────────
    agent: {
      script: async (id: string, token: string) => (await agentJob(id, token), runScript()),
      module: async (id: string, token: string) => (await agentJob(id, token), agentModule()),
      async job(id: string, token: string) {
        const j = await agentJob(id, token);
        const l = j.lora as { system_prompt?: string | null };
        return jobConfig({ name: j.name, base_model: j.base_model, lora: j.lora, system_prompt: l.system_prompt ?? null });
      },
      async dataset(id: string, token: string) {
        const j = await agentJob(id, token);
        const c = await d.store.corpus(j.id);
        if (c === null) throw new TrainError(410, "job_over", "the dataset is gone");
        return c;
      },
      async events(id: string, token: string, body: unknown) {
        let j = await agentJob(id, token);
        const evs = (body && typeof body === "object" && Array.isArray((body as { events?: unknown }).events) ? (body as { events: unknown[] }).events : []).slice(0, 200);
        const t = iso();
        const logs = [...j.logs];
        const progress = { ...j.progress };
        const checkpoints = [...j.checkpoints];
        const artifacts = [...j.artifacts];
        let status: TrainStatus = j.status;
        let end: { status: "failed"; error: string } | null = null;
        const str = (v: unknown, n = 300) => (typeof v === "string" ? v.slice(0, n) : v === undefined || v === null ? "" : JSON.stringify(v).slice(0, n));
        const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
        for (const raw of evs) {
          if (!raw || typeof raw !== "object") continue;
          const e = raw as Record<string, unknown>;
          const type = str(e.type, 40);
          if (type === "heartbeat") continue;
          if (["meta", "step", "eval", "checkpoint"].includes(type) && (status === "booting" || status === "renting")) status = "training";
          if (type === "step") {
            progress.step = num(e.step) ?? progress.step;
            progress.total_steps = num(e.total_steps ?? e.total) ?? progress.total_steps;
            progress.loss = num(e.loss) ?? progress.loss;
            progress.tokens_per_s = num(e.tokens_per_s ?? e.tok_s) ?? progress.tokens_per_s;
            if ((progress.step ?? 0) % 50 === 0) logs.push({ at: t, type, message: `step ${progress.step}${progress.total_steps ? `/${progress.total_steps}` : ""} loss ${progress.loss ?? "?"}` });
            continue;
          }
          if (type === "meta") {
            progress.device = str(e.device, 40) || progress.device;
            progress.total_steps = num(e.total_steps ?? e.steps) ?? progress.total_steps;
          } else if (type === "eval") {
            const metrics = (e.metrics && typeof e.metrics === "object" ? e.metrics : e) as Record<string, unknown>;
            progress.eval = Object.fromEntries(Object.entries(metrics).filter(([k, v]) => k !== "type" && (typeof v === "number" || typeof v === "string")).slice(0, 12));
          } else if (type === "checkpoint") {
            checkpoints.push({ at: t, step: num(e.step) ?? null, sha256: str(e.sha256 ?? e.hash, 80) || null, ref: null });
          } else if (type === "checkpoint_uploaded") {
            const ref = str(e.ref, 40);
            if (/^c0p1:[0-9a-f]{20}$/.test(ref)) {
              const stepN = num(e.step) ?? null;
              const c = checkpoints.find((x) => x.step === stepN && !x.ref);
              if (c) c.ref = ref;
              else checkpoints.push({ at: t, step: stepN, sha256: null, ref });
              artifacts.push({ name: `checkpoint-${stepN ?? "?"}.safetensors`, ref, bytes: num(e.bytes) ?? null, kind: "checkpoint" });
            }
          } else if (type === "done") {
            if (e.reason === "complete") status = "uploading";
            else end = { status: "failed", error: `training stopped: ${str(e.reason, 120) || "unknown"}` };
          } else if (type === "error") {
            end = { status: "failed", error: `trainer error: ${str(e.message ?? e.error, 300) || "unknown"}` };
          }
          logs.push({ at: t, type: type || "log", message: str(e.message ?? e.detail ?? (type === "eval" ? progress.eval : type === "meta" ? e : e.reason ?? "")) });
        }
        // The setup fee is charged once, when the trainer first reports training.
        if (status === "training" && j.status !== "training" && j.fee_usd > 0 && !j.fee_charged) {
          const c = await d.charge(j.coinpay_sub, { idem_key: `train:${j.id}:fee`, kind: KIND, cost_usd: j.fee_usd, meta: { train_job: j.id, c0mpute_user: j.user_id, part: "setup_fee" } });
          if ("error" in c || !c.charged) end = { status: "failed", error: `the setup fee ($${j.fee_usd.toFixed(2)}) could not be charged: ${"error" in c ? c.error : c.reason}` };
          else j = (await d.store.update(j.id, { fee_charged: true, charged_usd: r2(j.charged_usd + j.fee_usd) })) ?? j;
        }
        const patch = { status: end ? j.status : status, progress, checkpoints, artifacts, logs: logs.slice(-MAX_LOGS), agent_seen_at: t };
        j = (await d.store.update(j.id, patch, ACTIVE)) ?? j;
        if (end) j = await finish(j, end.status, end.error);
        return { ok: true, status: j.status };
      },
      storageIdentity: async (id: string, token: string) => {
        const j = await agentJob(id, token);
        const identity = await d.storage.identity(j.user_id);
        if (!identity) throw new TrainError(409, "not_linked", "the owner has no storage identity linked");
        return { linked: true, identity, ingest_url: d.storage.ingestUrl() };
      },
      startUpload: async (id: string, token: string, body: unknown) => {
        const j = await agentJob(id, token);
        const up = await d.storage.startUpload(j.user_id, (body && typeof body === "object" ? body : {}) as Record<string, unknown>, STORAGE_APP);
        return { ...up, ingest_url: d.storage.ingestUrl() };
      },
      completeUpload: async (id: string, token: string, uploadId: string, body: unknown) => {
        const j = await agentJob(id, token);
        return d.storage.completeUpload(j.user_id, uploadId, (body && typeof body === "object" ? body : {}) as Record<string, unknown>);
      },
      /** The box sealed the adapter: record the refs, finish, delete the GPU. */
      async finish(id: string, token: string, body: unknown) {
        const j = await agentJob(id, token);
        const list = body && typeof body === "object" && Array.isArray((body as { artifacts?: unknown }).artifacts) ? (body as { artifacts: unknown[] }).artifacts : [];
        const names = new Set<string>(ADAPTER_FILES);
        const got: Artifact[] = [];
        for (const a of list.slice(0, 20)) {
          const o = (a && typeof a === "object" ? a : {}) as Record<string, unknown>;
          if (typeof o.name !== "string" || !names.has(o.name) || typeof o.ref !== "string" || !/^c0p1:[0-9a-f]{20}$/.test(o.ref)) continue;
          got.push({ name: o.name, ref: o.ref, bytes: typeof o.bytes === "number" ? o.bytes : null, kind: o.name === "adapter_model.safetensors" ? "adapter" : "record" });
        }
        const adapter = got.find((a) => a.kind === "adapter");
        if (!adapter) throw new TrainError(400, "bad_request", "artifacts must include adapter_model.safetensors with its c0p1: ref");
        // The box also reports each adapter file's storage data key: kept
        // sealed under the site's master key so the adapter can be served
        // (lib/train/serving.ts). Never stored with the job or shown.
        const keys = keysFromFinish(list.slice(0, 20));
        const master = d.serving?.master() ?? null;
        if (keys && master) await d.store.putServing(j.id, sealKeys(master, j.id, keys)).catch((e) => log(`train: ${j.id}: could not keep serving keys: ${e instanceof Error ? e.message : e}`));
        const done = await finish(j, "done", null, { adapter_ref: adapter.ref, artifacts: [...j.artifacts.filter((a) => a.kind === "checkpoint"), ...got], agent_seen_at: iso() });
        return { ok: true, status: done.status, model: modelIdFor(done.base_model, done.id) };
      },
    },
  };
}

export type TrainService = ReturnType<typeof createTrainService>;
