// Rented dbadmins (DIP 0045) and their runs in the site's SQLite Cloud
// database, against the two-method Sql interface (tests run it on bun:sqlite).

import type { Row, Sql } from "../chat/store";
import type { Finding } from "./probe";

export const DBADMIN_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS dbadmins (
     id           TEXT PRIMARY KEY,
     user_id      TEXT NOT NULL,
     coinpay_sub  TEXT NOT NULL,
     status       TEXT NOT NULL,
     name         TEXT NOT NULL,
     url_sealed   TEXT,
     url_display  TEXT NOT NULL,
     goals        TEXT NOT NULL,
     cadence      TEXT NOT NULL,
     cap_usd      REAL NOT NULL,
     spent_usd    REAL NOT NULL DEFAULT 0,
     cost_usd     REAL NOT NULL DEFAULT 0,
     next_run_at  TEXT,
     running_at   TEXT,
     error        TEXT,
     created_at   TEXT NOT NULL,
     updated_at   TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS idx_dbadmins_user ON dbadmins(user_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_dbadmins_due ON dbadmins(status, next_run_at)`,
  `CREATE TABLE IF NOT EXISTS dbadmin_runs (
     id                TEXT PRIMARY KEY,
     dbadmin_id        TEXT NOT NULL,
     status            TEXT NOT NULL,
     started_at        TEXT NOT NULL,
     ended_at          TEXT,
     model             TEXT,
     prompt_tokens     INTEGER NOT NULL DEFAULT 0,
     completion_tokens INTEGER NOT NULL DEFAULT 0,
     inference_usd     REAL NOT NULL DEFAULT 0,
     exec_seconds      REAL NOT NULL DEFAULT 0,
     exec_usd          REAL NOT NULL DEFAULT 0,
     fee_usd           REAL NOT NULL DEFAULT 0,
     charged           INTEGER NOT NULL DEFAULT 0,
     charge_error      TEXT,
     findings          TEXT NOT NULL DEFAULT '[]',
     report            TEXT,
     error             TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS idx_dbadmin_runs ON dbadmin_runs(dbadmin_id, started_at)`,
];

/** active: runs on its cadence. paused: by the renter or the balance. capped: hit the spend cap. stopped: over (URL deleted). */
export type DbadminStatus = "active" | "paused" | "capped" | "stopped";
export type Cadence = "daily" | "weekly";

export type Dbadmin = {
  id: string;
  user_id: string;
  coinpay_sub: string;
  status: DbadminStatus;
  name: string;
  /** The connection URL, sealed (C0MPUTE_PLUGIN_KEY); never sent to the client. Null once stopped. */
  url_sealed: string | null;
  url_display: string;
  goals: string;
  cadence: Cadence;
  cap_usd: number;
  spent_usd: number;
  cost_usd: number;
  next_run_at: string | null;
  running_at: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
};

export type RunStatus = "running" | "done" | "failed" | "skipped";
export type Run = {
  id: string;
  dbadmin_id: string;
  status: RunStatus;
  started_at: string;
  ended_at: string | null;
  model: string | null;
  prompt_tokens: number;
  completion_tokens: number;
  inference_usd: number;
  exec_seconds: number;
  exec_usd: number;
  fee_usd: number;
  charged: boolean;
  charge_error: string | null;
  findings: Finding[];
  report: string | null;
  error: string | null;
};

const s = (v: unknown) => (v === null || v === undefined ? null : String(v));
const j = <T>(v: unknown, d: T): T => {
  try {
    return v === null || v === undefined ? d : (JSON.parse(String(v)) as T);
  } catch {
    return d;
  }
};

const toDba = (r: Row): Dbadmin => ({
  id: String(r.id),
  user_id: String(r.user_id),
  coinpay_sub: String(r.coinpay_sub),
  status: String(r.status) as DbadminStatus,
  name: String(r.name),
  url_sealed: s(r.url_sealed),
  url_display: String(r.url_display),
  goals: String(r.goals ?? ""),
  cadence: String(r.cadence) as Cadence,
  cap_usd: Number(r.cap_usd),
  spent_usd: Number(r.spent_usd ?? 0),
  cost_usd: Number(r.cost_usd ?? 0),
  next_run_at: s(r.next_run_at),
  running_at: s(r.running_at),
  error: s(r.error),
  created_at: String(r.created_at),
  updated_at: String(r.updated_at),
});

const toRun = (r: Row): Run => ({
  id: String(r.id),
  dbadmin_id: String(r.dbadmin_id),
  status: String(r.status) as RunStatus,
  started_at: String(r.started_at),
  ended_at: s(r.ended_at),
  model: s(r.model),
  prompt_tokens: Number(r.prompt_tokens ?? 0),
  completion_tokens: Number(r.completion_tokens ?? 0),
  inference_usd: Number(r.inference_usd ?? 0),
  exec_seconds: Number(r.exec_seconds ?? 0),
  exec_usd: Number(r.exec_usd ?? 0),
  fee_usd: Number(r.fee_usd ?? 0),
  charged: Number(r.charged ?? 0) === 1,
  charge_error: s(r.charge_error),
  findings: j<Finding[]>(r.findings, []),
  report: s(r.report),
  error: s(r.error),
});

const D_COLS = ["user_id", "coinpay_sub", "status", "name", "url_sealed", "url_display", "goals", "cadence", "cap_usd", "spent_usd", "cost_usd", "next_run_at", "running_at", "error", "created_at", "updated_at"] as const;
const R_COLS = ["dbadmin_id", "status", "started_at", "ended_at", "model", "prompt_tokens", "completion_tokens", "inference_usd", "exec_seconds", "exec_usd", "fee_usd", "charged", "charge_error", "findings", "report", "error"] as const;
type DCol = (typeof D_COLS)[number];
type RCol = (typeof R_COLS)[number];

const enc = (k: string, v: unknown) => (k === "findings" ? JSON.stringify(v ?? []) : k === "charged" ? (v ? 1 : 0) : (v ?? null));

export function createDbadminStore(sql: Sql, now: () => Date = () => new Date()) {
  let ready: Promise<void> | null = null;
  const ensure = () =>
    (ready ??= (async () => {
      for (const q of DBADMIN_SCHEMA) await sql.run(q);
    })().catch((e) => {
      ready = null;
      throw e;
    }));

  return {
    ensure,
    async insert(d: Dbadmin): Promise<Dbadmin> {
      await ensure();
      await sql.run(`INSERT INTO dbadmins (id, ${D_COLS.join(", ")}) VALUES (?, ${D_COLS.map(() => "?").join(", ")})`, [d.id, ...D_COLS.map((c) => enc(c, d[c]))]);
      return (await this.get(d.id))!;
    },
    async get(id: string): Promise<Dbadmin | null> {
      await ensure();
      const r = await sql.all(`SELECT * FROM dbadmins WHERE id = ?`, [id]);
      return r[0] ? toDba(r[0]) : null;
    },
    async forUser(userId: string, limit = 50): Promise<Dbadmin[]> {
      await ensure();
      return (await sql.all(`SELECT * FROM dbadmins WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`, [userId, limit])).map(toDba);
    },
    async due(nowIso: string, limit = 10): Promise<Dbadmin[]> {
      await ensure();
      return (await sql.all(`SELECT * FROM dbadmins WHERE status = 'active' AND running_at IS NULL AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at LIMIT ?`, [nowIso, limit])).map(toDba);
    },
    /** Patch; with `when`, only if the row still has that status and next_run_at (a claim). Returns the row after. */
    async update(id: string, patch: Partial<Pick<Dbadmin, DCol>>, when?: { status: string; next_run_at: string | null }): Promise<Dbadmin | null> {
      await ensure();
      const keys = (Object.keys(patch) as DCol[]).filter((k) => (D_COLS as readonly string[]).includes(k) && k !== "updated_at");
      const sets = [...keys.map((k) => `${k} = ?`), "updated_at = ?"];
      const params: unknown[] = [...keys.map((k) => enc(k, patch[k])), now().toISOString(), id];
      let where = "id = ?";
      if (when) {
        where += " AND status = ? AND next_run_at IS ?";
        params.push(when.status, when.next_run_at);
      }
      await sql.run(`UPDATE dbadmins SET ${sets.join(", ")} WHERE ${where}`, params);
      return this.get(id);
    },
    async insertRun(r: Run): Promise<Run> {
      await ensure();
      await sql.run(`INSERT INTO dbadmin_runs (id, ${R_COLS.join(", ")}) VALUES (?, ${R_COLS.map(() => "?").join(", ")})`, [r.id, ...R_COLS.map((c) => enc(c, r[c]))]);
      return r;
    },
    async updateRun(id: string, patch: Partial<Pick<Run, RCol>>): Promise<Run | null> {
      await ensure();
      const keys = (Object.keys(patch) as RCol[]).filter((k) => (R_COLS as readonly string[]).includes(k));
      if (keys.length) await sql.run(`UPDATE dbadmin_runs SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`, [...keys.map((k) => enc(k, patch[k])), id]);
      const r = await sql.all(`SELECT * FROM dbadmin_runs WHERE id = ?`, [id]);
      return r[0] ? toRun(r[0]) : null;
    },
    async runs(dbadminId: string, limit = 20): Promise<Run[]> {
      await ensure();
      return (await sql.all(`SELECT * FROM dbadmin_runs WHERE dbadmin_id = ? ORDER BY started_at DESC LIMIT ?`, [dbadminId, limit])).map(toRun);
    },
  };
}

export type DbadminStore = ReturnType<typeof createDbadminStore>;
