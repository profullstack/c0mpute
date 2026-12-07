// Agent sandboxes (DIP 0052): a persistent /work that survives between
// commands, on top of network exec (DIP 0040). Each command is one exec job
// in the same hardened container (no network by default, all caps dropped,
// read-only root, 1 CPU, 512 MiB): the job unpacks the sandbox's snapshot into
// /work, runs the command under a timeout, and prints its output and the new
// snapshot. Files are read, listed and written here from the snapshot, without
// running anything. Price: each command is an exec job at the exec price;
// files and storage cost nothing.

import { randomBytes } from "node:crypto";
import type { Row, Sql } from "../chat/store";
import { DEFAULT_IMAGE, DEFAULT_MAX_USD, DEFAULT_TIMEOUT_SECS, ExecError, IMAGES, MAX_ENV, MAX_ENV_VALUE, MAX_MAX_USD, MAX_TIMEOUT_SECS, timeoutFor, type Buyer } from "../exec/service";
import { cleanPath, putFiles, readSnapshot, removePath, writeSnapshot, type TarEntry } from "./tar";

export const SANDBOX_ID = /^sbx_[A-Za-z0-9_-]{6,40}$/;
export const MAX_SANDBOXES_PER_USER = 20;
/** Gzipped snapshot ceiling: it travels as base64 in a 1 MiB stdin and back in a 1 MiB stdout. */
export const MAX_SNAPSHOT_BYTES = 560_000;
/** Command output kept per run (the rest is cut and flagged). */
export const MAX_RUN_STDOUT = 128 * 1024;
export const MAX_RUN_STDERR = 32 * 1024;
/** Command plus stdin, raw (both go base64 into the 64 KiB exec command). */
export const MAX_CMD_AND_STDIN = 40 * 1024;
/** One file write call (all files together). */
export const MAX_PUT_BYTES = 4 * 1024 * 1024;
/** Largest file returned by a read. */
export const MAX_READ_BYTES = 1024 * 1024;
/** A sandbox nobody used for this long is deleted. */
export const IDLE_MS = 30 * 86_400_000;
const FRAME = "@@C0SBX1";
const LOCK_PREFIX = "lock_";

