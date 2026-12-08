// Agent sandboxes (DIP 0052): a persistent /work that survives between
// commands, on top of network exec (DIP 0040). Each command is one exec job
// in the same hardened container (no network by default, all caps dropped,
// read-only root, 1 CPU, 512 MiB): the job unpacks the sandbox's snapshot into
// /work, runs the command under a timeout, and prints its output and the new
// snapshot. Files are read, listed and written here from the snapshot, without
// running anything. Price: each command is an exec job at the exec price;
// files and storage cost nothing.
//
// Sandboxes v2 (DIP 0055): snapshots are stored encrypted off the row (see
// blobs.ts; the row keeps a reference and a sealed key), and a snapshot too
// big for the 1 MiB stdin/stdout reaches a network sandbox's container by a
// short-lived signed URL and comes back by signed uploads in 4 MiB parts.
// Rows from before v2 keep their inline snapshot until their next save.

import { randomBytes } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import type { Row, Sql } from "../chat/store";
import { DEFAULT_IMAGE, DEFAULT_MAX_USD, DEFAULT_TIMEOUT_SECS, ExecError, IMAGES, MAX_ENV, MAX_ENV_VALUE, MAX_MAX_USD, MAX_TIMEOUT_SECS, timeoutFor, type Buyer } from "../exec/service";
import type { SnapshotStore } from "./blobs";
import { signUrl, verifyUrl } from "./crypto";
import { cleanPath, parseTar, putFiles, readSnapshot, removePath, writeTar, type TarEntry } from "./tar";

export const SANDBOX_ID = /^sbx_[A-Za-z0-9_-]{6,40}$/;
export const MAX_SANDBOXES_PER_USER = 20;
/** Gzipped snapshot ceiling for the inline path: it travels as base64 in a 1 MiB stdin and back in a 1 MiB stdout. */
export const MAX_SNAPSHOT_BYTES = 560_000;
export const INLINE_SNAPSHOT_BYTES = MAX_SNAPSHOT_BYTES;
/**
 * Default ceiling for a stored snapshot (C0MPUTE_SANDBOX_MAX_BYTES). The exec
 * container's /work is a 256 MiB tmpfs, so no /work can be bigger than this.
 */
export const DEFAULT_MAX_BYTES = 256 * 1024 * 1024;
/** Largest snapshot the files API opens on the server (C0MPUTE_SANDBOX_FILES_MAX_BYTES); bigger ones are read with exec. */
export const DEFAULT_FILES_MAX_BYTES = 64 * 1024 * 1024;
/** One upload part from the container (dd reads 4 MiB; a little slack). */
export const PART_BYTES = 4 * 1024 * 1024;
export const MAX_PART_BYTES = PART_BYTES + 64 * 1024;
/** A part's request body: base64 of a part, plus slack. */
export const MAX_PART_BODY = Math.ceil((MAX_PART_BYTES * 4) / 3) + 1024;
export const MAX_PARTS = 8192;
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
  // Snapshot parts a container uploaded during a run, folded in when the run finishes.
  `CREATE TABLE IF NOT EXISTS sandbox_parts (
     xfer        TEXT NOT NULL,
     idx         INTEGER NOT NULL,
     bytes       INTEGER NOT NULL,
     data        TEXT NOT NULL,
     created_at  TEXT NOT NULL,
     PRIMARY KEY (xfer, idx)
   )`,
];

/** Columns added by v2 (DIP 0055); "duplicate column" means it ran before. */
export const SANDBOX_MIGRATIONS = [
  `ALTER TABLE sandboxes ADD COLUMN snapshot_ref TEXT`,
  `ALTER TABLE sandboxes ADD COLUMN snapshot_key TEXT`,
  `ALTER TABLE sandboxes ADD COLUMN snapshot_bytes INTEGER`,
  `ALTER TABLE sandboxes ADD COLUMN file_count INTEGER`,
  `ALTER TABLE sandboxes ADD COLUMN file_bytes INTEGER`,
  `ALTER TABLE sandboxes ADD COLUMN pending_xfer TEXT`,
];

