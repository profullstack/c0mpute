// The process backend over rent hosts (DIP 0055): long-running sandbox
// processes run on our own rent hosts as the `sandbox` rent kind.
//
// A host (a node with the `rent` role, ours: listed in C0MPUTE_RENT_HOSTS or
// linked to one of our accounts) that offers `sandbox` says so in its signed
// rentals poll (POST /api/v1/nodes/rentals): `kinds` has "sandbox" and
// `sandbox_free` is its room. start() picks the host with the most room that
// polled in the last two minutes and records a job for it; the host's next
// poll answer carries the job next to its rentals as
// {id, kind: "sandbox", action, expires: paid_until, sandbox: {image, env,
// network, cmd, port, app_name, snapshot_url}}, and its following polls report
// the process's state, exit code and a bounded tail of stdout and stderr,
// which status() and logs() read back. stop() and extend() change what the
// next answer says.
//
// Previews: the host publishes the port on the apps gateway under its own
// key: app_id = app_id_for(<host ed25519 key hex>, app_name), so the preview
// URL is known as soon as the host is picked. A gateway that has no apps
// record for an app id asks GET /api/v1/sandboxes/previews/<app_id> which
// peer serves it, checks the id against that peer's key, and forwards there.

import type { Sql } from "../chat/store";
import { appIdFor, type BackendStatus, type ProcessBackend, type ProcessStartSpec, type ProcessState } from "./processes";
import { SandboxError } from "./service";

/** A host counts as available while its last poll is this fresh. */
export const HOST_FRESH_MS = 2 * 60_000;
/** A live process whose host has not polled for this long is failed (and no longer billed). */
export const HOST_LOST_MS = 4 * 60_000;
/** Bytes of stdout and of stderr kept from a host's report. */
export const LOG_KEEP_BYTES = 16 * 1024;
/** The most processes one host may say it has room for. */
const MAX_FREE = 64;

export const NO_SANDBOX_HOST =
  "No host on the c0mpute network is taking sandbox processes right now (none has offered the sandbox kind in the last two minutes), so nothing was started or charged. Try again shortly, or run one-off commands with POST /api/v1/sandboxes/<id>/exec meanwhile.";
export const SANDBOX_HOSTS_FULL = "Every host that runs sandbox processes is full right now, so nothing was started or charged. Try again in a few minutes.";

