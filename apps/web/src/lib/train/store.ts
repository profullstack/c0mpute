// Managed fine-tuning jobs (DIP 0056) in the site's SQLite Cloud database
// (two-method Sql, so tests run on bun:sqlite). The normalized corpus lives
// in its own table and is deleted when the job ends.

import type { Row, Sql } from "../chat/store";

export const TRAIN_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS train_jobs (
     id                 TEXT PRIMARY KEY,
     user_id            TEXT NOT NULL,
     coinpay_sub        TEXT NOT NULL,
     status             TEXT NOT NULL,
     base_model         TEXT NOT NULL,
     name               TEXT NOT NULL,
     dataset_source     TEXT NOT NULL,
     dataset_sha256     TEXT NOT NULL,
     dataset_report     TEXT NOT NULL,
     lora               TEXT NOT NULL,
     gpu_prefs          TEXT NOT NULL,
     max_cost_usd       REAL NOT NULL,
     fee_usd            REAL NOT NULL DEFAULT 0,
     fee_charged        INTEGER NOT NULL DEFAULT 0,
     price_usd_per_hour REAL,
     max_hours          INTEGER NOT NULL DEFAULT 0,
     offer_id           TEXT,
     gpu_name           TEXT,
     rental_id          TEXT,
     token_hash         TEXT NOT NULL,
     progress           TEXT NOT NULL DEFAULT '{}',
     logs               TEXT NOT NULL DEFAULT '[]',
     checkpoints        TEXT NOT NULL DEFAULT '[]',
     artifacts          TEXT NOT NULL DEFAULT '[]',
     adapter_ref        TEXT,
     charged_usd        REAL NOT NULL DEFAULT 0,
     error              TEXT,
     created_at         TEXT NOT NULL,
     booted_at          TEXT,
     agent_seen_at      TEXT,
     finished_at        TEXT,
     updated_at         TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS idx_train_jobs_user ON train_jobs(user_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_train_jobs_status ON train_jobs(status)`,
  `CREATE TABLE IF NOT EXISTS train_datasets (
     job_id  TEXT PRIMARY KEY,
     corpus  TEXT NOT NULL
   )`,
  // Serving keys (lib/train/serving.ts): the adapter files' storage data keys,
  // sealed under the site's master key to the job, and the adapter's digest
  // once known. Never part of a job view.
  `CREATE TABLE IF NOT EXISTS train_serving (
     job_id         TEXT PRIMARY KEY,
     sealed_keys    TEXT NOT NULL,
     adapter_digest TEXT,
     adapter_hash   TEXT,
     updated_at     TEXT NOT NULL
   )`,
];

/**
 * queued: accepted and quoted, nothing rented. renting: the GPU is ordered
 * and booting at the provider (nothing charged). booting: the box is up (its
 * first hour is charged) and installing the trainer. training: the trainer
 * reports steps. uploading: training finished, the adapter is being sealed
 * into the owner's storage. done / failed / cancelled: over (the GPU is deleted).
 */
export type TrainStatus = "queued" | "renting" | "booting" | "training" | "uploading" | "done" | "failed" | "cancelled";
export const ACTIVE: TrainStatus[] = ["queued", "renting", "booting", "training", "uploading"];
export const TERMINAL: TrainStatus[] = ["done", "failed", "cancelled"];

export type LogLine = { at: string; type: string; message: string };
export type Checkpoint = { at: string; step: number | null; sha256: string | null; ref: string | null };
export type Artifact = { name: string; ref: string; bytes: number | null; kind: "adapter" | "checkpoint" | "record" };
export type Progress = { step?: number; total_steps?: number; loss?: number; eval?: Record<string, unknown>; device?: string; tokens_per_s?: number };

export type TrainJob = {
  id: string;
  user_id: string;
  coinpay_sub: string;
  status: TrainStatus;
  base_model: string;
  name: string;
  dataset_source: string;
  dataset_sha256: string;
  dataset_report: Record<string, unknown>;
  lora: Record<string, unknown>;
  gpu_prefs: Record<string, unknown>;
  max_cost_usd: number;
  fee_usd: number;
  fee_charged: boolean;
  price_usd_per_hour: number | null;
  max_hours: number;
  offer_id: string | null;
  gpu_name: string | null;
  rental_id: string | null;
  token_hash: string;
  progress: Progress;
  logs: LogLine[];
  checkpoints: Checkpoint[];
  artifacts: Artifact[];
  adapter_ref: string | null;
  charged_usd: number;
  error: string | null;
  created_at: string;
  booted_at: string | null;
  agent_seen_at: string | null;
  finished_at: string | null;
  updated_at: string;
};

const JSON_COLS = new Set(["dataset_report", "lora", "gpu_prefs", "progress", "logs", "checkpoints", "artifacts"]);
const COLS = [
  "user_id", "coinpay_sub", "status", "base_model", "name", "dataset_source", "dataset_sha256", "dataset_report", "lora", "gpu_prefs", "max_cost_usd",
  "fee_usd", "fee_charged", "price_usd_per_hour", "max_hours", "offer_id", "gpu_name", "rental_id", "token_hash", "progress", "logs", "checkpoints",
  "artifacts", "adapter_ref", "charged_usd", "error", "created_at", "booted_at", "agent_seen_at", "finished_at", "updated_at",
] as const;

const s = (v: unknown) => (v === null || v === undefined ? null : String(v));
const n = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const j = <T>(v: unknown, d: T): T => {
  try {
    return v === null || v === undefined ? d : (JSON.parse(String(v)) as T);
  } catch {
    return d;
  }
};

const toJob = (r: Row): TrainJob => ({
  id: String(r.id),
  user_id: String(r.user_id),
  coinpay_sub: String(r.coinpay_sub),
  status: String(r.status) as TrainStatus,
  base_model: String(r.base_model),
  name: String(r.name),
  dataset_source: String(r.dataset_source),
  dataset_sha256: String(r.dataset_sha256),
  dataset_report: j(r.dataset_report, {}),
  lora: j(r.lora, {}),
  gpu_prefs: j(r.gpu_prefs, {}),
  max_cost_usd: Number(r.max_cost_usd),
  fee_usd: Number(r.fee_usd ?? 0),
  fee_charged: Number(r.fee_charged ?? 0) === 1,
  price_usd_per_hour: n(r.price_usd_per_hour),
  max_hours: Number(r.max_hours ?? 0),
  offer_id: s(r.offer_id),
  gpu_name: s(r.gpu_name),
  rental_id: s(r.rental_id),
  token_hash: String(r.token_hash),
  progress: j(r.progress, {}),
  logs: j(r.logs, []),
  checkpoints: j(r.checkpoints, []),
  artifacts: j(r.artifacts, []),
  adapter_ref: s(r.adapter_ref),
  charged_usd: Number(r.charged_usd ?? 0),
  error: s(r.error),
  created_at: String(r.created_at),
  booted_at: s(r.booted_at),
  agent_seen_at: s(r.agent_seen_at),
  finished_at: s(r.finished_at),
  updated_at: String(r.updated_at),
});

const cell = (k: string, v: unknown) => (JSON_COLS.has(k) ? JSON.stringify(v ?? null) : k === "fee_charged" ? (v ? 1 : 0) : (v ?? null));

export function createTrainStore(sql: Sql) {
  let ready: Promise<void> | null = null;
  const ensure = () =>
    (ready ??= (async () => {
      for (const q of TRAIN_SCHEMA) await sql.run(q);
    })().catch((e) => {
      ready = null;
      throw e;
    }));
  return {
    async insert(job: TrainJob, corpus: string): Promise<TrainJob> {
      await ensure();
      await sql.run(`INSERT INTO train_jobs (id, ${COLS.join(", ")}) VALUES (?, ${COLS.map(() => "?").join(", ")})`, [job.id, ...COLS.map((c) => cell(c, job[c]))]);
      await sql.run(`INSERT INTO train_datasets (job_id, corpus) VALUES (?, ?)`, [job.id, corpus]);
      return (await this.get(job.id))!;
    },
    async get(id: string): Promise<TrainJob | null> {
      await ensure();
      const r = await sql.all(`SELECT * FROM train_jobs WHERE id = ?`, [id]);
      return r[0] ? toJob(r[0]) : null;
    },
    async corpus(id: string): Promise<string | null> {
      await ensure();
      const r = await sql.all(`SELECT corpus FROM train_datasets WHERE job_id = ?`, [id]);
      return r[0] ? String(r[0].corpus) : null;
    },
    async dropCorpus(id: string): Promise<void> {
      await ensure();
      await sql.run(`DELETE FROM train_datasets WHERE job_id = ?`, [id]);
    },
    /** Keep (or replace) a job's sealed serving keys; a new key set forgets the old digest. */
    async putServing(jobId: string, sealed: string): Promise<void> {
      await ensure();
      await sql.run(`DELETE FROM train_serving WHERE job_id = ?`, [jobId]);
      await sql.run(`INSERT INTO train_serving (job_id, sealed_keys, updated_at) VALUES (?, ?, ?)`, [jobId, sealed, new Date().toISOString()]);
    },
    async serving(jobId: string): Promise<{ sealed: string; digest: string | null; adapter_hash: string | null } | null> {
      await ensure();
      const r = (await sql.all(`SELECT sealed_keys, adapter_digest, adapter_hash FROM train_serving WHERE job_id = ?`, [jobId]))[0];
      return r ? { sealed: String(r.sealed_keys), digest: s(r.adapter_digest), adapter_hash: s(r.adapter_hash) } : null;
    },
    async rememberDigest(jobId: string, digest: string, adapterHash: string): Promise<void> {
      await ensure();
      await sql.run(`UPDATE train_serving SET adapter_digest = ?, adapter_hash = ?, updated_at = ? WHERE job_id = ?`, [digest, adapterHash, new Date().toISOString(), jobId]);
    },
    async forUser(userId: string, limit = 50): Promise<TrainJob[]> {
      await ensure();
      return (await sql.all(`SELECT * FROM train_jobs WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`, [userId, limit])).map(toJob);
    },
    async withStatus(statuses: TrainStatus[]): Promise<TrainJob[]> {
      await ensure();
      return (await sql.all(`SELECT * FROM train_jobs WHERE status IN (${statuses.map(() => "?").join(", ")}) ORDER BY created_at`, statuses)).map(toJob);
    },
    /** Write the changed fields; `expect` (when given) must still be the row's status, else null. */
    async update(id: string, patch: Partial<Omit<TrainJob, "id">>, expect?: TrainStatus[]): Promise<TrainJob | null> {
      await ensure();
      const p = { ...patch, updated_at: patch.updated_at ?? new Date().toISOString() } as Record<string, unknown>;
      const stamp = `${p.updated_at}#${Math.random().toString(36).slice(2, 10)}`;
      p.updated_at = stamp;
      const keys = Object.keys(p).filter((k) => (COLS as readonly string[]).includes(k));
      const where = expect?.length ? ` AND status IN (${expect.map(() => "?").join(", ")})` : "";
      await sql.run(`UPDATE train_jobs SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?${where}`, [...keys.map((k) => cell(k, p[k])), id, ...(expect ?? [])]);
      const after = await this.get(id);
      if (!after || after.updated_at !== stamp) return expect?.length ? null : after;
      const clean = stamp.split("#")[0]!;
      await sql.run(`UPDATE train_jobs SET updated_at = ? WHERE id = ? AND updated_at = ?`, [clean, id, stamp]);
      return { ...after, updated_at: clean };
    },
  };
}

export type TrainStore = ReturnType<typeof createTrainStore>;
