// Network exec jobs (DIP 0040) in the site's SQLite Cloud database, against
// the two-method Sql interface (tests run it on bun:sqlite).

import type { Row, Sql } from "../chat/store";

export const EXEC_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS exec_jobs (
     id                TEXT PRIMARY KEY,
     user_id           TEXT NOT NULL,
     coinpay_sub       TEXT NOT NULL,
     status            TEXT NOT NULL,
     cmd               TEXT NOT NULL,
     image             TEXT NOT NULL,
     stdin             TEXT NOT NULL DEFAULT '',
     env               TEXT NOT NULL DEFAULT '{}',
     timeout_secs      INTEGER NOT NULL,
     max_usd           REAL NOT NULL,
     network           INTEGER NOT NULL DEFAULT 0,
     host_peer         TEXT,
     exit_code         INTEGER,
     stdout            TEXT,
     stderr            TEXT,
     stdout_truncated  INTEGER NOT NULL DEFAULT 0,
     stderr_truncated  INTEGER NOT NULL DEFAULT 0,
     duration_ms       INTEGER,
     timed_out         INTEGER NOT NULL DEFAULT 0,
     oom_killed        INTEGER NOT NULL DEFAULT 0,
     cost_usd          REAL NOT NULL DEFAULT 0,
     balance_usd       REAL,
     error             TEXT,
     created_at        TEXT NOT NULL,
     assigned_at       TEXT,
     finished_at       TEXT,
     updated_at        TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS idx_exec_jobs_status ON exec_jobs(status, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_exec_jobs_user ON exec_jobs(user_id, created_at)`,
];

/**
 * queued: waiting for a host. running: handed to a host. done: ran and was
 * charged (any exit code). failed: nothing ran, or the host vanished (never
 * charged). unpaid: it ran but the charge was refused, so its output is gone.
 */
export type ExecStatus = "queued" | "running" | "done" | "failed" | "unpaid";

/** Columns added after the table first shipped: added one by one, "duplicate column" ignored. */
export const EXEC_ADDED_COLUMNS = [
  // Until when a queued job may wait for a free host (it fails `no_host` after).
  `ALTER TABLE exec_jobs ADD COLUMN queue_until TEXT`,
  // Times it was handed to a host (a host that could not start it gives it back).
  `ALTER TABLE exec_jobs ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0`,
];
export const OPEN: ExecStatus[] = ["queued", "running"];

export type ExecJob = {
  id: string;
  user_id: string;
  coinpay_sub: string;
  status: ExecStatus;
  cmd: string;
  image: string;
  stdin: string;
  env: Record<string, string>;
  timeout_secs: number;
  max_usd: number;
  network: boolean;
  host_peer: string | null;
  exit_code: number | null;
  stdout: string | null;
  stderr: string | null;
  stdout_truncated: boolean;
  stderr_truncated: boolean;
  duration_ms: number | null;
  timed_out: boolean;
  oom_killed: boolean;
  cost_usd: number;
  balance_usd: number | null;
  error: string | null;
  created_at: string;
  assigned_at: string | null;
  finished_at: string | null;
  updated_at: string;
  queue_until: string | null;
  attempts: number;
};

const s = (v: unknown) => (v === null || v === undefined ? null : String(v));
const n = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const parseEnv = (v: unknown): Record<string, string> => {
  try {
    const o = JSON.parse(String(v ?? "{}"));
    return o && typeof o === "object" && !Array.isArray(o) ? (o as Record<string, string>) : {};
  } catch {
    return {};
  }
};

const toJob = (r: Row): ExecJob => ({
  id: String(r.id),
  user_id: String(r.user_id),
  coinpay_sub: String(r.coinpay_sub),
  status: String(r.status) as ExecStatus,
  cmd: String(r.cmd),
  image: String(r.image),
  stdin: String(r.stdin ?? ""),
  env: parseEnv(r.env),
  timeout_secs: Number(r.timeout_secs),
  max_usd: Number(r.max_usd),
  network: Number(r.network) === 1,
  host_peer: s(r.host_peer),
  exit_code: n(r.exit_code),
  stdout: s(r.stdout),
  stderr: s(r.stderr),
  stdout_truncated: Number(r.stdout_truncated) === 1,
  stderr_truncated: Number(r.stderr_truncated) === 1,
  duration_ms: n(r.duration_ms),
  timed_out: Number(r.timed_out) === 1,
  oom_killed: Number(r.oom_killed) === 1,
  cost_usd: Number(r.cost_usd ?? 0),
  balance_usd: n(r.balance_usd),
  error: s(r.error),
  created_at: String(r.created_at),
  assigned_at: s(r.assigned_at),
  finished_at: s(r.finished_at),
  updated_at: String(r.updated_at),
  queue_until: s(r.queue_until),
  attempts: Number(r.attempts ?? 0),
});

const COLS = [
  "user_id", "coinpay_sub", "status", "cmd", "image", "stdin", "env", "timeout_secs", "max_usd", "network", "host_peer",
  "exit_code", "stdout", "stderr", "stdout_truncated", "stderr_truncated", "duration_ms", "timed_out", "oom_killed",
  "cost_usd", "balance_usd", "error", "created_at", "assigned_at", "finished_at", "updated_at", "queue_until", "attempts",
] as const;
type Col = (typeof COLS)[number];

/** A job field as its column value (booleans as 0/1, env as JSON). */
function cell(k: Col, v: unknown): unknown {
  if (v === undefined || v === null) return null;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (k === "env") return JSON.stringify(v);
  return v;
}

export function createExecStore(sql: Sql) {
  let ready: Promise<void> | null = null;
  const ensure = () =>
    (ready ??= (async () => {
      for (const q of EXEC_SCHEMA) await sql.run(q);
      for (const q of EXEC_ADDED_COLUMNS) {
        await sql.run(q).catch((e) => {
          if (!/duplicate column/i.test(String((e as Error)?.message ?? e))) throw e;
        });
      }
    })().catch((e) => {
      ready = null;
      throw e;
    }));
  return {
    ensure,
    async insert(j: ExecJob): Promise<ExecJob> {
      await ensure();
      await sql.run(`INSERT INTO exec_jobs (id, ${COLS.join(", ")}) VALUES (?, ${COLS.map(() => "?").join(", ")})`, [j.id, ...COLS.map((c) => cell(c, j[c]))]);
      return (await this.get(j.id))!;
    },
    async get(id: string): Promise<ExecJob | null> {
      await ensure();
      const r = await sql.all(`SELECT * FROM exec_jobs WHERE id = ?`, [id]);
      return r[0] ? toJob(r[0]) : null;
    },
    async withStatus(statuses: ExecStatus[], limit = 200): Promise<ExecJob[]> {
      await ensure();
      return (await sql.all(`SELECT * FROM exec_jobs WHERE status IN (${statuses.map(() => "?").join(", ")}) ORDER BY created_at LIMIT ?`, [...statuses, limit])).map(toJob);
    },
    async openForUser(userId: string): Promise<number> {
      await ensure();
      const r = await sql.all(`SELECT COUNT(*) AS n FROM exec_jobs WHERE user_id = ? AND status IN ('queued', 'running')`, [userId]);
      return Number(r[0]?.n ?? 0);
    },
    /** The caps of this payer's commands that have not settled yet: what they may still be charged. */
    async reservedFor(coinpaySub: string): Promise<number> {
      await ensure();
      const r = await sql.all(`SELECT max_usd FROM exec_jobs WHERE coinpay_sub = ? AND status IN ('queued', 'running')`, [coinpaySub]);
      return Math.round(r.reduce((sum, x) => sum + (Number(x.max_usd) || 0), 0) * 1e6) / 1e6;
    },
    async forUser(userId: string, limit = 50): Promise<ExecJob[]> {
      await ensure();
      return (await sql.all(`SELECT * FROM exec_jobs WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`, [userId, limit])).map(toJob);
    },
    /** Write the changed fields; `expect` (when given) must still be the row's status. */
    async update(id: string, patch: Partial<Omit<ExecJob, "id">>, expect?: ExecStatus[]): Promise<ExecJob | null> {
      await ensure();
      const p = { ...patch, updated_at: patch.updated_at ?? new Date().toISOString() } as Record<string, unknown>;
      const keys = Object.keys(p).filter((k) => (COLS as readonly string[]).includes(k)) as Col[];
      const where = expect?.length ? ` AND status IN (${expect.map(() => "?").join(", ")})` : "";
      await sql.run(`UPDATE exec_jobs SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?${where}`, [...keys.map((k) => cell(k, p[k])), id, ...(expect ?? [])]);
      return this.get(id);
    },
    /** Drop finished jobs older than `beforeIso` (their output is the bulk). */
    async prune(beforeIso: string): Promise<void> {
      await ensure();
      await sql.run(`DELETE FROM exec_jobs WHERE created_at < ? AND status NOT IN ('queued', 'running')`, [beforeIso]);
    },
  };
}

export type ExecStore = ReturnType<typeof createExecStore>;