export const HOST_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS sandbox_process_jobs (
     id          TEXT PRIMARY KEY,
     peer        TEXT NOT NULL,
     spec        TEXT NOT NULL,
     app_id      TEXT,
     app_name    TEXT,
     action      TEXT NOT NULL DEFAULT 'run',
     paid_until  TEXT NOT NULL,
     state       TEXT NOT NULL DEFAULT 'starting',
     exit_code   INTEGER,
     error       TEXT,
     stdout      TEXT NOT NULL DEFAULT '',
     stderr      TEXT NOT NULL DEFAULT '',
     created_at  TEXT NOT NULL,
     reported_at TEXT,
     ended_at    TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS idx_sandbox_process_jobs_peer ON sandbox_process_jobs(peer, state)`,
  `CREATE INDEX IF NOT EXISTS idx_sandbox_process_jobs_app ON sandbox_process_jobs(app_id, state)`,
  `CREATE TABLE IF NOT EXISTS sandbox_process_hosts (
     peer     TEXT PRIMARY KEY,
     owner    TEXT,
     free     INTEGER NOT NULL DEFAULT 0,
     seen_at  TEXT NOT NULL
   )`,
];

// ── peer id -> ed25519 key ──────────────────────────────────────────────

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function base58(s: string): Uint8Array | null {
  let n = 0n;
  for (const c of s) {
    const v = B58.indexOf(c);
    if (v < 0) return null;
    n = n * 58n + BigInt(v);
  }
  const out: number[] = [];
  while (n > 0n) {
    out.unshift(Number(n % 256n));
    n /= 256n;
  }
  for (const c of s) {
    if (c !== "1") break;
    out.unshift(0);
  }
  return Uint8Array.from(out);
}

/**
 * The ed25519 public key (hex) inside a libp2p peer id (`12D3KooW...`): an
 * identity multihash (0x00, length 0x24) of the protobuf key (0x08 0x01 =
 * Ed25519, 0x12 0x20 = 32 bytes). The apps owner a host's previews are bound to.
 */
export function peerKeyHex(peer: string): string | null {
  const b = base58(peer);
  if (!b || b.length !== 38) return null;
  const head = [0x00, 0x24, 0x08, 0x01, 0x12, 0x20];
  if (!head.every((x, i) => b[i] === x)) return null;
  return Buffer.from(b.subarray(6)).toString("hex");
}

// ── backend ─────────────────────────────────────────────────────────────

export type HostDesired = {
  id: string;
  kind: "sandbox";
  action: "run" | "stop";
  expires: number;
  sandbox: { image: string; env: Record<string, string>; network: boolean; cmd: string; port: number | null; app_name: string | null; snapshot_url: string | null };
};

type Job = {
  id: string;
  peer: string;
  spec: ProcessStartSpec;
  app_id: string | null;
  app_name: string | null;
  action: "run" | "stop";
  paid_until: string;
  state: ProcessState;
  exit_code: number | null;
  error: string | null;
  stdout: string;
  stderr: string;
  created_at: string;
  reported_at: string | null;
};

const LIVE = ["starting", "running"];

const toJob = (r: Record<string, unknown>): Job => ({
  id: String(r.id),
  peer: String(r.peer),
  spec: JSON.parse(String(r.spec)) as ProcessStartSpec,
  app_id: r.app_id == null ? null : String(r.app_id),
  app_name: r.app_name == null ? null : String(r.app_name),
  action: r.action === "stop" ? "stop" : "run",
  paid_until: String(r.paid_until),
  state: String(r.state) as ProcessState,
  exit_code: r.exit_code == null ? null : Number(r.exit_code),
  error: r.error == null ? null : String(r.error),
  stdout: String(r.stdout ?? ""),
  stderr: String(r.stderr ?? ""),
  created_at: String(r.created_at),
  reported_at: r.reported_at == null ? null : String(r.reported_at),
});

const tail = (s: unknown, max = LOG_KEEP_BYTES) => {
  const t = typeof s === "string" ? s : "";
  const b = Buffer.from(t);
  return b.length <= max ? t : b.subarray(b.length - max).toString("utf8").replace(/^�+/, "");
};

const lastLines = (s: string, n: number) => {
  const lines = s.split("\n");
  const end = lines.length && lines[lines.length - 1] === "" ? lines.length - 1 : lines.length;
  return lines.slice(Math.max(0, end - n), end).join("\n") + (end < lines.length ? "\n" : "");
};

export type HostBackendDeps = {
  sql: Sql;
  /** The apps gateway preview URLs point at. */
  previewGateway: string;
  now?: () => number;
};

export function createHostBackend(d: HostBackendDeps) {
  const now = d.now ?? Date.now;
  const iso = (t = now()) => new Date(t).toISOString();
  let ready: Promise<void> | null = null;
  const ensure = () =>
    (ready ??= (async () => {
      for (const q of HOST_SCHEMA) await d.sql.run(q);
    })().catch((e) => {
      ready = null;
      throw e;
    }));

  async function job(id: string): Promise<Job | null> {
    await ensure();
    const r = await d.sql.all(`SELECT * FROM sandbox_process_jobs WHERE id = ?`, [id]);
    return r[0] ? toJob(r[0]) : null;
  }

  async function endJob(id: string, state: ProcessState, error: string | null, exitCode: number | null = null) {
    await d.sql.run(`UPDATE sandbox_process_jobs SET state = ?, error = COALESCE(?, error), exit_code = COALESCE(?, exit_code), ended_at = ? WHERE id = ? AND state IN ('starting', 'running')`, [state, error, exitCode, iso(), id]);
  }

  async function freshHosts() {
    await ensure();
    return (await d.sql.all(`SELECT * FROM sandbox_process_hosts WHERE seen_at > ?`, [iso(now() - HOST_FRESH_MS)])).map((r) => ({ peer: String(r.peer), owner: r.owner == null ? null : String(r.owner), free: Number(r.free ?? 0) }));
  }

  const backend = {
    name: "rent-hosts",

    /** True when at least one host offered sandbox processes in the last two minutes. */
    async available(): Promise<boolean> {
      return (await freshHosts()).length > 0;
    },

    async start(spec: ProcessStartSpec): Promise<{ handle: string; preview_url?: string | null }> {
      const hosts = await freshHosts();
      if (!hosts.length) throw new SandboxError(501, "not_implemented", NO_SANDBOX_HOST);
      // The host's reported room already counts what it runs; take off what it was handed since.
      let best: { peer: string; owner: string | null; room: number } | null = null;
      for (const h of hosts) {
        const s = await d.sql.all(`SELECT COUNT(*) AS n FROM sandbox_process_jobs WHERE peer = ? AND state = 'starting'`, [h.peer]);
        const room = h.free - Number(s[0]?.n ?? 0);
        if (room > 0 && (!best || room > best.room)) best = { ...h, room };
      }
      if (!best) throw new SandboxError(503, "hosts_full", SANDBOX_HOSTS_FULL);
      const owner = best.owner ?? peerKeyHex(best.peer);
      const appId = spec.app_name && owner ? appIdFor(owner, spec.app_name) : null;
      await d.sql.run(
        `INSERT INTO sandbox_process_jobs (id, peer, spec, app_id, app_name, action, paid_until, state, created_at) VALUES (?, ?, ?, ?, ?, 'run', ?, 'starting', ?)`,
        [spec.process_id, best.peer, JSON.stringify(spec), appId, spec.app_name, spec.paid_until, iso()],
      );
      return { handle: spec.process_id, preview_url: appId ? `${d.previewGateway.replace(/\/$/, "")}/a/${appId}/` : null };
    },

    async status(handle: string): Promise<BackendStatus> {
      const j = await job(handle);
      if (!j) return { state: "failed", error: "the process is unknown to its host backend" };
      if (LIVE.includes(j.state)) {
        const h = await d.sql.all(`SELECT seen_at FROM sandbox_process_hosts WHERE peer = ?`, [j.peer]);
        const seen = h[0] ? Date.parse(String(h[0].seen_at)) : 0;
        if (now() - Math.max(seen, Date.parse(j.created_at)) > HOST_LOST_MS) {
          const error = "its host stopped reporting, so the process was ended (no more minutes are charged)";
          await endJob(j.id, "failed", error);
          return { state: "failed", error };
        }
      }
      return { state: j.state, exit_code: j.exit_code, error: j.error };
    },

    async logs(handle: string, opts: { tail: number }): Promise<{ stdout: string; stderr: string }> {
      const j = await job(handle);
      if (!j) return { stdout: "", stderr: "" };
      return { stdout: lastLines(j.stdout, opts.tail), stderr: lastLines(j.stderr, opts.tail) };
    },

    async stop(handle: string): Promise<void> {
      await ensure();
      await d.sql.run(`UPDATE sandbox_process_jobs SET action = 'stop' WHERE id = ? AND state IN ('starting', 'running')`, [handle]);
    },

    async extend(handle: string, paidUntil: string): Promise<void> {
      await ensure();
      await d.sql.run(`UPDATE sandbox_process_jobs SET paid_until = ? WHERE id = ? AND state IN ('starting', 'running')`, [paidUntil, handle]);
    },

    /** One host poll: apply it, then answer the processes the host should run. */
    async hostPoll(peer: string, raw: unknown, house: boolean): Promise<HostDesired[]> {
      return (await backend.applyPoll(peer, raw, house)) ? backend.desiredFor(peer) : [];
    },

    /**
     * Apply one host poll (after the rentals service accepted it): record
     * whether the host offers sandbox processes and its room, and apply its
     * reports. `house`: one of our own hosts. True when it offers them.
     */
    async applyPoll(peer: string, raw: unknown, house: boolean): Promise<boolean> {
      await ensure();
      const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
      const kinds = Array.isArray(o.kinds) ? o.kinds : [];
      const offers = house && kinds.includes("sandbox");
      const t = iso();
      if (offers) {
        const free = o.ready === true ? Math.max(0, Math.min(MAX_FREE, Math.floor(Number(o.sandbox_free) || 0))) : 0;
        await d.sql.run(
          `INSERT INTO sandbox_process_hosts (peer, owner, free, seen_at) VALUES (?, ?, ?, ?) ON CONFLICT(peer) DO UPDATE SET owner = excluded.owner, free = excluded.free, seen_at = excluded.seen_at`,
          [peer, peerKeyHex(peer), free, t],
        );
      } else {
        await d.sql.run(`DELETE FROM sandbox_process_hosts WHERE peer = ?`, [peer]);
      }
      const reports = new Map<string, Record<string, unknown>>();
      for (const x of Array.isArray(o.rentals) ? o.rentals.slice(0, 300) : []) {
        if (x && typeof x === "object" && typeof (x as Record<string, unknown>).id === "string" && String((x as Record<string, unknown>).id).startsWith("sbp_")) reports.set(String((x as Record<string, unknown>).id), x as Record<string, unknown>);
      }
      const live = (await d.sql.all(`SELECT * FROM sandbox_process_jobs WHERE peer = ? AND state IN ('starting', 'running')`, [peer])).map(toJob);
      for (const j of live) {
        if (!offers) {
          await endJob(j.id, "failed", "its host stopped offering sandbox processes");
          continue;
        }
        const rep = reports.get(j.id);
        if (!rep) {
          // A host reports every process it knows; one it ran and no longer lists is gone.
          if (j.state === "running") await endJob(j.id, "failed", "its host lost the process");
          else if (j.action === "stop") await endJob(j.id, "stopped", null);
          continue;
        }
        const has = !!rep.sandbox && typeof rep.sandbox === "object";
        const sbx = (has ? rep.sandbox : {}) as Record<string, unknown>;
        const code = Number.isInteger(sbx.exit_code) ? Number(sbx.exit_code) : null;
        const error = typeof rep.error === "string" ? rep.error.slice(0, 300) : null;
        if (has) await d.sql.run(`UPDATE sandbox_process_jobs SET stdout = ?, stderr = ?, reported_at = ? WHERE id = ?`, [tail(sbx.stdout), tail(sbx.stderr), t, j.id]);
        else await d.sql.run(`UPDATE sandbox_process_jobs SET reported_at = ? WHERE id = ?`, [t, j.id]);
        const status = String(rep.status ?? "");
        if (status === "running" && j.state === "starting") await d.sql.run(`UPDATE sandbox_process_jobs SET state = 'running' WHERE id = ? AND state = 'starting'`, [j.id]);
        else if (status === "exited") await endJob(j.id, "exited", null, code);
        else if (status === "stopped") await endJob(j.id, "stopped", error, code);
        else if (status === "failed") await endJob(j.id, "failed", error ? `the host could not run it: ${error}` : "the host could not run it");
      }
      return offers;
    },

    /**
     * The processes `peer` should run. Only for a host that offers the sandbox
     * kind (applyPoll said so): an older node cannot parse the kind and would
     * drop every rental in the answer.
     */
    async desiredFor(peer: string): Promise<HostDesired[]> {
      await ensure();
      const out: HostDesired[] = [];
      for (const j of (await d.sql.all(`SELECT * FROM sandbox_process_jobs WHERE peer = ? AND state IN ('starting', 'running')`, [peer])).map(toJob)) {
        const s = j.spec;
        out.push({
          id: j.id,
          kind: "sandbox",
          action: j.action,
          expires: Math.floor(Date.parse(j.paid_until) / 1000),
          sandbox: { image: s.image, env: s.env, network: s.network, cmd: s.cmd, port: s.port, app_name: s.app_name, snapshot_url: s.snapshot_url },
        });
      }
      return out;
    },

    /** The peer serving a running preview, for gateways (GET /api/v1/sandboxes/previews/<app_id>). */
    async resolvePreview(appId: string): Promise<{ peer: string; name: string } | null> {
      if (!/^[0-9a-f]{20}$/.test(appId)) return null;
      await ensure();
      const r = await d.sql.all(`SELECT peer, app_name FROM sandbox_process_jobs WHERE app_id = ? AND state = 'running' AND action = 'run' LIMIT 1`, [appId]);
      return r[0] && r[0].app_name ? { peer: String(r[0].peer), name: String(r[0].app_name) } : null;
    },
  } satisfies ProcessBackend & Record<string, unknown>;
  return backend;
}

export type HostBackend = ReturnType<typeof createHostBackend>;
