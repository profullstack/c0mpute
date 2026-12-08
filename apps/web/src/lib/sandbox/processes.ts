// Long-running sandbox processes (DIP 0055): a command started in a sandbox
// that keeps running past one exec (a dev server, a worker), with list, logs,
// stop, and an HTTPS preview URL through the apps gateway when it listens on
// a port.
//
// A process needs a container that stays up, which network exec (one job, one
// container) is not. The container lives on a ProcessBackend: the host side
// that starts the sandbox's image with its /work, runs the command, keeps it
// up until it is stopped or its paid time runs out, and publishes the port as
// an app on the apps gateway. The server's backend is our rent hosts (the
// `sandbox` rent kind, host.ts); with no backend configured every start is a
// clear 501.
//
// Billing is the browser-session model (DIP 0041): per minute, charged in
// 5-minute blocks as the process runs, each block one idempotent charge
// (sbxproc:<id>:b<n>), nothing charged before the backend reports it running,
// and `paid_until` handed to the backend so an unpaid process stops on the
// host even if nobody polls. $0.002 a minute ($0.12 an hour) for the
// 1 vCPU / 1 GiB container.

import { createHash, randomBytes } from "node:crypto";
import { blake3 } from "@noble/hashes/blake3";
import type { Sql } from "../chat/store";
import type { Buyer } from "../exec/service";
import type { Charger } from "../rentals/service";
import { SandboxError, type Sandbox } from "./service";

/** Default price per running minute (env C0MPUTE_SANDBOX_PROCESS_USD_PER_MINUTE): $0.12 an hour for 1 vCPU / 1 GiB. */
export const PROCESS_USD_PER_MINUTE_DEFAULT = 0.002;
/** What one process gets on its host (the node's rent_sandbox MEMORY_MB / CPUS). */
export const PROCESS_VCPUS = 1;
export const PROCESS_MEMORY_MB = 1024;
export const PROCESS_BLOCK_MINUTES = 5;
export const PROCESS_DEFAULT_MINUTES = 60;
export const PROCESS_MAX_MINUTES = 24 * 60;
export const MAX_RUNNING_PER_SANDBOX = 5;
export const MAX_PROCESS_CMD = 8 * 1024;
const MINUTE_MS = 60_000;
/** The next block is charged when less than this is left of the paid time. */
const LEAD_MS = 2 * MINUTE_MS;
/** A process the backend never reported running within this is failed (nothing charged). */
const START_TIMEOUT_MS = 10 * MINUTE_MS;
/** Ports a preview may expose. */
export const MIN_PORT = 1024;
export const MAX_PORT = 65535;

