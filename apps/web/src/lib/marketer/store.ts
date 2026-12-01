// Rented marketers (DIP 0039) and their runs in the site's SQLite Cloud
// database, against the two-method Sql interface (tests run it on bun:sqlite).

import type { Row, Sql } from "../chat/store";

/** Columns added after the first release, for tables created before them (duplicate-column errors are ignored). */
export const MARKETER_MIGRATIONS = [
  `ALTER TABLE marketer_runs ADD COLUMN fallback_usd REAL NOT NULL DEFAULT 0`,
  `ALTER TABLE marketer_runs ADD COLUMN fallback TEXT`,
];

export const MARKETER_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS marketers (
     id           TEXT PRIMARY KEY,
     user_id      TEXT NOT NULL,
     coinpay_sub  TEXT NOT NULL,
     status       TEXT NOT NULL,
     name         TEXT NOT NULL,
     urls         TEXT NOT NULL,
     goals        TEXT NOT NULL,
     cadence      TEXT NOT NULL,
     networks     TEXT NOT NULL,
     accounts     TEXT NOT NULL,
     creds        TEXT,
     cap_usd      REAL NOT NULL,
     spent_usd    REAL NOT NULL DEFAULT 0,
     cost_usd     REAL NOT NULL DEFAULT 0,
     brief        TEXT,
     brief_at     TEXT,
     next_run_at  TEXT,
     running_at   TEXT,
     error        TEXT,
     created_at   TEXT NOT NULL,
     updated_at   TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS idx_marketers_user ON marketers(user_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_marketers_due ON marketers(status, next_run_at)`,
  `CREATE TABLE IF NOT EXISTS marketer_runs (
     id                TEXT PRIMARY KEY,
     marketer_id       TEXT NOT NULL,
     status            TEXT NOT NULL,
     started_at        TEXT NOT NULL,
     ended_at          TEXT,
     model             TEXT,
     prompt_tokens     INTEGER NOT NULL DEFAULT 0,
     completion_tokens INTEGER NOT NULL DEFAULT 0,
     inference_usd     REAL NOT NULL DEFAULT 0,
     fallback_usd      REAL NOT NULL DEFAULT 0,
     fallback          TEXT,
     host_seconds      REAL NOT NULL DEFAULT 0,
     host_usd          REAL NOT NULL DEFAULT 0,
     cost_usd          REAL NOT NULL DEFAULT 0,
     fee_usd           REAL NOT NULL DEFAULT 0,
     charged           INTEGER NOT NULL DEFAULT 0,
     charge_error      TEXT,
     posts             TEXT NOT NULL DEFAULT '[]',
     report            TEXT,
     error             TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS idx_marketer_runs ON marketer_runs(marketer_id, started_at)`,
];

/** active: runs on its cadence. paused: by the renter. capped: hit the spend cap. stopped: over for good. */
export type MarketerStatus = "active" | "paused" | "capped" | "stopped";
export type Cadence = "daily" | "weekly";

export type Marketer = {
  id: string;
  user_id: string;
  coinpay_sub: string;
  status: MarketerStatus;
  name: string;
  urls: string[];
  goals: string;
  cadence: Cadence;
  /** Networks it writes for: auto ones it publishes to, the rest are hand-off cards. */
  networks: string[];
  /** Public account names, e.g. {bluesky: "@me.bsky.social"}. */
  accounts: Record<string, string>;
  /** Sealed credentials (C0MPUTE_PLUGIN_KEY), never sent to the client. */
  creds: string | null;
  cap_usd: number;
  /** What the renter paid in all: network inference + the marketer fee (2x cost). */
  spent_usd: number;
  /** Our measured cost (inference + host time). */
  cost_usd: number;
  brief: string | null;
  brief_at: string | null;
  next_run_at: string | null;
  running_at: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
};

export type PostRecord = {
  network: string;
  text: string;
  /** auto: published (url) or failed (error). handoff: a card the renter posts (done when marked). */
  mode: "auto" | "handoff";
  url?: string | null;
  ref?: string | null;
  link?: string | null;
  error?: string | null;
  done?: boolean;
  stats?: { likes: number; reposts: number; replies: number } | null;
};

export type RunStatus = "running" | "done" | "failed" | "skipped";
export type Run = {
  id: string;
  marketer_id: string;
  status: RunStatus;
  started_at: string;
  ended_at: string | null;
  model: string | null;
  prompt_tokens: number;
  completion_tokens: number;
  inference_usd: number;
  /** A paid OpenAI/Anthropic fallback's cost to us (list price), part of cost_usd. */
  fallback_usd: number;
  /** Its cost lines ("fallback: anthropic claude-haiku-5-5, ..."), one per call, or null. */
  fallback: string | null;
  host_seconds: number;
  host_usd: number;
  cost_usd: number;
  fee_usd: number;
  charged: boolean;
  charge_error: string | null;
  posts: PostRecord[];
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

const toMarketer = (r: Row): Marketer => ({
  id: String(r.id),
  user_id: String(r.user_id),
  coinpay_sub: String(r.coinpay_sub),
  status: String(r.status) as MarketerStatus,
  name: String(r.name),
  urls: j<string[]>(r.urls, []),
  goals: String(r.goals ?? ""),
  cadence: String(r.cadence) as Cadence,
  networks: j<string[]>(r.networks, []),
  accounts: j<Record<string, string>>(r.accounts, {}),
  creds: s(r.creds),
  cap_usd: Number(r.cap_usd),
  spent_usd: Number(r.spent_usd ?? 0),
  cost_usd: Number(r.cost_usd ?? 0),
  brief: s(r.brief),
  brief_at: s(r.brief_at),
  next_run_at: s(r.next_run_at),
  running_at: s(r.running_at),
  error: s(r.error),
  created_at: String(r.created_at),
  updated_at: String(r.updated_at),
});

const toRun = (r: Row): Run => ({
  id: String(r.id),
  marketer_id: String(r.marketer_id),
  status: String(r.status) as RunStatus,
  started_at: String(r.started_at),
  ended_at: s(r.ended_at),
  model: s(r.model),
  prompt_tokens: Number(r.prompt_tokens ?? 0),
  completion_tokens: Number(r.completion_tokens ?? 0),
  inference_usd: Number(r.inference_usd ?? 0),
  fallback_usd: Number(r.fallback_usd ?? 0),
  fallback: s(r.fallback),
  host_seconds: Number(r.host_seconds ?? 0),
  host_usd: Number(r.host_usd ?? 0),
  cost_usd: Number(r.cost_usd ?? 0),
  fee_usd: Number(r.fee_usd ?? 0),
  charged: Number(r.charged ?? 0) === 1,
  charge_error: s(r.charge_error),
  posts: j<PostRecord[]>(r.posts, []),
  report: s(r.report),
  error: s(r.error),
});

const M_COLS = ["user_id", "coinpay_sub", "status", "name", "urls", "goals", "cadence", "networks", "accounts", "creds", "cap_usd", "spent_usd", "cost_usd", "brief", "brief_at", "next_run_at", "running_at", "error", "created_at", "updated_at"] as const;
const R_COLS = ["marketer_id", "status", "started_at", "ended_at", "model", "prompt_tokens", "completion_tokens", "inference_usd", "fallback_usd", "fallback", "host_seconds", "host_usd", "cost_usd", "fee_usd", "charged", "charge_error", "posts", "report", "error"] as const;

const enc = (k: string, v: unknown) => {
  if (k === "urls" || k === "networks" || k === "accounts" || k === "posts") return JSON.stringify(v ?? (k === "accounts" ? {} : []));
  if (k === "charged") return v ? 1 : 0;
  return v ?? null;
};

export function createMarketerStore(sql: Sql) {
  let ready: Promise<void> | null = null;
  const ensure = () =>
    (ready ??= (async () => {
      for (const q of MARKETER_SCHEMA) await sql.run(q);
      for (const q of MARKETER_MIGRATIONS) await sql.run(q).catch(() => {});
    })().catch((e) => {
      ready = null;
      throw e;
    }));

  return {
    ensure,
    async insert(m: Marketer): Promise<Marketer> {
      await ensure();
      await sql.run(`INSERT INTO marketers (id, ${M_COLS.join(", ")}) VALUES (?, ${M_COLS.map(() => "?").join(", ")})`, [m.id, ...M_COLS.map((c) => enc(c, m[c]))]);
      return (await this.get(m.id))!;
    },
    async get(id: string): Promise<Marketer | null> {
      await ensure();
      const r = await sql.all(`SELECT * FROM marketers WHERE id = ?`, [id]);
      return r[0] ? toMarketer(r[0]) : null;
    },
    async forUser(userId: string, limit = 50): Promise<Marketer[]> {
      await ensure();
      return (await sql.all(`SELECT * FROM marketers WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`, [userId, limit])).map(toMarketer);
    },
    /** Active marketers whose next run is due. */
    async due(nowIso: string, limit = 20): Promise<Marketer[]> {
      await ensure();
      return (await sql.all(`SELECT * FROM marketers WHERE status = 'active' AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at LIMIT ?`, [nowIso, limit])).map(toMarketer);
    },
    async update(id: string, patch: Partial<Omit<Marketer, "id">>, expect?: { status?: MarketerStatus[]; next_run_at?: string | null }): Promise<Marketer | null> {
      await ensure();
      const keys = Object.keys(patch).filter((k) => (M_COLS as readonly string[]).includes(k)) as (typeof M_COLS)[number][];
      if (!keys.includes("updated_at")) {
        keys.push("updated_at");
        (patch as Record<string, unknown>).updated_at = new Date().toISOString();
      }
      let where = "";
      const extra: unknown[] = [];
      if (expect?.status?.length) {
        where += ` AND status IN (${expect.status.map(() => "?").join(", ")})`;
        extra.push(...expect.status);
      }
      if (expect && "next_run_at" in expect) {
        if (expect.next_run_at === null) where += ` AND next_run_at IS NULL`;
        else {
          where += ` AND next_run_at = ?`;
          extra.push(expect.next_run_at);
        }
      }
      await sql.run(`UPDATE marketers SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?${where}`, [...keys.map((k) => enc(k, (patch as Record<string, unknown>)[k])), id, ...extra]);
      return this.get(id);
    },
    async insertRun(r: Run): Promise<Run> {
      await ensure();
      await sql.run(`INSERT INTO marketer_runs (id, ${R_COLS.join(", ")}) VALUES (?, ${R_COLS.map(() => "?").join(", ")})`, [r.id, ...R_COLS.map((c) => enc(c, r[c]))]);
      return (await this.getRun(r.id))!;
    },
    async getRun(id: string): Promise<Run | null> {
      await ensure();
      const r = await sql.all(`SELECT * FROM marketer_runs WHERE id = ?`, [id]);
      return r[0] ? toRun(r[0]) : null;
    },
    async updateRun(id: string, patch: Partial<Omit<Run, "id">>): Promise<Run | null> {
      await ensure();
      const keys = Object.keys(patch).filter((k) => (R_COLS as readonly string[]).includes(k)) as (typeof R_COLS)[number][];
      if (keys.length) await sql.run(`UPDATE marketer_runs SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`, [...keys.map((k) => enc(k, (patch as Record<string, unknown>)[k])), id]);
      return this.getRun(id);
    },
    async runs(marketerId: string, limit = 20): Promise<Run[]> {
      await ensure();
      return (await sql.all(`SELECT * FROM marketer_runs WHERE marketer_id = ? ORDER BY started_at DESC LIMIT ?`, [marketerId, limit])).map(toRun);
    },
  };
}

export type MarketerStore = ReturnType<typeof createMarketerStore>;