export type Sandbox = {
  id: string;
  user_id: string;
  name: string | null;
  image: string;
  env: Record<string, string>;
  network: boolean;
  /** Legacy inline snapshot (base64 tar.gz); "" once the snapshot is stored off the row. */
  snapshot: string;
  snapshot_ref: string | null;
  snapshot_key: string | null;
  /** Gzipped size of the current snapshot, whichever way it is kept. */
  snapshot_bytes: number;
  file_count: number | null;
  file_bytes: number | null;
  runs: number;
  cost_usd: number;
  pending_exec: string | null;
  pending_xfer: string | null;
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
  snapshot_ref: r.snapshot_ref == null || r.snapshot_ref === "" ? null : String(r.snapshot_ref),
  snapshot_key: r.snapshot_key == null ? null : String(r.snapshot_key),
  snapshot_bytes: r.snapshot_ref ? Number(r.snapshot_bytes ?? 0) : Math.floor((String(r.snapshot ?? "").length * 3) / 4),
  file_count: r.file_count == null ? null : Number(r.file_count),
  file_bytes: r.file_bytes == null ? null : Number(r.file_bytes),
  runs: Number(r.runs ?? 0),
  cost_usd: Number(r.cost_usd ?? 0),
  pending_exec: r.pending_exec == null ? null : String(r.pending_exec),
  pending_xfer: r.pending_xfer == null ? null : String(r.pending_xfer),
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

/** How the script gets /work in: nothing, the snapshot on stdin, or a signed URL. */
export type Restore = "none" | "inline" | "remote";

/** A shell function that fetches a URL to stdout with whatever the image has (busybox wget on the alpine images). */
const GET_FN = [
  "sbx_get() {",
  "  if command -v wget >/dev/null 2>&1; then wget -q -O- \"$1\"",
  "  elif command -v curl >/dev/null 2>&1; then curl -fsS \"$1\"",
  "  elif command -v python3 >/dev/null 2>&1; then python3 -c 'import sys,shutil,urllib.request as u; shutil.copyfileobj(u.urlopen(sys.argv[1]), sys.stdout.buffer)' \"$1\"",
  "  elif command -v node >/dev/null 2>&1; then node -e 'fetch(process.argv[1]).then(async r=>{if(!r.ok)process.exit(1);for await(const c of r.body)process.stdout.write(c)}).catch(()=>process.exit(1))' \"$1\"",
  "  else return 127; fi",
  "}",
].join("\n");

/**
 * Upload a file ($1) to a URL ($2), base64 (`&enc=b64`): busybox wget sends
 * --post-file as a C string, so a NUL byte would cut a binary part short.
 * PUT where the client can, POST with wget (the server takes both).
 */
const PUT_FN = [
  "sbx_put() {",
  "  base64 \"$1\" | tr -d '\\n' >/tmp/.b || return 1",
  "  set -- /tmp/.b \"$2&enc=b64\"",
  "  if command -v wget >/dev/null 2>&1; then wget -q -O /dev/null --header 'content-type: text/plain' --post-file=\"$1\" \"$2\"",
  "  elif command -v curl >/dev/null 2>&1; then curl -fsS -o /dev/null -X PUT --data-binary @\"$1\" \"$2\"",
  "  elif command -v python3 >/dev/null 2>&1; then python3 -c 'import sys,urllib.request as u; u.urlopen(u.Request(sys.argv[2], data=open(sys.argv[1],\"rb\").read(), method=\"PUT\", headers={\"content-type\":\"text/plain\"}))' \"$1\" \"$2\"",
  "  elif command -v node >/dev/null 2>&1; then node -e 'fetch(process.argv[2],{method:\"PUT\",body:require(\"fs\").readFileSync(process.argv[1]),headers:{\"content-type\":\"text/plain\"}}).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))' \"$1\" \"$2\"",
  "  else return 127; fi",
  "}",
].join("\n");

/**
 * The shell script one sandbox command runs as (the exec job's `cmd`). The
 * command and its stdin travel base64 inside the script, so no quoting of the
 * caller's text is ever needed. The command runs under `timeout` a few
 * seconds short of the job's own limit so the new snapshot is still written
 * when it runs long.
 *
 * /work comes in on stdin (`inline`, the snapshot is at most 560,000 bytes
 * gzipped) or from `getUrl` (`remote`). It goes back inline when it fits,
 * else, with `putUrl`, as uploads of 4 MiB parts (`&part=N`) streamed from
 * tar through a fifo (the container's /tmp is only 64 MiB). The report line
 * says which: `@@C0SBX1 rc out err bytes inline|upload|none|fail parts`.
 */
export function buildScript(o: { cmd: string; stdin: string; hasSnapshot: boolean; innerTimeout: number; restore?: Restore; getUrl?: string | null; putUrl?: string | null; inlineMax?: number; maxBytes?: number }): string {
  const restore: Restore = o.restore ?? (o.hasSnapshot ? "inline" : "none");
  const inlineMax = o.inlineMax ?? INLINE_SNAPSHOT_BYTES;
  const maxBytes = o.maxBytes ?? DEFAULT_MAX_BYTES;
  const q = (u: string) => `'${u.replace(/'/g, "")}'`;
  const lines = ["cd /work || exit 97"];
  if (restore === "remote" || o.putUrl) lines.push(GET_FN, PUT_FN);
  if (restore === "inline") lines.push(`base64 -d | tar xzof - 2>/tmp/.x || { echo "${FRAME} restore_failed"; head -c 2000 /tmp/.x; exit 98; }`);
  else if (restore === "remote" && o.getUrl) {
    lines.push(
      "cat >/dev/null",
      `{ sbx_get ${q(o.getUrl)} || echo x >/tmp/.gf; } | tar xzof - 2>/tmp/.x`,
      `if [ $? -ne 0 ] || [ -e /tmp/.gf ]; then echo "${FRAME} restore_failed"; echo "could not download or unpack the snapshot (does the image have wget, curl, python3 or node?)"; head -c 2000 /tmp/.x; exit 98; fi`,
    );
  } else lines.push("cat >/dev/null");
  lines.push(
    `printf %s '${b64(o.cmd)}' | base64 -d >/tmp/.c`,
    `printf %s '${b64(o.stdin)}' | base64 -d >/tmp/.i`,
    `timeout ${o.innerTimeout} sh /tmp/.c </tmp/.i >/tmp/.o 2>/tmp/.e`,
    "rc=$?",
    "cd /work",
    "np=0",
  );
  if (!o.putUrl) {
    lines.push(`tar czf /tmp/.t . 2>/tmp/.x; ts=$(wc -c </tmp/.t)`, `if [ "$ts" -le ${inlineMax} ]; then mode=inline; else mode=none; fi`);
  } else {
    const put = q(o.putUrl);
    lines.push(
      // GNU and newer busybox dd fill whole blocks from a pipe; without it the
      // parts are just smaller (the loop runs until a read comes back empty).
      "if dd if=/dev/null of=/dev/null iflag=fullblock 2>/dev/null; then fb=iflag=fullblock; else fb=; fi",
      `rd() { dd bs=${PART_BYTES} count=1 $fb of="$1" <&3 2>/dev/null; }`,
      "rm -f /tmp/.f /tmp/.t /tmp/.n; mkfifo /tmp/.f || exit 96",
      "tar czf - . 2>/tmp/.x >/tmp/.f &",
      "exec 3</tmp/.f",
      "rd /tmp/.t; ts=$(wc -c </tmp/.t); rd /tmp/.n",
      `if [ ! -s /tmp/.n ] && [ "$ts" -le ${inlineMax} ]; then mode=inline`,
      "else",
      `  mode=upload; sbx_put /tmp/.t ${put}"&part=0" || mode=fail; np=1`,
      "  while [ \"$mode\" = upload ] && [ -s /tmp/.n ]; do",
      "    mv /tmp/.n /tmp/.t; ts=$((ts + $(wc -c </tmp/.t)))",
      `    if [ "$ts" -gt ${maxBytes} ]; then mode=none; break; fi`,
      `    sbx_put /tmp/.t ${put}"&part=$np" || mode=fail; np=$((np + 1))`,
      "    rd /tmp/.n",
      "  done",
      "fi",
      // Drain what is left (a failed or too-big upload) so tar can exit.
      "cat <&3 >/dev/null; exec 3<&-; wait",
    );
  }
  lines.push(
    `echo "${FRAME} $rc $(wc -c </tmp/.o) $(wc -c </tmp/.e) $ts $mode $np"`,
    `head -c ${MAX_RUN_STDOUT} /tmp/.o | base64 | tr -d '\\n'; echo`,
    `head -c ${MAX_RUN_STDERR} /tmp/.e | base64 | tr -d '\\n'; echo`,
    `if [ "$mode" = inline ]; then base64 </tmp/.t | tr -d '\\n'; fi; echo`,
    `echo "${FRAME} end"`,
  );
  return lines.join("\n");
}

export type ParsedRun =
  | { ok: true; exit_code: number; stdout: string; stderr: string; stdout_truncated: boolean; stderr_truncated: boolean; snapshot: string | null; snapshot_bytes: number; mode: "inline" | "upload" | "none" | "fail"; parts: number; complete: boolean }
  | { ok: false; error: string };

/** Read a finished job's stdout back into the command's output and the new snapshot. */
export function parseRunOutput(stdout: string, inlineMax = INLINE_SNAPSHOT_BYTES): ParsedRun {
  const lines = stdout.split("\n");
  const at = lines.findIndex((l) => l.startsWith(`${FRAME} `));
  if (at === -1) return { ok: false, error: "the sandbox did not report back (killed before it finished?)" };
  const head = lines[at]!.slice(FRAME.length + 1).split(" ");
  if (head[0] === "restore_failed") return { ok: false, error: `the snapshot did not unpack: ${lines.slice(at + 1).join("\n").slice(0, 500)}` };
  const [rc, outN, errN, snapN] = head.slice(0, 4).map((x) => Number(x));
  if (![rc, outN, errN, snapN].every(Number.isFinite)) return { ok: false, error: "the sandbox's report is unreadable" };
  // Reports from before v2 have no mode: they are inline (or too big).
  const rawMode = head[4] ?? (snapN! <= inlineMax ? "inline" : "none");
  const mode = (["inline", "upload", "none", "fail"].includes(rawMode) ? rawMode : "none") as "inline" | "upload" | "none" | "fail";
  const parts = Number(head[5] ?? 0) || 0;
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
    snapshot: done && mode === "inline" && snapN! <= inlineMax ? snapLine : null,
    snapshot_bytes: snapN!,
    mode,
    parts,
    complete: done,
  };
}