export const SANDBOX_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS sandboxes (
     id            TEXT PRIMARY KEY,
     user_id       TEXT NOT NULL,
     name          TEXT,
     image         TEXT NOT NULL,
     env           TEXT NOT NULL DEFAULT '{}',
     network       INTEGER NOT NULL DEFAULT 0,
     snapshot      TEXT NOT NULL DEFAULT '',
     runs          INTEGER NOT NULL DEFAULT 0,
     cost_usd      REAL NOT NULL DEFAULT 0,
     pending_exec  TEXT,
     busy_until    TEXT,
     created_at    TEXT NOT NULL,
     updated_at    TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS idx_sandboxes_user ON sandboxes(user_id, updated_at)`,
  `CREATE TABLE IF NOT EXISTS sandbox_runs (
     id             TEXT PRIMARY KEY,
     sandbox_id     TEXT NOT NULL,
     user_id        TEXT NOT NULL,
     cmd            TEXT NOT NULL,
     status         TEXT NOT NULL,
     exit_code      INTEGER,
     stdout         TEXT,
     stderr         TEXT,
     stdout_truncated INTEGER NOT NULL DEFAULT 0,
     stderr_truncated INTEGER NOT NULL DEFAULT 0,
     state_saved    INTEGER NOT NULL DEFAULT 0,
     duration_ms    INTEGER,
     cost_usd       REAL NOT NULL DEFAULT 0,
     error          TEXT,
     created_at     TEXT NOT NULL,
     finished_at    TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS idx_sandbox_runs_sbx ON sandbox_runs(sandbox_id, created_at)`,
];

export type Sandbox = {
  id: string;
  user_id: string;
  name: string | null;
  image: string;
  env: Record<string, string>;
  network: boolean;
  snapshot: string;
  runs: number;
  cost_usd: number;
  pending_exec: string | null;
  busy_until: string | null;
  created_at: string;
  updated_at: string;
};

export type SandboxRun = {
  id: string;
  sandbox_id: string;
  cmd: string;
  status: "running" | "done" | "failed";
  exit_code: number | null;
  stdout: string;
  stderr: string;
  stdout_truncated: boolean;
  stderr_truncated: boolean;
  state_saved: boolean;
  duration_ms: number | null;
  cost_usd: number;
  error: string | null;
  created_at: string;
  finished_at: string | null;
};

/** The slice of the exec service a sandbox needs. */
export type ExecLike = {
  create(user: Buyer, body: unknown): Promise<{ id: string }>;
  get(user: Buyer, id: string): Promise<ExecViewLike>;
  wait(user: Buyer, id: string, ms: number): Promise<ExecViewLike>;
};
export type ExecViewLike = {
  id: string;
  status: string;
  exit_code: number | null;
  stdout: string | null;
  stderr: string | null;
  stdout_truncated: boolean;
  duration_ms: number | null;
  timed_out: boolean;
  oom_killed: boolean;
  cost_usd: number;
  error: string | null;
};

const b64 = (s: string | Buffer) => (typeof s === "string" ? Buffer.from(s, "utf8") : s).toString("base64");
const bool = (v: unknown) => Number(v) === 1;
const parseJson = (v: unknown): Record<string, string> => {
  try {
    const o = JSON.parse(String(v ?? "{}"));
    return o && typeof o === "object" && !Array.isArray(o) ? o : {};
  } catch {
    return {};
  }
};

const toSandbox = (r: Row): Sandbox => ({
  id: String(r.id),
  user_id: String(r.user_id),
  name: r.name == null ? null : String(r.name),
  image: String(r.image),
  env: parseJson(r.env),
  network: bool(r.network),
  snapshot: String(r.snapshot ?? ""),
  runs: Number(r.runs ?? 0),
  cost_usd: Number(r.cost_usd ?? 0),
  pending_exec: r.pending_exec == null ? null : String(r.pending_exec),
  busy_until: r.busy_until == null ? null : String(r.busy_until),
  created_at: String(r.created_at),
  updated_at: String(r.updated_at),
});

const toRun = (r: Row): SandboxRun => ({
  id: String(r.id),
  sandbox_id: String(r.sandbox_id),
  cmd: String(r.cmd),
  status: String(r.status) as SandboxRun["status"],
  exit_code: r.exit_code == null ? null : Number(r.exit_code),
  stdout: String(r.stdout ?? ""),
  stderr: String(r.stderr ?? ""),
  stdout_truncated: bool(r.stdout_truncated),
  stderr_truncated: bool(r.stderr_truncated),
  state_saved: bool(r.state_saved),
  duration_ms: r.duration_ms == null ? null : Number(r.duration_ms),
  cost_usd: Number(r.cost_usd ?? 0),
  error: r.error == null ? null : String(r.error),
  created_at: String(r.created_at),
  finished_at: r.finished_at == null ? null : String(r.finished_at),
});

/**
 * The shell script one sandbox command runs as (the exec job's `cmd`). The
 * snapshot arrives on stdin; the command and its stdin travel base64 inside
 * the script, so no quoting of the caller's text is ever needed. The command
 * runs under `timeout` a few seconds short of the job's own limit so the new
 * snapshot is still written when it runs long.
 */
export function buildScript(o: { cmd: string; stdin: string; hasSnapshot: boolean; innerTimeout: number }): string {
  return [
    "cd /work || exit 97",
    o.hasSnapshot ? `base64 -d | tar xzof - 2>/tmp/.x || { echo "${FRAME} restore_failed"; head -c 2000 /tmp/.x; exit 98; }` : "cat >/dev/null",
    `printf %s '${b64(o.cmd)}' | base64 -d >/tmp/.c`,
    `printf %s '${b64(o.stdin)}' | base64 -d >/tmp/.i`,
    `timeout ${o.innerTimeout} sh /tmp/.c </tmp/.i >/tmp/.o 2>/tmp/.e`,
    "rc=$?",
    "cd /work",
    `tar czf /tmp/.t . 2>/tmp/.x; ts=$(wc -c </tmp/.t)`,
    `echo "${FRAME} $rc $(wc -c </tmp/.o) $(wc -c </tmp/.e) $ts"`,
    `head -c ${MAX_RUN_STDOUT} /tmp/.o | base64 | tr -d '\\n'; echo`,
    `head -c ${MAX_RUN_STDERR} /tmp/.e | base64 | tr -d '\\n'; echo`,
    `if [ "$ts" -le ${MAX_SNAPSHOT_BYTES} ]; then base64 </tmp/.t | tr -d '\\n'; fi; echo`,
    `echo "${FRAME} end"`,
  ].join("\n");
}

export type ParsedRun =
  | { ok: true; exit_code: number; stdout: string; stderr: string; stdout_truncated: boolean; stderr_truncated: boolean; snapshot: string | null; snapshot_bytes: number }
  | { ok: false; error: string };

/** Read a finished job's stdout back into the command's output and the new snapshot. */
export function parseRunOutput(stdout: string): ParsedRun {
  const lines = stdout.split("\n");
  const at = lines.findIndex((l) => l.startsWith(`${FRAME} `));
  if (at === -1) return { ok: false, error: "the sandbox did not report back (killed before it finished?)" };
  const head = lines[at]!.slice(FRAME.length + 1).split(" ");
  if (head[0] === "restore_failed") return { ok: false, error: `the snapshot did not unpack: ${lines.slice(at + 1).join("\n").slice(0, 500)}` };
  const [rc, outN, errN, snapN] = head.map((x) => Number(x));
  if (![rc, outN, errN, snapN].every(Number.isFinite)) return { ok: false, error: "the sandbox's report is unreadable" };
  const done = lines[at + 4] === `${FRAME} end`;
  const dec = (s: string | undefined) => Buffer.from(s ?? "", "base64").toString("utf8");
  const snapLine = lines[at + 3] ?? "";
  return {
    ok: true,
    exit_code: rc!,
    stdout: dec(lines[at + 1]),
    stderr: dec(lines[at + 2]),
    stdout_truncated: outN! > MAX_RUN_STDOUT,
    stderr_truncated: errN! > MAX_RUN_STDERR,
    // Only a complete report carries a snapshot we trust; a too-big one is not sent.
    snapshot: done && snapN! <= MAX_SNAPSHOT_BYTES ? snapLine : null,
    snapshot_bytes: snapN!,
  };
}

export class SandboxError extends ExecError {}

export type SandboxDeps = {
  sql: Sql;
  exec: ExecLike;
  now?: () => number;
};

function parseEnv(v: unknown): Record<string, string> {
  if (v === undefined || v === null) return {};
  if (typeof v !== "object" || Array.isArray(v)) throw new SandboxError(400, "bad_request", "env: an object of strings");
  const out: Record<string, string> = {};
  const entries = Object.entries(v as Record<string, unknown>);
  if (entries.length > MAX_ENV) throw new SandboxError(400, "bad_request", `env: at most ${MAX_ENV} variables`);
  for (const [k, val] of entries) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || typeof val !== "string" || Buffer.byteLength(val) > MAX_ENV_VALUE) throw new SandboxError(400, "bad_request", `env.${k}: a string of at most ${MAX_ENV_VALUE} bytes`);
    out[k] = val;
  }
  return out;
}

export function createSandboxService(d: SandboxDeps) {
  const now = d.now ?? Date.now;
  const iso = (t = now()) => new Date(t).toISOString();
  let ready: Promise<void> | null = null;
  const ensure = () =>
    (ready ??= (async () => {
      for (const q of SANDBOX_SCHEMA) await d.sql.run(q);
    })().catch((e) => {
      ready = null;
      throw e;
    }));

  async function load(user: Buyer, id: string): Promise<Sandbox> {
    await ensure();
    if (!SANDBOX_ID.test(id)) throw new SandboxError(404, "not_found", "no such sandbox");
    const r = await d.sql.all(`SELECT * FROM sandboxes WHERE id = ? AND user_id = ?`, [id, user.id]);
    if (!r[0]) throw new SandboxError(404, "not_found", "no such sandbox");
    return settle(user, toSandbox(r[0]));
  }

  async function getRun(id: string): Promise<SandboxRun | null> {
    const r = await d.sql.all(`SELECT * FROM sandbox_runs WHERE id = ?`, [id]);
    return r[0] ? toRun(r[0]) : null;
  }

  /** Apply a finished pending command to the sandbox (idempotent). */
  async function finish(user: Buyer, sbx: Sandbox, v: ExecViewLike): Promise<Sandbox> {
    const runId = sbx.pending_exec!;
    const ts = iso();
    let patch: Partial<SandboxRun>;
    let snapshot: string | null = null;
    if (v.status === "done") {
      const p = parseRunOutput(v.stdout ?? "");
      if (p.ok) {
        snapshot = p.snapshot;
        patch = {
          status: "done",
          exit_code: p.exit_code,
          stdout: p.stdout,
          stderr: p.stderr,
          stdout_truncated: p.stdout_truncated,
          stderr_truncated: p.stderr_truncated,
          state_saved: snapshot !== null,
          error: snapshot === null ? (p.snapshot_bytes > MAX_SNAPSHOT_BYTES ? `/work is ${p.snapshot_bytes} bytes gzipped, over the ${MAX_SNAPSHOT_BYTES} limit: files changed by this command were not kept (delete build output or caches)` : "the new state did not arrive in full; files changed by this command were not kept") : null,
        };
      } else {
        patch = { status: "failed", exit_code: v.exit_code, stdout: "", stderr: (v.stderr ?? "").slice(0, MAX_RUN_STDERR), error: v.timed_out ? "the command ran past the sandbox's time limit; files changed by it were not kept" : v.oom_killed ? "out of memory (512 MiB); files changed by this command were not kept" : p.error };
      }
    } else {
      patch = { status: "failed", error: v.error ?? `exec ${v.status}` };
    }
    await d.sql.run(
      `UPDATE sandbox_runs SET status = ?, exit_code = ?, stdout = ?, stderr = ?, stdout_truncated = ?, stderr_truncated = ?, state_saved = ?, duration_ms = ?, cost_usd = ?, error = ?, finished_at = ? WHERE id = ? AND status = 'running'`,
      [patch.status, patch.exit_code ?? null, patch.stdout ?? "", patch.stderr ?? "", patch.stdout_truncated ? 1 : 0, patch.stderr_truncated ? 1 : 0, patch.state_saved ? 1 : 0, v.duration_ms, v.cost_usd ?? 0, patch.error ?? null, ts, runId],
    );
    await d.sql.run(
      `UPDATE sandboxes SET ${snapshot !== null ? "snapshot = ?, " : ""}runs = runs + 1, cost_usd = cost_usd + ?, pending_exec = NULL, busy_until = NULL, updated_at = ? WHERE id = ? AND pending_exec = ?`,
      [...(snapshot !== null ? [snapshot] : []), v.cost_usd ?? 0, ts, sbx.id, runId],
    );
    const r = await d.sql.all(`SELECT * FROM sandboxes WHERE id = ?`, [sbx.id]);
    return toSandbox(r[0]!);
  }

  /** If a command was pending and has finished, fold it in. */
  async function settle(user: Buyer, sbx: Sandbox): Promise<Sandbox> {
    if (!sbx.pending_exec) return sbx;
    if (sbx.pending_exec.startsWith(LOCK_PREFIX)) {
      // A command is being queued right now; a lock left by a crash expires.
      if (sbx.busy_until && Date.parse(sbx.busy_until) > now()) return sbx;
      await d.sql.run(`UPDATE sandboxes SET pending_exec = NULL, busy_until = NULL WHERE id = ? AND pending_exec = ?`, [sbx.id, sbx.pending_exec]);
      return { ...sbx, pending_exec: null, busy_until: null };
    }
    let v: ExecViewLike;
    try {
      v = await d.exec.get(user, sbx.pending_exec);
    } catch {
      // The exec job is gone (pruned): release the lock, keep the old state.
      return finish(user, sbx, { id: sbx.pending_exec, status: "failed", exit_code: null, stdout: null, stderr: null, stdout_truncated: false, duration_ms: null, timed_out: false, oom_killed: false, cost_usd: 0, error: "the command's job is gone" });
    }
    if (v.status === "queued" || v.status === "running") return sbx;
    return finish(user, sbx, v);
  }

  function view(s: Sandbox) {
    let files = 0;
    let bytes = 0;
    try {
      for (const e of readSnapshot(s.snapshot)) {
        if (e.kind === "file") {
          files++;
          bytes += e.size;
        }
      }
    } catch {
      /* counted as empty */
    }
    return {
      id: s.id,
      object: "sandbox",
      name: s.name,
      image: s.image,
      network: s.network,
      env_keys: Object.keys(s.env),
      files,
      bytes,
      snapshot_bytes: Math.floor((s.snapshot.length * 3) / 4),
      max_snapshot_bytes: MAX_SNAPSHOT_BYTES,
      runs: s.runs,
      cost_usd: Math.round(s.cost_usd * 1e6) / 1e6,
      busy: !!s.pending_exec,
      pending_run: s.pending_exec,
      created_at: s.created_at,
      updated_at: s.updated_at,
      expires_at: iso(Date.parse(s.updated_at) + IDLE_MS),
    };
  }

  async function saveSnapshot(s: Sandbox, entries: TarEntry[]): Promise<Sandbox> {
    const snap = writeSnapshot(entries);
    const n = Math.floor((snap.length * 3) / 4);
    if (n > MAX_SNAPSHOT_BYTES) throw new SandboxError(413, "too_large", `/work would be ${n} bytes gzipped, over the ${MAX_SNAPSHOT_BYTES} limit`);
    const ts = iso();
    await d.sql.run(`UPDATE sandboxes SET snapshot = ?, updated_at = ? WHERE id = ? AND pending_exec IS NULL`, [snap, ts, s.id]);
    const r = await d.sql.all(`SELECT * FROM sandboxes WHERE id = ?`, [s.id]);
    const out = toSandbox(r[0]!);
    if (out.snapshot !== snap) throw new SandboxError(409, "busy", "a command is running in this sandbox; write files when it has finished");
    return out;
  }

  function entriesOf(s: Sandbox): TarEntry[] {
    try {
      return readSnapshot(s.snapshot);
    } catch (e) {
      throw new SandboxError(500, "corrupt", `this sandbox's state is unreadable: ${(e as Error).message}`);
    }
  }

  const service = {
    async create(user: Buyer, body: unknown) {
      await ensure();
      if (!user.coinpay_sub) throw new SandboxError(402, "no_account", "sandboxes run on your c0mpute balance: sign in with CoinPay first");
      const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
      const image = b.image == null ? DEFAULT_IMAGE : String(b.image);
      if (!Object.hasOwn(IMAGES, image)) throw new SandboxError(400, "bad_request", `image: one of ${Object.keys(IMAGES).join(", ")}`);
      const name = b.name == null ? null : String(b.name).slice(0, 80);
      const env = parseEnv(b.env);
      const network = b.network === true;
      await service.prune(user);
      const n = await d.sql.all(`SELECT COUNT(*) AS n FROM sandboxes WHERE user_id = ?`, [user.id]);
      if (Number(n[0]?.n ?? 0) >= MAX_SANDBOXES_PER_USER) throw new SandboxError(429, "too_many", `at most ${MAX_SANDBOXES_PER_USER} sandboxes; delete one first`);
      const ts = iso();
      const id = `sbx_${randomBytes(12).toString("base64url")}`;
      await d.sql.run(`INSERT INTO sandboxes (id, user_id, name, image, env, network, snapshot, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, '', ?, ?)`, [id, user.id, name, image, JSON.stringify(env), network ? 1 : 0, ts, ts]);
      let s = await load(user, id);
      if (b.files !== undefined) s = (await service.putFiles(user, id, { files: b.files })).sandbox;
      return view(s);
    },

    async list(user: Buyer) {
      await ensure();
      await service.prune(user);
      const rows = await d.sql.all(`SELECT * FROM sandboxes WHERE user_id = ? ORDER BY updated_at DESC`, [user.id]);
      return rows.map((r) => view(toSandbox(r)));
    },

    async get(user: Buyer, id: string) {
      const s = await load(user, id);
      const runs = await d.sql.all(`SELECT * FROM sandbox_runs WHERE sandbox_id = ? ORDER BY created_at DESC LIMIT 20`, [id]);
      return { ...view(s), recent_runs: runs.map((r) => runView(toRun(r))) };
    },

    async remove(user: Buyer, id: string) {
      const s = await load(user, id);
      await d.sql.run(`DELETE FROM sandboxes WHERE id = ? AND user_id = ?`, [s.id, user.id]);
      await d.sql.run(`DELETE FROM sandbox_runs WHERE sandbox_id = ?`, [s.id]);
      return { id: s.id, deleted: true };
    },

    /** Delete this person's sandboxes idle past IDLE_MS. */
    async prune(user: Buyer) {
      const before = iso(now() - IDLE_MS);
      const old = await d.sql.all(`SELECT id FROM sandboxes WHERE user_id = ? AND updated_at < ? AND pending_exec IS NULL`, [user.id, before]);
      for (const r of old) {
        await d.sql.run(`DELETE FROM sandboxes WHERE id = ?`, [r.id]);
        await d.sql.run(`DELETE FROM sandbox_runs WHERE sandbox_id = ?`, [r.id]);
      }
    },

    /**
     * Run a command in the sandbox. Waits up to `waitMs` for it; a command
     * still running comes back as status "running" (poll runStatus).
     */
    async exec(user: Buyer, id: string, body: unknown, waitMs: number) {
      const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
      const cmd = b.cmd ?? b.command;
      if (typeof cmd !== "string" || !cmd.trim()) throw new SandboxError(400, "bad_request", "cmd: the shell command to run");
      const stdin = b.stdin == null ? "" : b.stdin;
      if (typeof stdin !== "string") throw new SandboxError(400, "bad_request", "stdin: a string");
      if (Buffer.byteLength(cmd) + Buffer.byteLength(stdin) > MAX_CMD_AND_STDIN) throw new SandboxError(400, "bad_request", `cmd and stdin: at most ${MAX_CMD_AND_STDIN} bytes together (write bigger inputs as files first)`);
      const timeoutSecs = b.timeout_secs == null ? DEFAULT_TIMEOUT_SECS : Math.floor(Number(b.timeout_secs));
      if (!Number.isFinite(timeoutSecs) || timeoutSecs < 5 || timeoutSecs > MAX_TIMEOUT_SECS) throw new SandboxError(400, "bad_request", `timeout_secs: 5 to ${MAX_TIMEOUT_SECS}`);
      const maxUsd = b.max_usd == null ? DEFAULT_MAX_USD : Number(b.max_usd);
      if (!Number.isFinite(maxUsd) || maxUsd <= 0 || maxUsd > MAX_MAX_USD) throw new SandboxError(400, "bad_request", `max_usd: up to ${MAX_MAX_USD}`);
      let s = await load(user, id);
      if (s.pending_exec) throw new SandboxError(409, "busy", `a command is already running in this sandbox (run ${s.pending_exec})`, { run: s.pending_exec });
      // The job's own limit as exec will cut it; the command gets a few seconds less.
      const jobTimeout = timeoutFor(timeoutSecs, maxUsd);
      const inner = Math.max(1, jobTimeout - 4);
      const script = buildScript({ cmd, stdin, hasSnapshot: !!s.snapshot, innerTimeout: inner });
      const maxWait = b.max_wait_secs == null ? 120 : Number(b.max_wait_secs);
      if (!Number.isFinite(maxWait) || maxWait < 0 || maxWait > 3600) throw new SandboxError(400, "bad_request", "max_wait_secs: 0 to 3600");
      // Take the lock before queueing (only one command at a time, so no run
      // overwrites another's files, and a lost race is never billed).
      const lockId = `${LOCK_PREFIX}${randomBytes(9).toString("base64url")}`;
      await d.sql.run(`UPDATE sandboxes SET pending_exec = ?, busy_until = ?, updated_at = ? WHERE id = ? AND pending_exec IS NULL`, [lockId, iso(now() + 120_000), iso(), s.id]);
      const lock = await d.sql.all(`SELECT pending_exec FROM sandboxes WHERE id = ?`, [s.id]);
      if (lock[0]?.pending_exec !== lockId) throw new SandboxError(409, "busy", "another command started in this sandbox at the same moment");
      let job: { id: string };
      try {
        job = await d.exec.create(user, { cmd: script, image: s.image, stdin: s.snapshot, env: s.env, network: s.network, timeout_secs: timeoutSecs, max_usd: maxUsd, max_wait_secs: maxWait });
      } catch (e) {
        await d.sql.run(`UPDATE sandboxes SET pending_exec = NULL, busy_until = NULL WHERE id = ? AND pending_exec = ?`, [s.id, lockId]);
        throw e;
      }
      const ts = iso();
      await d.sql.run(`INSERT INTO sandbox_runs (id, sandbox_id, user_id, cmd, status, created_at) VALUES (?, ?, ?, ?, 'running', ?)`, [job.id, s.id, user.id, cmd.slice(0, 4000), ts]);
      await d.sql.run(`UPDATE sandboxes SET pending_exec = ?, busy_until = ?, updated_at = ? WHERE id = ? AND pending_exec = ?`, [job.id, iso(now() + (maxWait + timeoutSecs + 180) * 1000), ts, s.id, lockId]);
      s = { ...s, pending_exec: job.id };
      if (waitMs > 0) {
        const v = await d.exec.wait(user, job.id, waitMs);
        if (v.status !== "queued" && v.status !== "running") s = await finish(user, s, v);
      }
      return service.runStatus(user, id, job.id);
    },

    async runStatus(user: Buyer, id: string, runId: string) {
      await load(user, id); // settles a finished pending run
      const r = await getRun(runId);
      if (!r || r.sandbox_id !== id) throw new SandboxError(404, "not_found", "no such run in this sandbox");
      return runView(r);
    },

    /** List files (a directory) or read one file, from the snapshot. */
    async files(user: Buyer, id: string, path: string | null) {
      const s = await load(user, id);
      const entries = entriesOf(s);
      const dir = path === null ? "" : cleanPath(path);
      if (dir === null) throw new SandboxError(400, "bad_request", "path: inside /work, no ..");
      const exact = entries.find((e) => e.path === dir && dir !== "");
      if (exact && exact.kind === "file") {
        if (exact.size > MAX_READ_BYTES) throw new SandboxError(413, "too_large", `${dir} is ${exact.size} bytes; reads are up to ${MAX_READ_BYTES}`);
        const data = exact.data ?? Buffer.alloc(0);
        const text = data.toString("utf8");
        const isText = Buffer.from(text, "utf8").equals(data) && !text.includes("\0");
        return { type: "file", path: `/work/${dir}`, size: exact.size, mode: exact.mode.toString(8), encoding: isText ? "utf8" : "base64", content: isText ? text : data.toString("base64") };
      }
      if (exact && exact.kind === "symlink") return { type: "symlink", path: `/work/${dir}`, target: exact.linkname };
      const prefix = dir ? `${dir}/` : "";
      const under = entries.filter((e) => e.path && e.path.startsWith(prefix) && e.path !== dir);
      if (dir && !exact && !under.length) throw new SandboxError(404, "not_found", `/work/${dir} does not exist`);
      return {
        type: "dir",
        path: dir ? `/work/${dir}` : "/work",
        entries: under.slice(0, 5000).map((e) => ({ path: `/work/${e.path}`, type: e.kind, size: e.size, mode: e.mode.toString(8), mtime: e.mtime })),
      };
    },

    /** Write files into /work (no command runs; free). */
    async putFiles(user: Buyer, id: string, body: unknown) {
      const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
      const list = b.files;
      if (!Array.isArray(list) || !list.length || list.length > 500) throw new SandboxError(400, "bad_request", "files: [{path, content} | {path, content_b64}], 1 to 500");
      let total = 0;
      const files = list.map((f, i) => {
        const o = (f && typeof f === "object" ? f : {}) as Record<string, unknown>;
        const path = cleanPath(o.path);
        if (!path) throw new SandboxError(400, "bad_request", `files[${i}].path: inside /work, no ..`);
        let data: Buffer;
        if (typeof o.content_b64 === "string") data = Buffer.from(o.content_b64, "base64");
        else if (typeof o.content === "string") data = Buffer.from(o.content, "utf8");
        else throw new SandboxError(400, "bad_request", `files[${i}]: content (text) or content_b64`);
        total += data.length;
        const mode = o.executable === true ? 0o755 : typeof o.mode === "string" && /^[0-7]{3,4}$/.test(o.mode) ? parseInt(o.mode, 8) & 0o777 : 0o644;
        return { path, data, mode };
      });
      if (total > MAX_PUT_BYTES) throw new SandboxError(413, "too_large", `at most ${MAX_PUT_BYTES} bytes per write`);
      const s = await load(user, id);
      if (s.pending_exec) throw new SandboxError(409, "busy", "a command is running in this sandbox; write files when it has finished");
      let entries: TarEntry[];
      try {
        entries = putFiles(entriesOf(s), files, Math.floor(now() / 1000));
      } catch (e) {
        if (e instanceof SandboxError) throw e;
        throw new SandboxError(409, "conflict", (e as Error).message);
      }
      const out = await saveSnapshot(s, entries);
      return { sandbox: out, written: files.map((f) => ({ path: `/work/${f.path}`, size: f.data.length })) };
    },

    async removeFile(user: Buyer, id: string, path: string) {
      const p = cleanPath(path);
      if (!p) throw new SandboxError(400, "bad_request", "path: inside /work, no ..");
      const s = await load(user, id);
      if (s.pending_exec) throw new SandboxError(409, "busy", "a command is running in this sandbox");
      const r = removePath(entriesOf(s), p);
      if (!r.removed) throw new SandboxError(404, "not_found", `/work/${p} does not exist`);
      await saveSnapshot(s, r.entries);
      return { path: `/work/${p}`, removed: r.removed };
    },

    view,
  };
  return service;
}

export function runView(r: SandboxRun) {
  return {
    id: r.id,
    object: "sandbox.run",
    sandbox: r.sandbox_id,
    status: r.status,
    cmd: r.cmd,
    exit_code: r.exit_code,
    stdout: r.stdout,
    stderr: r.stderr,
    stdout_truncated: r.stdout_truncated,
    stderr_truncated: r.stderr_truncated,
    state_saved: r.state_saved,
    duration_ms: r.duration_ms,
    cost_usd: r.cost_usd,
    error: r.error,
    created_at: r.created_at,
    finished_at: r.finished_at,
  };
}

export type SandboxService = ReturnType<typeof createSandboxService>;
