// Rented builders (DIP 0042) and their runs in the site's SQLite Cloud
// database, against the two-method Sql interface (tests run it on bun:sqlite).

import type { Row, Sql } from "../chat/store";

/** Columns added after the first release, for tables created before them (duplicate-column errors are ignored). */
export const BUILDER_MIGRATIONS = [
  `ALTER TABLE builder_runs ADD COLUMN fallback_usd REAL NOT NULL DEFAULT 0`,
  `ALTER TABLE builder_runs ADD COLUMN fallback TEXT`,
];

export const BUILDER_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS builders (
     id           TEXT PRIMARY KEY,
     user_id      TEXT NOT NULL,
     coinpay_sub  TEXT NOT NULL,
     status       TEXT NOT NULL,
     name         TEXT NOT NULL,
     site         TEXT NOT NULL,
     description  TEXT NOT NULL,
     stack        TEXT,
     plan         TEXT,
     files        TEXT NOT NULL DEFAULT '[]',
     request      TEXT,
     cap_usd      REAL NOT NULL,
     spent_usd    REAL NOT NULL DEFAULT 0,
     cost_usd     REAL NOT NULL DEFAULT 0,
     next_run_at  TEXT,
     running_at   TEXT,
     error        TEXT,
     created_at   TEXT NOT NULL,
     updated_at   TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS idx_builders_user ON builders(user_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_builders_due ON builders(status, next_run_at)`,
  `CREATE TABLE IF NOT EXISTS builder_runs (
     id                TEXT PRIMARY KEY,
     builder_id        TEXT NOT NULL,
     kind              TEXT NOT NULL,
     instruction       TEXT,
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
     box_seconds       REAL NOT NULL DEFAULT 0,
     box_usd           REAL NOT NULL DEFAULT 0,
     deploy_usd        REAL NOT NULL DEFAULT 0,
     cost_usd          REAL NOT NULL DEFAULT 0,
     fee_usd           REAL NOT NULL DEFAULT 0,
     charged           INTEGER NOT NULL DEFAULT 0,
     charge_error      TEXT,
     steps             TEXT NOT NULL DEFAULT '[]',
     tests             TEXT,
     deploy            TEXT,
     report            TEXT,
     error             TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS idx_builder_runs ON builder_runs(builder_id, started_at)`,
];

/** active: idle or running a run. paused: by the renter or out of balance. capped: hit the spend cap. stopped: over for good. */
export type BuilderStatus = "active" | "paused" | "capped" | "stopped";

export type BuildFile = { path: string; text: string };

export type Plan = {
  title: string;
  summary: string;
  surfaces: string[];
  files: { path: string; purpose: string }[];
  test: boolean;
};

export type Builder = {
  id: string;
  user_id: string;
  coinpay_sub: string;
  status: BuilderStatus;
  name: string;
  /** The hosting site name it deploys to (a-z, 0-9, '-'). */
  site: string;
  description: string;
  /** A stack selection from profullstack.com/stack/build: {name, surfaces, modules}. */
  stack: { name?: string; surfaces?: string[]; modules?: string[] } | null;
  plan: Plan | null;
  /** The app's source, as of the last run. */
  files: BuildFile[];
  /** The change the next run makes (null: the first build). */
  request: string | null;
  cap_usd: number;
  /** What the renter paid in all: network inference + the builder fee (2x cost). */
  spent_usd: number;
  /** Our measured cost (inference + workspace + containers + deploy). */
  cost_usd: number;
  next_run_at: string | null;
  running_at: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
};

export type Step = { at: string; step: string; detail: string };
export type Tests = { ran: boolean; passed: boolean; exit_code: number | null; output: string; problems: string[] };
export type Deploy = { site: string; push_id: string | null; status: string; url: string | null; error: string | null };

export type RunStatus = "running" | "done" | "failed" | "skipped";
export type Run = {
  id: string;
  builder_id: string;
  kind: "build" | "revise";
  instruction: string | null;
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
  box_seconds: number;
  box_usd: number;
  deploy_usd: number;
  cost_usd: number;
  fee_usd: number;
  charged: boolean;
  charge_error: string | null;
  steps: Step[];
  tests: Tests | null;
  deploy: Deploy | null;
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

const toBuilder = (r: Row): Builder => ({
  id: String(r.id),
  user_id: String(r.user_id),
  coinpay_sub: String(r.coinpay_sub),
  status: String(r.status) as BuilderStatus,
  name: String(r.name),
  site: String(r.site),
  description: String(r.description ?? ""),
  stack: j<Builder["stack"]>(r.stack, null),
  plan: j<Plan | null>(r.plan, null),
  files: j<BuildFile[]>(r.files, []),
  request: s(r.request),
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
  builder_id: String(r.builder_id),
  kind: String(r.kind) === "revise" ? "revise" : "build",
  instruction: s(r.instruction),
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
  box_seconds: Number(r.box_seconds ?? 0),
  box_usd: Number(r.box_usd ?? 0),
  deploy_usd: Number(r.deploy_usd ?? 0),
  cost_usd: Number(r.cost_usd ?? 0),
  fee_usd: Number(r.fee_usd ?? 0),
  charged: Number(r.charged ?? 0) === 1,
  charge_error: s(r.charge_error),
  steps: j<Step[]>(r.steps, []),
  tests: j<Tests | null>(r.tests, null),
  deploy: j<Deploy | null>(r.deploy, null),
  report: s(r.report),
  error: s(r.error),
});

const B_COLS = ["user_id", "coinpay_sub", "status", "name", "site", "description", "stack", "plan", "files", "request", "cap_usd", "spent_usd", "cost_usd", "next_run_at", "running_at", "error", "created_at", "updated_at"] as const;
const R_COLS = [
  "builder_id",
  "kind",
  "instruction",
  "status",
  "started_at",
  "ended_at",
  "model",
  "prompt_tokens",
  "completion_tokens",
  "inference_usd",
  "fallback_usd",
  "fallback",
  "host_seconds",
  "host_usd",
  "box_seconds",
  "box_usd",
  "deploy_usd",
  "cost_usd",
  "fee_usd",
  "charged",
  "charge_error",
  "steps",
  "tests",
  "deploy",
  "report",
  "error",
] as const;

const JSON_COLS = new Set(["stack", "plan", "files", "steps", "tests", "deploy"]);
const enc = (k: string, v: unknown) => {
  if (JSON_COLS.has(k)) return v === null || v === undefined ? (k === "files" || k === "steps" ? "[]" : null) : JSON.stringify(v);
  if (k === "charged") return v ? 1 : 0;
  return v ?? null;
};

export function createBuilderStore(sql: Sql) {
  let ready: Promise<void> | null = null;
  const ensure = () =>
    (ready ??= (async () => {
      for (const q of BUILDER_SCHEMA) await sql.run(q);
      for (const q of BUILDER_MIGRATIONS) await sql.run(q).catch(() => {});
    })().catch((e) => {
      ready = null;
      throw e;
    }));

  return {
    ensure,
    async insert(b: Builder): Promise<Builder> {
      await ensure();
      await sql.run(`INSERT INTO builders (id, ${B_COLS.join(", ")}) VALUES (?, ${B_COLS.map(() => "?").join(", ")})`, [b.id, ...B_COLS.map((c) => enc(c, b[c]))]);
      return (await this.get(b.id))!;
    },
    async get(id: string): Promise<Builder | null> {
      await ensure();
      const r = await sql.all(`SELECT * FROM builders WHERE id = ?`, [id]);
      return r[0] ? toBuilder(r[0]) : null;
    },
    async forUser(userId: string, limit = 50): Promise<Builder[]> {
      await ensure();
      return (await sql.all(`SELECT * FROM builders WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`, [userId, limit])).map(toBuilder);
    },
    /** Active builders with a run queued. */
    async due(nowIso: string, limit = 20): Promise<Builder[]> {
      await ensure();
      return (await sql.all(`SELECT * FROM builders WHERE status = 'active' AND running_at IS NULL AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at LIMIT ?`, [nowIso, limit])).map(toBuilder);
    },
    /** Builders whose run started before `beforeIso` and never finished (a server restart). */
    async stuck(beforeIso: string, limit = 20): Promise<Builder[]> {
      await ensure();
      return (await sql.all(`SELECT * FROM builders WHERE running_at IS NOT NULL AND running_at < ? LIMIT ?`, [beforeIso, limit])).map(toBuilder);
    },
    async update(id: string, patch: Partial<Omit<Builder, "id">>, expect?: { status?: BuilderStatus[]; next_run_at?: string | null; running_at?: string | null }): Promise<Builder | null> {
      await ensure();
      const keys = Object.keys(patch).filter((k) => (B_COLS as readonly string[]).includes(k)) as (typeof B_COLS)[number][];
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
      for (const col of ["next_run_at", "running_at"] as const) {
        if (expect && col in expect) {
          if (expect[col] === null) where += ` AND ${col} IS NULL`;
          else {
            where += ` AND ${col} = ?`;
            extra.push(expect[col]);
          }
        }
      }
      await sql.run(`UPDATE builders SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?${where}`, [...keys.map((k) => enc(k, (patch as Record<string, unknown>)[k])), id, ...extra]);
      return this.get(id);
    },
    async insertRun(r: Run): Promise<Run> {
      await ensure();
      await sql.run(`INSERT INTO builder_runs (id, ${R_COLS.join(", ")}) VALUES (?, ${R_COLS.map(() => "?").join(", ")})`, [r.id, ...R_COLS.map((c) => enc(c, r[c]))]);
      return (await this.getRun(r.id))!;
    },
    async getRun(id: string): Promise<Run | null> {
      await ensure();
      const r = await sql.all(`SELECT * FROM builder_runs WHERE id = ?`, [id]);
      return r[0] ? toRun(r[0]) : null;
    },
    async updateRun(id: string, patch: Partial<Omit<Run, "id">>): Promise<Run | null> {
      await ensure();
      const keys = Object.keys(patch).filter((k) => (R_COLS as readonly string[]).includes(k)) as (typeof R_COLS)[number][];
      if (keys.length) await sql.run(`UPDATE builder_runs SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`, [...keys.map((k) => enc(k, (patch as Record<string, unknown>)[k])), id]);
      return this.getRun(id);
    },
    async runs(builderId: string, limit = 20): Promise<Run[]> {
      await ensure();
      return (await sql.all(`SELECT * FROM builder_runs WHERE builder_id = ? ORDER BY started_at DESC LIMIT ?`, [builderId, limit])).map(toRun);
    },
  };
}

export type BuilderStore = ReturnType<typeof createBuilderStore>;