export class SandboxError extends ExecError {}

export type SandboxDeps = {
  sql: Sql;
  exec: ExecLike;
  now?: () => number;
  /** Encrypted snapshot storage (blobs.ts). Absent: snapshots stay inline on the row under the 560,000-byte cap (v1). */
  store?: SnapshotStore | null;
  /** The server's master key: signs the snapshot URLs. Needed with `store`. */
  master?: Buffer | null;
  /** This site's public origin, for the URLs a container fetches and uploads through. */
  siteUrl?: string;
  /** Largest stored snapshot, gzipped (C0MPUTE_SANDBOX_MAX_BYTES). */
  maxBytes?: number;
  /** Largest snapshot the files API opens here (C0MPUTE_SANDBOX_FILES_MAX_BYTES). */
  filesMaxBytes?: number;
  /** Called when a sandbox is deleted or pruned (stop its processes, revoke its tokens). */
  onRemove?: (sandboxId: string) => Promise<void>;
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

/** A transfer id a read-only URL carries (for a process host fetching /work); exec transfers are bound to the run's lock. */
const RO_PREFIX = "ro_";

function countFiles(entries: TarEntry[]) {
  let files = 0;
  let bytes = 0;
  for (const e of entries) {
    if (e.kind === "file") {
      files++;
      bytes += e.size;
    }
  }
  return { files, bytes };
}

export function createSandboxService(d: SandboxDeps) {
  const now = d.now ?? Date.now;
  const iso = (t = now()) => new Date(t).toISOString();
  const store = d.store && d.master ? d.store : null;
  const maxBytes = d.maxBytes && d.maxBytes > 0 ? d.maxBytes : DEFAULT_MAX_BYTES;
  const filesMax = d.filesMaxBytes && d.filesMaxBytes > 0 ? d.filesMaxBytes : DEFAULT_FILES_MAX_BYTES;
  const site = (d.siteUrl ?? "https://c0mpute.com").replace(/\/$/, "");
  let ready: Promise<void> | null = null;
  const ensure = () =>
    (ready ??= (async () => {
      for (const q of SANDBOX_SCHEMA) await d.sql.run(q);
      for (const q of SANDBOX_MIGRATIONS) {
        try {
          await d.sql.run(q);
        } catch (e) {
          if (!/duplicate column/i.test(String((e as Error).message))) throw e;
        }
      }
    })().catch((e) => {
      ready = null;
      throw e;
    }));

  /**
   * The most /work may hold for this sandbox, gzipped. Without stored
   * snapshots, and for sandboxes with no network (their container cannot
   * fetch a URL), the snapshot has to ride stdin: the inline cap.
   */
  const capFor = (s: Pick<Sandbox, "network">) => (store && s.network ? maxBytes : INLINE_SNAPSHOT_BYTES);
  const capHint = (s: Pick<Sandbox, "network">) =>
    store && s.network ? "" : store ? " (bigger snapshots need a sandbox created with network: true, so its container can fetch them)" : " (bigger snapshots need encrypted snapshot storage, which this server has not configured)";

  async function row(id: string): Promise<Sandbox | null> {
    const r = await d.sql.all(`SELECT * FROM sandboxes WHERE id = ?`, [id]);
    return r[0] ? toSandbox(r[0]) : null;
  }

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

  /** The current snapshot's gzipped bytes (empty when /work is empty). */
  async function snapshotGz(s: Sandbox): Promise<Buffer> {
    if (s.snapshot_ref) {
      if (!store || !s.snapshot_key) throw new SandboxError(503, "storage_unavailable", "this sandbox's files are in encrypted storage, which is not configured on this server right now");
      try {
        return await store.get(s.id, s.snapshot_ref, s.snapshot_key);
      } catch (e) {
        throw new SandboxError(503, "storage_unavailable", `could not read this sandbox's files from storage: ${(e as Error).message}`);
      }
    }
    return s.snapshot ? Buffer.from(s.snapshot, "base64") : Buffer.alloc(0);
  }

  /**
   * The row patch for a new snapshot: stored encrypted off the row when a
   * store is configured (a legacy inline snapshot moves off the row here),
   * else inline. `stored` is the new blob, to drop again if the write loses.
   */
  async function prepare(s: Sandbox, gz: Buffer, counts: { files: number; bytes: number } | null): Promise<{ sets: string; params: unknown[]; stored: { ref: string; key: string } | null }> {
    const fc = counts ? counts.files : null;
    const fb = counts ? counts.bytes : null;
    if (!gz.length) return { sets: `snapshot = '', snapshot_ref = NULL, snapshot_key = NULL, snapshot_bytes = 0, file_count = 0, file_bytes = 0`, params: [], stored: null };
    if (store) {
      const put = await store.put(s.id, gz);
      return { sets: `snapshot = '', snapshot_ref = ?, snapshot_key = ?, snapshot_bytes = ?, file_count = ?, file_bytes = ?`, params: [put.ref, put.key, put.bytes, fc, fb], stored: put };
    }
    return { sets: `snapshot = ?, snapshot_ref = NULL, snapshot_key = NULL, snapshot_bytes = ?, file_count = ?, file_bytes = ?`, params: [gz.toString("base64"), gz.length, fc, fb], stored: null };
  }

  /** After a row update: drop the blob that lost, or the one the winner replaced. */
  async function settleBlobs(before: Sandbox, after: Sandbox, stored: { ref: string; key: string } | null) {
    if (!store) return;
    const won = stored ? after.snapshot_ref === stored.ref : after.snapshot_ref !== before.snapshot_ref || after.snapshot !== before.snapshot;
    if (stored && !won) await store.remove(before.id, stored.ref, stored.key);
    if (won && before.snapshot_ref && before.snapshot_key && before.snapshot_ref !== after.snapshot_ref) await store.remove(before.id, before.snapshot_ref, before.snapshot_key);
  }

  /** File counts for a snapshot small enough to open here (null when it is not). */
  function countsOf(gz: Buffer) {
    if (!gz.length) return { files: 0, bytes: 0 };
    if (gz.length > filesMax) return null;
    try {
      return countFiles(parseTar(gunzipSync(gz)));
    } catch {
      return null;
    }
  }

  async function takeParts(xfer: string): Promise<Buffer[]> {
    const rows = await d.sql.all(`SELECT idx, data FROM sandbox_parts WHERE xfer = ? ORDER BY idx`, [xfer]);
    return rows.map((r) => Buffer.from(String(r.data), "base64"));
  }

  /** Apply a finished pending command to the sandbox (idempotent). */
  async function finish(user: Buyer, sbx: Sandbox, v: ExecViewLike): Promise<Sandbox> {
    const runId = sbx.pending_exec!;
    const xfer = sbx.pending_xfer;
    const ts = iso();
    const cap = capFor(sbx);
    let patch: Partial<SandboxRun>;
    let gz: Buffer | null = null;
    if (v.status === "done") {
      const p = parseRunOutput(v.stdout ?? "");
      if (p.ok) {
        let why: string | null = null;
        if (!p.complete) why = "the new state did not arrive in full; files changed by this command were not kept";
        else if (p.mode === "inline" && p.snapshot !== null) gz = Buffer.from(p.snapshot, "base64");
        else if (p.mode === "upload" && xfer) {
          const parts = await takeParts(xfer);
          const got = parts.reduce((n, b) => n + b.length, 0);
          if (parts.length !== p.parts || got !== p.snapshot_bytes) why = `the new state arrived incomplete (${parts.length}/${p.parts} parts, ${got}/${p.snapshot_bytes} bytes); files changed by this command were not kept`;
          else if (got > cap) why = `/work is ${got} bytes gzipped, over the ${cap} limit: files changed by this command were not kept`;
          else gz = Buffer.concat(parts);
        } else if (p.mode === "fail") why = "the new state could not be uploaded from the container; files changed by this command were not kept";
        else why = `/work is ${p.snapshot_bytes} bytes gzipped, over the ${p.snapshot_bytes > cap ? cap : INLINE_SNAPSHOT_BYTES} limit${capHint(sbx)}: files changed by this command were not kept (delete build output or caches)`;
        patch = { status: "done", exit_code: p.exit_code, stdout: p.stdout, stderr: p.stderr, stdout_truncated: p.stdout_truncated, stderr_truncated: p.stderr_truncated, state_saved: gz !== null, error: why };
      } else {
        patch = { status: "failed", exit_code: v.exit_code, stdout: "", stderr: (v.stderr ?? "").slice(0, MAX_RUN_STDERR), error: v.timed_out ? "the command ran past the sandbox's time limit; files changed by it were not kept" : v.oom_killed ? "out of memory (512 MiB); files changed by this command were not kept" : p.error };
      }
    } else {
      patch = { status: "failed", error: v.error ?? `exec ${v.status}` };
    }
    let prep: Awaited<ReturnType<typeof prepare>> | null = null;
    if (gz !== null) {
      try {
        prep = await prepare(sbx, gz, countsOf(gz));
      } catch (e) {
        patch = { ...patch, state_saved: false, error: `the new state could not be stored (${(e as Error).message}); files changed by this command were not kept` };
      }
    }
    await d.sql.run(
      `UPDATE sandbox_runs SET status = ?, exit_code = ?, stdout = ?, stderr = ?, stdout_truncated = ?, stderr_truncated = ?, state_saved = ?, duration_ms = ?, cost_usd = ?, error = ?, finished_at = ? WHERE id = ? AND status = 'running'`,
      [patch.status, patch.exit_code ?? null, patch.stdout ?? "", patch.stderr ?? "", patch.stdout_truncated ? 1 : 0, patch.stderr_truncated ? 1 : 0, patch.state_saved ? 1 : 0, v.duration_ms, v.cost_usd ?? 0, patch.error ?? null, ts, runId],
    );
    await d.sql.run(
      `UPDATE sandboxes SET ${prep ? `${prep.sets}, ` : ""}runs = runs + 1, cost_usd = cost_usd + ?, pending_exec = NULL, pending_xfer = NULL, busy_until = NULL, updated_at = ? WHERE id = ? AND pending_exec = ?`,
      [...(prep ? prep.params : []), v.cost_usd ?? 0, ts, sbx.id, runId],
    );
    if (xfer) await d.sql.run(`DELETE FROM sandbox_parts WHERE xfer = ?`, [xfer]);
    const after = (await row(sbx.id))!;
    if (prep) await settleBlobs(sbx, after, prep.stored);
    return after;
  }

  /** If a command was pending and has finished, fold it in. */
  async function settle(user: Buyer, sbx: Sandbox): Promise<Sandbox> {
    if (!sbx.pending_exec) return sbx;
    if (sbx.pending_exec.startsWith(LOCK_PREFIX)) {
      // A command is being queued right now; a lock left by a crash expires.
      if (sbx.busy_until && Date.parse(sbx.busy_until) > now()) return sbx;
      await d.sql.run(`UPDATE sandboxes SET pending_exec = NULL, pending_xfer = NULL, busy_until = NULL WHERE id = ? AND pending_exec = ?`, [sbx.id, sbx.pending_exec]);
      return { ...sbx, pending_exec: null, pending_xfer: null, busy_until: null };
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
    let files = s.file_count;
    let bytes = s.file_bytes;
    if (!s.snapshot_ref && (files === null || bytes === null)) {
      // A v1 row: count from the inline snapshot.
      try {
        ({ files, bytes } = countFiles(readSnapshot(s.snapshot)));
      } catch {
        files = 0;
        bytes = 0;
      }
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
      snapshot_bytes: s.snapshot_bytes,
      max_snapshot_bytes: capFor(s),
      snapshot_storage: s.snapshot_ref ? (s.snapshot_ref.startsWith("c0p1:") ? "c0mpute" : "database") : s.snapshot ? "inline" : null,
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
    const gz = entries.length ? gzipSync(writeTar(entries), { level: 9 }) : Buffer.alloc(0);
    const cap = capFor(s);
    if (gz.length > cap) throw new SandboxError(413, "too_large", `/work would be ${gz.length} bytes gzipped, over the ${cap} limit${capHint(s)}`);
    const prep = await prepare(s, gz, countFiles(entries));
    await d.sql.run(`UPDATE sandboxes SET ${prep.sets}, updated_at = ? WHERE id = ? AND pending_exec IS NULL AND COALESCE(snapshot_ref, '') = ? AND snapshot = ?`, [...prep.params, iso(), s.id, s.snapshot_ref ?? "", s.snapshot]);
    const out = (await row(s.id))!;
    const won = prep.stored ? out.snapshot_ref === prep.stored.ref : out.snapshot === (gz.length && !store ? gz.toString("base64") : "") && out.snapshot_ref === null;
    if (!won) {
      if (prep.stored && store) await store.remove(s.id, prep.stored.ref, prep.stored.key);
      throw new SandboxError(409, "busy", "a command is running in this sandbox, or its files changed meanwhile; try again when it has finished");
    }
    if (store && s.snapshot_ref && s.snapshot_key && s.snapshot_ref !== out.snapshot_ref) await store.remove(s.id, s.snapshot_ref, s.snapshot_key);
    return out;
  }

  async function entriesOf(s: Sandbox): Promise<TarEntry[]> {
    if (s.snapshot_bytes > filesMax) throw new SandboxError(413, "too_large", `/work is ${s.snapshot_bytes} bytes gzipped; the files API opens snapshots up to ${filesMax} bytes. Use exec (ls, cat, base64) for this one.`);
    const gz = await snapshotGz(s);
    try {
      return gz.length ? parseTar(gunzipSync(gz)) : [];
    } catch (e) {
      throw new SandboxError(500, "corrupt", `this sandbox's state is unreadable: ${(e as Error).message}`);
    }
  }

  /** A signed URL for the container (or a process host) to fetch /work or upload it. */
  function transferUrl(sandboxId: string, xfer: string, op: "get" | "put", ttlSecs: number) {
    const exp = Math.floor(now() / 1000) + Math.ceil(ttlSecs);
    const sig = signUrl(d.master!, sandboxId, xfer, op, exp);
    return `${site}/api/v1/sandboxes/${sandboxId}/snapshot?x=${xfer}&op=${op}&exp=${exp}&sig=${sig}`;
  }

  /** Check a snapshot URL: the signature, the expiry, and that the transfer is still the sandbox's live one. */
  async function checkTransfer(sandboxId: string, q: URLSearchParams, op: "get" | "put"): Promise<Sandbox> {
    await ensure();
    const x = q.get("x") ?? "";
    // A read-only fetch (a process host loading /work) needs only the signing
    // key: it serves whatever the sandbox has, a v1 inline snapshot included.
    // Uploads need encrypted storage.
    if (!d.master || (!store && !(op === "get" && x.startsWith(RO_PREFIX)))) throw new SandboxError(404, "not_found", "snapshot transfers are not configured");
    if (!SANDBOX_ID.test(sandboxId)) throw new SandboxError(404, "not_found", "no such sandbox");
    const exp = Number(q.get("exp"));
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(x) || !Number.isInteger(exp) || q.get("op") !== op) throw new SandboxError(403, "forbidden", "bad snapshot URL");
    const v = verifyUrl(d.master, sandboxId, x, op, exp, q.get("sig") ?? "", now());
    if (v === "bad") throw new SandboxError(403, "forbidden", "bad snapshot URL signature");
    if (v === "expired") throw new SandboxError(401, "expired", "this snapshot URL has expired");
    const s = await row(sandboxId);
    if (!s) throw new SandboxError(404, "not_found", "no such sandbox");
    if (!(op === "get" && x.startsWith(RO_PREFIX)) && s.pending_xfer !== x) throw new SandboxError(410, "gone", "this snapshot URL belongs to a command that has finished");
    return s;
  }

  async function drop(s: Sandbox) {
    await d.sql.run(`DELETE FROM sandboxes WHERE id = ?`, [s.id]);
    await d.sql.run(`DELETE FROM sandbox_runs WHERE sandbox_id = ?`, [s.id]);
    if (s.pending_xfer) await d.sql.run(`DELETE FROM sandbox_parts WHERE xfer = ?`, [s.pending_xfer]);
    if (store && s.snapshot_ref && s.snapshot_key) await store.remove(s.id, s.snapshot_ref, s.snapshot_key);
    if (d.onRemove) await d.onRemove(s.id).catch((e) => console.warn(`sandbox ${s.id}: cleanup after delete failed: ${(e as Error).message}`));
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
      await drop(s);
      return { id: s.id, deleted: true };
    },

    /** Delete this person's sandboxes idle past IDLE_MS. */
    async prune(user: Buyer) {
      const before = iso(now() - IDLE_MS);
      const old = await d.sql.all(`SELECT * FROM sandboxes WHERE user_id = ? AND updated_at < ? AND pending_exec IS NULL`, [user.id, before]);
      for (const r of old) await drop(toSandbox(r));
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
      const maxWait = b.max_wait_secs == null ? 120 : Number(b.max_wait_secs);
      if (!Number.isFinite(maxWait) || maxWait < 0 || maxWait > 3600) throw new SandboxError(400, "bad_request", "max_wait_secs: 0 to 3600");
      // How /work gets in and out: on stdin/stdout when it fits, else (a
      // network sandbox with stored snapshots) by signed URLs on this site.
      const remoteOk = !!store && s.network;
      if (s.snapshot_bytes > INLINE_SNAPSHOT_BYTES && !remoteOk) throw new SandboxError(413, "too_large", `/work is ${s.snapshot_bytes} bytes gzipped, over the ${INLINE_SNAPSHOT_BYTES} that fit on stdin${capHint(s)}`);
      const restore: Restore = s.snapshot_bytes === 0 ? "none" : s.snapshot_bytes <= INLINE_SNAPSHOT_BYTES ? "inline" : "remote";
      const stdinSnapshot = restore === "inline" ? (await snapshotGz(s)).toString("base64") : "";
      const xfer = remoteOk ? randomBytes(18).toString("base64url") : null;
      const urlTtl = maxWait + timeoutSecs + 300;
      const script = buildScript({
        cmd,
        stdin,
        hasSnapshot: restore === "inline",
        innerTimeout: inner,
        restore,
        getUrl: xfer && restore === "remote" ? transferUrl(s.id, xfer, "get", urlTtl) : null,
        putUrl: xfer ? transferUrl(s.id, xfer, "put", urlTtl) : null,
        maxBytes: capFor(s),
      });
      // Take the lock before queueing (only one command at a time, so no run
      // overwrites another's files, and a lost race is never billed).
      const lockId = `${LOCK_PREFIX}${randomBytes(9).toString("base64url")}`;
      await d.sql.run(`UPDATE sandboxes SET pending_exec = ?, pending_xfer = ?, busy_until = ?, updated_at = ? WHERE id = ? AND pending_exec IS NULL`, [lockId, xfer, iso(now() + 120_000), iso(), s.id]);
      const lock = await d.sql.all(`SELECT pending_exec FROM sandboxes WHERE id = ?`, [s.id]);
      if (lock[0]?.pending_exec !== lockId) throw new SandboxError(409, "busy", "another command started in this sandbox at the same moment");
      let job: { id: string };
      try {
        job = await d.exec.create(user, { cmd: script, image: s.image, stdin: stdinSnapshot, env: s.env, network: s.network, timeout_secs: timeoutSecs, max_usd: maxUsd, max_wait_secs: maxWait });
      } catch (e) {
        await d.sql.run(`UPDATE sandboxes SET pending_exec = NULL, pending_xfer = NULL, busy_until = NULL WHERE id = ? AND pending_exec = ?`, [s.id, lockId]);
        throw e;
      }
      const ts = iso();
      await d.sql.run(`INSERT INTO sandbox_runs (id, sandbox_id, user_id, cmd, status, created_at) VALUES (?, ?, ?, ?, 'running', ?)`, [job.id, s.id, user.id, cmd.slice(0, 4000), ts]);
      await d.sql.run(`UPDATE sandboxes SET pending_exec = ?, busy_until = ?, updated_at = ? WHERE id = ? AND pending_exec = ?`, [job.id, iso(now() + (maxWait + timeoutSecs + 180) * 1000), ts, s.id, lockId]);
      s = { ...s, pending_exec: job.id, pending_xfer: xfer };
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
      const entries = await entriesOf(s);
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
        entries = putFiles(await entriesOf(s), files, Math.floor(now() / 1000));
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
      const r = removePath(await entriesOf(s), p);
      if (!r.removed) throw new SandboxError(404, "not_found", `/work/${p} does not exist`);
      await saveSnapshot(s, r.entries);
      return { path: `/work/${p}`, removed: r.removed };
    },

    /** A sandbox the caller owns, settled (for the process and token routes). */
    load: (user: Buyer, id: string) => load(user, id),

    /** GET /snapshot?x&op=get&exp&sig: the current /work as a gzipped tar, for the container or a process host. */
    async transferGet(id: string, q: URLSearchParams): Promise<Buffer> {
      const s = await checkTransfer(id, q, "get");
      return snapshotGz(s);
    },

    /** PUT|POST /snapshot?x&op=put&exp&sig&part=N: one part of the new /work, from the running container. */
    async transferPut(id: string, q: URLSearchParams, raw: Buffer) {
      const s = await checkTransfer(id, q, "put");
      // The container sends parts base64 (enc=b64, see PUT_FN); raw bytes are taken too.
      const body = q.get("enc") === "b64" ? Buffer.from(raw.toString("latin1").replace(/\s+/g, ""), "base64") : raw;
      const idx = Number(q.get("part"));
      if (!Number.isInteger(idx) || idx < 0 || idx >= MAX_PARTS) throw new SandboxError(400, "bad_request", `part: 0 to ${MAX_PARTS - 1}`);
      if (!body.length || body.length > MAX_PART_BYTES) throw new SandboxError(413, "too_large", `a part is 1 to ${MAX_PART_BYTES} bytes`);
      const have = await d.sql.all(`SELECT COALESCE(SUM(bytes), 0) AS n FROM sandbox_parts WHERE xfer = ? AND idx <> ?`, [s.pending_xfer, idx]);
      if (Number(have[0]?.n ?? 0) + body.length > capFor(s)) throw new SandboxError(413, "too_large", `/work is over the ${capFor(s)}-byte limit`);
      await d.sql.run(`INSERT OR REPLACE INTO sandbox_parts (xfer, idx, bytes, data, created_at) VALUES (?, ?, ?, ?, ?)`, [s.pending_xfer, idx, body.length, body.toString("base64"), iso()]);
      return { part: idx, bytes: body.length };
    },

    /**
     * A read-only URL for /work (for a process host), or null when /work is
     * empty or there is no key to sign it with. Works for every snapshot,
     * stored or a v1 inline one (a server without encrypted storage too).
     */
    readUrl(s: Sandbox, ttlSecs = 900): string | null {
      if (!d.master || s.snapshot_bytes === 0) return null;
      return transferUrl(s.id, `${RO_PREFIX}${randomBytes(12).toString("base64url")}`, "get", ttlSecs);
    },

    limits: () => ({ stored: !!store, max_bytes: maxBytes, inline_bytes: INLINE_SNAPSHOT_BYTES, files_max_bytes: filesMax }),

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