export const PROCESS_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS sandbox_processes (
     id           TEXT PRIMARY KEY,
     sandbox_id   TEXT NOT NULL,
     user_id      TEXT NOT NULL,
     coinpay_sub  TEXT,
     cmd          TEXT NOT NULL,
     port         INTEGER,
     state        TEXT NOT NULL,
     handle       TEXT,
     preview_url  TEXT,
     max_minutes  INTEGER NOT NULL,
     blocks_paid  INTEGER NOT NULL DEFAULT 0,
     cost_usd     REAL NOT NULL DEFAULT 0,
     paid_until   TEXT,
     exit_code    INTEGER,
     error        TEXT,
     created_at   TEXT NOT NULL,
     started_at   TEXT,
     ended_at     TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS idx_sandbox_processes_sbx ON sandbox_processes(sandbox_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_sandbox_processes_state ON sandbox_processes(state)`,
];

export type ProcessState = "starting" | "running" | "exited" | "stopped" | "failed";
const LIVE: ProcessState[] = ["starting", "running"];

export type ProcessStartSpec = {
  process_id: string;
  sandbox_id: string;
  image: string;
  env: Record<string, string>;
  network: boolean;
  cmd: string;
  port: number | null;
  /** The app name the backend publishes the port under (the preview URL is derived from it). */
  app_name: string | null;
  /** A short-lived URL the host fetches /work from (gzipped tar), when the sandbox has files. */
  snapshot_url: string | null;
  /** The host stops the process at this time unless extend() moves it. */
  paid_until: string;
};

export type BackendStatus = { state: ProcessState; exit_code?: number | null; error?: string | null; preview_url?: string | null };

/** The host side of long-running processes. */
export interface ProcessBackend {
  readonly name: string;
  start(spec: ProcessStartSpec): Promise<{ handle: string; preview_url?: string | null }>;
  status(handle: string): Promise<BackendStatus>;
  logs(handle: string, opts: { tail: number }): Promise<{ stdout: string; stderr: string }>;
  stop(handle: string): Promise<void>;
  extend(handle: string, paidUntil: string): Promise<void>;
}

export const PROCESSES_UNAVAILABLE =
  "Long-running sandbox processes need a host that keeps the sandbox's container up between commands and publishes its port on the apps gateway. This server has no process backend configured, so nothing was started or charged. Run one-off commands with POST /api/v1/sandboxes/<id>/exec meanwhile.";

/** The backend when none is configured: every start is a clear 501. */
export const unavailableBackend: ProcessBackend = {
  name: "none",
  async start() {
    throw new SandboxError(501, "not_implemented", PROCESSES_UNAVAILABLE);
  },
  async status() {
    return { state: "failed", error: "no process backend" };
  },
  async logs() {
    return { stdout: "", stderr: "" };
  },
  async stop() {},
  async extend() {},
};

// ── preview URLs ────────────────────────────────────────────────────────────
//
// The apps gateway routes `/a/<app_id>/` on every gateway (DIP 0031), where
// app_id = first 20 hex of blake3("c0mpute-app\n<owner hex>\n<name>"), the
// Rust `app_id_for`. A preview is served by the process host under its own
// ed25519 key with a name derived from the sandbox and port, so its URL is
// known once the host is picked (the backend returns it from start()). The
// configured owner (previewOwner) is the fallback for a backend that names
// no URL.

/** The apps-record name for a sandbox port: lowercase, digits, '-' (app names allow nothing else). */
export function previewAppName(sandboxId: string, port: number): string {
  return `sbx-${createHash("sha256").update(sandboxId).digest("hex").slice(0, 16)}-${port}`;
}

/** The Rust apps `app_id_for`. */
export function appIdFor(ownerHex: string, name: string): string {
  return Buffer.from(blake3(new TextEncoder().encode(`c0mpute-app\n${ownerHex}\n${name}`))).toString("hex").slice(0, 20);
}

export function previewUrl(gateway: string, ownerHex: string, sandboxId: string, port: number): string {
  return `${gateway.replace(/\/$/, "")}/a/${appIdFor(ownerHex, previewAppName(sandboxId, port))}/`;
}

// ── service ─────────────────────────────────────────────────────────────────

export type ProcessRow = {
  id: string;
  sandbox_id: string;
  user_id: string;
  coinpay_sub: string | null;
  cmd: string;
  port: number | null;
  state: ProcessState;
  handle: string | null;
  preview_url: string | null;
  max_minutes: number;
  blocks_paid: number;
  cost_usd: number;
  paid_until: string | null;
  exit_code: number | null;
  error: string | null;
  created_at: string;
  started_at: string | null;
  ended_at: string | null;
};

const toRow = (r: Record<string, unknown>): ProcessRow => ({
  id: String(r.id),
  sandbox_id: String(r.sandbox_id),
  user_id: String(r.user_id),
  coinpay_sub: r.coinpay_sub == null ? null : String(r.coinpay_sub),
  cmd: String(r.cmd),
  port: r.port == null ? null : Number(r.port),
  state: String(r.state) as ProcessState,
  handle: r.handle == null ? null : String(r.handle),
  preview_url: r.preview_url == null ? null : String(r.preview_url),
  max_minutes: Number(r.max_minutes),
  blocks_paid: Number(r.blocks_paid ?? 0),
  cost_usd: Number(r.cost_usd ?? 0),
  paid_until: r.paid_until == null ? null : String(r.paid_until),
  exit_code: r.exit_code == null ? null : Number(r.exit_code),
  error: r.error == null ? null : String(r.error),
  created_at: String(r.created_at),
  started_at: r.started_at == null ? null : String(r.started_at),
  ended_at: r.ended_at == null ? null : String(r.ended_at),
});

export type ProcessDeps = {
  sql: Sql;
  backend: ProcessBackend;
  charge: Charger;
  /** Price per running minute in USD. */
  usdPerMinute: number;
  /** The apps gateway preview URLs point at, and the owner key preview apps are published under. */
  previewGateway: string;
  previewOwner: string;
  /** A short-lived URL for the sandbox's current /work (stored or v1 inline), or null when it is empty or cannot be signed. */
  snapshotUrl: (sbx: Sandbox) => Promise<string | null>;
  now?: () => number;
};

const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

export function createProcessService(d: ProcessDeps) {
  const now = d.now ?? Date.now;
  const iso = (t = now()) => new Date(t).toISOString();
  const blockUsd = () => round6(d.usdPerMinute * PROCESS_BLOCK_MINUTES);
  let ready: Promise<void> | null = null;
  const ensure = () =>
    (ready ??= (async () => {
      for (const q of PROCESS_SCHEMA) await d.sql.run(q);
    })().catch((e) => {
      ready = null;
      throw e;
    }));

  async function get(id: string): Promise<ProcessRow | null> {
    const r = await d.sql.all(`SELECT * FROM sandbox_processes WHERE id = ?`, [id]);
    return r[0] ? toRow(r[0]) : null;
  }

  async function end(p: ProcessRow, state: ProcessState, error: string | null, exitCode: number | null = null, stopHost = true): Promise<ProcessRow> {
    if (stopHost && p.handle) await d.backend.stop(p.handle).catch(() => {});
    await d.sql.run(`UPDATE sandbox_processes SET state = ?, error = COALESCE(?, error), exit_code = COALESCE(?, exit_code), ended_at = ? WHERE id = ? AND state IN ('starting', 'running')`, [state, error, exitCode, iso(), p.id]);
    return (await get(p.id))!;
  }

  /** Charge the next block; false when it could not be paid (the process is stopped). */
  async function chargeBlock(p: ProcessRow): Promise<ProcessRow> {
    if (!p.coinpay_sub) return end(p, "stopped", "no CoinPay account to charge");
    const n = p.blocks_paid + 1;
    const usd = blockUsd();
    const res = await d.charge(p.coinpay_sub, { idem_key: `sbxproc:${p.id}:b${n}`, kind: "sandbox.process", cost_usd: usd, meta: { c0mpute_user: p.user_id, sandbox: p.sandbox_id, process: p.id, block: n, minutes: PROCESS_BLOCK_MINUTES } });
    if (!("charged" in res) || !res.charged) {
      const why = "error" in res ? `billing failed: ${res.error}` : "your c0mpute balance ran out";
      return end(p, "stopped", `${why}; the process was stopped after ${p.blocks_paid * PROCESS_BLOCK_MINUTES} paid minutes`);
    }
    const base = p.paid_until && Date.parse(p.paid_until) > now() ? Date.parse(p.paid_until) : now();
    const paidUntil = iso(base + PROCESS_BLOCK_MINUTES * MINUTE_MS);
    await d.sql.run(`UPDATE sandbox_processes SET blocks_paid = ?, cost_usd = cost_usd + ?, paid_until = ? WHERE id = ? AND blocks_paid = ?`, [n, usd, paidUntil, p.id, p.blocks_paid]);
    if (p.handle) await d.backend.extend(p.handle, paidUntil).catch(() => {});
    return (await get(p.id))!;
  }

  /**
   * Bring one live process up to date: read the host's state, charge the
   * next block when the paid time is nearly used, stop it at its cap or when
   * it cannot be paid. Idempotent; run on every read and by tick().
   */
  async function refresh(p: ProcessRow): Promise<ProcessRow> {
    if (!LIVE.includes(p.state) || !p.handle) return p;
    let s: BackendStatus;
    try {
      s = await d.backend.status(p.handle);
    } catch {
      return p; // the host is unreachable right now: try again next time
    }
    if (s.state === "exited" || s.state === "stopped" || s.state === "failed") return end(p, s.state, s.error ?? null, s.exit_code ?? null, false);
    if (s.state === "starting") {
      if (now() - Date.parse(p.created_at) > START_TIMEOUT_MS) return end(p, "failed", "the process never started on its host (nothing was charged)");
      return p;
    }
    // Running.
    if (p.state === "starting") {
      await d.sql.run(`UPDATE sandbox_processes SET state = 'running', started_at = ?, preview_url = COALESCE(?, preview_url) WHERE id = ? AND state = 'starting'`, [iso(), s.preview_url ?? null, p.id]);
      p = (await get(p.id))!;
    }
    const cap = Math.ceil(p.max_minutes / PROCESS_BLOCK_MINUTES);
    const left = p.paid_until ? Date.parse(p.paid_until) - now() : -1;
    if (p.blocks_paid >= cap) {
      if (left <= 0) return end(p, "stopped", `reached its ${p.max_minutes}-minute cap`);
      return p;
    }
    if (p.blocks_paid === 0 || left < LEAD_MS) return chargeBlock(p);
    return p;
  }

  function view(p: ProcessRow) {
    return {
      id: p.id,
      object: "sandbox.process",
      sandbox: p.sandbox_id,
      cmd: p.cmd,
      port: p.port,
      state: p.state,
      preview_url: p.preview_url,
      max_minutes: p.max_minutes,
      paid_minutes: p.blocks_paid * PROCESS_BLOCK_MINUTES,
      paid_until: p.paid_until,
      cost_usd: round6(p.cost_usd),
      usd_per_minute: d.usdPerMinute,
      vcpus: PROCESS_VCPUS,
      memory_mb: PROCESS_MEMORY_MB,
      exit_code: p.exit_code,
      error: p.error,
      created_at: p.created_at,
      started_at: p.started_at,
      ended_at: p.ended_at,
    };
  }

  async function owned(sbx: Sandbox, pid: string): Promise<ProcessRow> {
    await ensure();
    const p = /^sbp_[A-Za-z0-9_-]{6,40}$/.test(pid) ? await get(pid) : null;
    if (!p || p.sandbox_id !== sbx.id) throw new SandboxError(404, "not_found", "no such process in this sandbox");
    return refresh(p);
  }

  const service = {
    blockUsd,
    backendName: () => d.backend.name,

    /** POST /processes {cmd, port?, max_minutes?} */
    async start(user: Buyer, sbx: Sandbox, body: unknown) {
      await ensure();
      if (!user.coinpay_sub) throw new SandboxError(402, "no_account", "processes run on your c0mpute balance: sign in with CoinPay first");
      const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
      const cmd = b.cmd ?? b.command;
      if (typeof cmd !== "string" || !cmd.trim()) throw new SandboxError(400, "bad_request", "cmd: the shell command to keep running");
      if (Buffer.byteLength(cmd) > MAX_PROCESS_CMD) throw new SandboxError(400, "bad_request", `cmd: at most ${MAX_PROCESS_CMD} bytes`);
      let port: number | null = null;
      if (b.port != null) {
        port = Number(b.port);
        if (!Number.isInteger(port) || port < MIN_PORT || port > MAX_PORT) throw new SandboxError(400, "bad_request", `port: ${MIN_PORT} to ${MAX_PORT} (the port the process listens on, for its preview URL)`);
        if (!sbx.network) throw new SandboxError(400, "bad_request", "port: a preview needs a sandbox created with network: true (a sandbox without network has no way in)");
      }
      const maxMinutes = b.max_minutes == null ? PROCESS_DEFAULT_MINUTES : Math.floor(Number(b.max_minutes));
      if (!Number.isFinite(maxMinutes) || maxMinutes < PROCESS_BLOCK_MINUTES || maxMinutes > PROCESS_MAX_MINUTES) throw new SandboxError(400, "bad_request", `max_minutes: ${PROCESS_BLOCK_MINUTES} to ${PROCESS_MAX_MINUTES} (the most this process may run and cost)`);
      if (sbx.pending_exec) throw new SandboxError(409, "busy", "a command is running in this sandbox; start the process when it has finished");
      const running = await d.sql.all(`SELECT * FROM sandbox_processes WHERE sandbox_id = ? AND state IN ('starting', 'running')`, [sbx.id]);
      let live = 0;
      for (const r of running) if (LIVE.includes((await refresh(toRow(r))).state)) live++;
      if (live >= MAX_RUNNING_PER_SANDBOX) throw new SandboxError(429, "too_many", `at most ${MAX_RUNNING_PER_SANDBOX} running processes per sandbox; stop one first`);
      if (port !== null) {
        const clash = await d.sql.all(`SELECT id FROM sandbox_processes WHERE sandbox_id = ? AND port = ? AND state IN ('starting', 'running')`, [sbx.id, port]);
        if (clash[0]) throw new SandboxError(409, "port_in_use", `process ${clash[0].id} already has port ${port}`);
      }
      // /work goes to the host as a URL; a sandbox with files and no way to
      // hand them over must not start with an empty /work.
      const snapshotUrl = await d.snapshotUrl(sbx);
      if (!snapshotUrl && sbx.snapshot_bytes > 0) throw new SandboxError(503, "storage_unavailable", "this server cannot hand the sandbox's files to a process host right now (no snapshot signing key is configured), so nothing was started or charged");
      const id = `sbp_${randomBytes(12).toString("base64url")}`;
      const appName = port === null ? null : previewAppName(sbx.id, port);
      const preview = port === null ? null : previewUrl(d.previewGateway, d.previewOwner, sbx.id, port);
      const spec: ProcessStartSpec = {
        process_id: id,
        sandbox_id: sbx.id,
        image: sbx.image,
        env: sbx.env,
        network: sbx.network,
        cmd,
        port,
        app_name: appName,
        snapshot_url: snapshotUrl,
        // Until the first block is paid the host may only run it to the start timeout.
        paid_until: iso(now() + START_TIMEOUT_MS),
      };
      const started = await d.backend.start(spec); // the default backend throws 501 here, before any row exists
      const ts = iso();
      await d.sql.run(
        `INSERT INTO sandbox_processes (id, sandbox_id, user_id, coinpay_sub, cmd, port, state, handle, preview_url, max_minutes, created_at) VALUES (?, ?, ?, ?, ?, ?, 'starting', ?, ?, ?, ?)`,
        [id, sbx.id, user.id, user.coinpay_sub, cmd.slice(0, MAX_PROCESS_CMD), port, started.handle, started.preview_url !== undefined ? started.preview_url : preview, maxMinutes, ts],
      );
      return view(await refresh((await get(id))!));
    },

    async list(sbx: Sandbox) {
      await ensure();
      const rows = await d.sql.all(`SELECT * FROM sandbox_processes WHERE sandbox_id = ? ORDER BY created_at DESC LIMIT 50`, [sbx.id]);
      const out = [];
      for (const r of rows) out.push(view(await refresh(toRow(r))));
      return out;
    },

    async get(sbx: Sandbox, pid: string) {
      return view(await owned(sbx, pid));
    },

    async logs(sbx: Sandbox, pid: string, tail: number) {
      const p = await owned(sbx, pid);
      const n = Number.isFinite(tail) ? Math.min(Math.max(1, Math.floor(tail)), 10_000) : 200;
      const l = p.handle ? await d.backend.logs(p.handle, { tail: n }).catch((e) => ({ stdout: "", stderr: `logs unavailable: ${(e as Error).message}` })) : { stdout: "", stderr: "" };
      return { object: "sandbox.process.logs", process: p.id, state: p.state, tail: n, stdout: l.stdout, stderr: l.stderr };
    },

    async stop(sbx: Sandbox, pid: string) {
      const p = await owned(sbx, pid);
      if (!LIVE.includes(p.state)) return view(p);
      return view(await end(p, "stopped", null));
    },

    /** Stop every live process of a sandbox (it is being deleted). */
    async stopAll(sandboxId: string) {
      await ensure();
      const rows = await d.sql.all(`SELECT * FROM sandbox_processes WHERE sandbox_id = ? AND state IN ('starting', 'running')`, [sandboxId]);
      for (const r of rows) await end(toRow(r), "stopped", "the sandbox was deleted");
    },

    /** Refresh and bill every live process (run from a timer and from the host's status reports). */
    async tick() {
      await ensure();
      const rows = await d.sql.all(`SELECT * FROM sandbox_processes WHERE state IN ('starting', 'running')`);
      for (const r of rows) await refresh(toRow(r));
      return rows.length;
    },
  };
  return service;
}

export type ProcessService = ReturnType<typeof createProcessService>;
