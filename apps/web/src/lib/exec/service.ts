// Network exec (DIP 0040): one shell command on a c0mpute node, its output
// back, paid per execution from the caller's compute balance (bound to their
// CoinPay sub, never an email). It is what moshscript's `$(cmd)`,
// `c0mpute exec` and POST /api/v1/exec run on.
//
// c0mpute.com brokers and meters: it queues the job, hands it to one of our
// own nodes with the `exec` role (peer ids in C0MPUTE_EXEC_HOSTS) over the
// signed node long-poll (POST /api/v1/nodes/exec), takes the signed result in
// the host's next poll and charges then. Nothing is charged when nothing ran,
// and the output is released only once the charge went through.

import { randomBytes } from "node:crypto";
import { OPEN, type ExecJob, type ExecStatus, type ExecStore } from "./store";

/** $0.001 per execution plus $0.0001 per started second of wall time. */
export const BASE_USD = 0.001;
export const PER_SECOND_USD = 0.0001;
export const DEFAULT_MAX_USD = 0.01;
export const MAX_MAX_USD = 5;
export const DEFAULT_TIMEOUT_SECS = 60;
export const MAX_TIMEOUT_SECS = 600;
export const MAX_CMD_BYTES = 64 * 1024;
export const MAX_STDIN_BYTES = 1024 * 1024;
export const MAX_ENV = 32;
export const MAX_ENV_VALUE = 4096;
export const MAX_OPEN_PER_USER = 10;
export const CPUS = 1;
export const MEMORY_MB = 512;
/** A job no host took within this fails (nothing charged). */
export const QUEUE_TIMEOUT_MS = 30_000;
/** A taken job with no result by timeout + this fails `host_lost` (nothing charged). */
export const LOST_GRACE_MS = 90_000;
/** A host counts as online this long after its last poll. */
export const HOST_FRESH_MS = 60_000;
/** Finished jobs (and their output) are kept this long. */
export const KEEP_MS = 7 * 86_400_000;

/** Digest-pinned multi-arch images, the same table as c0mpute-core exec.rs. */
export const IMAGES: Record<string, string> = {
  alpine: "alpine:3.20@sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc",
  python: "python:3.12-alpine@sha256:c5ba3deef00c7758561a0f03c26f44f10589263d40e732b8748e0d1f38f6dd89",
  node: "node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a",
  debian: "debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e",
};
export const DEFAULT_IMAGE = "alpine";

export const EXEC_ID = /^exec_[A-Za-z0-9_-]{6,40}$/;

/**
 * House jobs: commands c0mpute.com runs for one of its own products on a
 * person's behalf (rent-a-builder, DIP 0042, runs its test steps this way).
 * They are never charged here: the product meters the container time and
 * bills it in its own charge. Their `coinpay_sub` is `house:<product ref>`,
 * which no CoinPay account can have (create() refuses it).
 */
export const HOUSE_SUB_PREFIX = "house:";
const isHouseSub = (sub: string) => sub.startsWith(HOUSE_SUB_PREFIX);

export class ExecError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

const round6 = (x: number) => Math.round(x * 1e6) / 1e6;

/** What a run of `durationMs` costs, never more than the cap. */
export function costFor(durationMs: number, maxUsd: number): number {
  const secs = Math.max(1, Math.ceil(Math.max(0, durationMs) / 1000));
  return round6(Math.min(maxUsd, BASE_USD + PER_SECOND_USD * secs));
}

/** The timeout the cap allows: no run can cost more than `maxUsd`. */
export function timeoutFor(timeoutSecs: number, maxUsd: number): number {
  return Math.min(timeoutSecs, MAX_TIMEOUT_SECS, Math.floor(round6((maxUsd - BASE_USD) / PER_SECOND_USD)));
}

export const MIN_MAX_USD = round6(BASE_USD + PER_SECOND_USD);

/** Public price card (GET /api/v1/exec/price). */
export function priceCard() {
  return {
    base_usd: BASE_USD,
    per_second_usd: PER_SECOND_USD,
    default_max_usd: DEFAULT_MAX_USD,
    min_max_usd: MIN_MAX_USD,
    max_max_usd: MAX_MAX_USD,
    default_timeout_secs: DEFAULT_TIMEOUT_SECS,
    max_timeout_secs: MAX_TIMEOUT_SECS,
    cpus: CPUS,
    memory_mb: MEMORY_MB,
    network_default: false,
    images: Object.fromEntries(Object.entries(IMAGES)),
    default_image: DEFAULT_IMAGE,
    example: { cmd: "echo hi", cost_usd: costFor(10, DEFAULT_MAX_USD) },
  };
}

export type ExecRequest = {
  cmd: string;
  image: string;
  stdin: string;
  env: Record<string, string>;
  timeout_secs: number;
  max_usd: number;
  network: boolean;
  wait: boolean;
};

const bytes = (s: string) => Buffer.byteLength(s, "utf8");

/** Check a POST /api/v1/exec body. */
export function parseExecRequest(body: unknown): { ok: true; value: ExecRequest } | { ok: false; error: string } {
  const b = (body && typeof body === "object" && !Array.isArray(body) ? body : null) as Record<string, unknown> | null;
  if (!b) return { ok: false, error: "a JSON object is required" };
  if (typeof b.cmd !== "string" || !b.cmd.trim()) return { ok: false, error: "cmd: the shell command to run (a non-empty string)" };
  if (bytes(b.cmd) > MAX_CMD_BYTES || b.cmd.includes("\0")) return { ok: false, error: `cmd: at most ${MAX_CMD_BYTES} bytes, no NUL` };
  let image = b.image === undefined || b.image === null ? DEFAULT_IMAGE : String(b.image);
  // A pinned ref from the table is the same as its name.
  const byRef = Object.entries(IMAGES).find(([, ref]) => ref === image);
  if (byRef) image = byRef[0];
  if (!Object.hasOwn(IMAGES, image)) return { ok: false, error: `image: one of ${Object.keys(IMAGES).join(", ")}` };
  const stdin = b.stdin === undefined || b.stdin === null ? "" : b.stdin;
  if (typeof stdin !== "string" || bytes(stdin) > MAX_STDIN_BYTES) return { ok: false, error: `stdin: a string of at most ${MAX_STDIN_BYTES} bytes` };
  const env: Record<string, string> = {};
  if (b.env !== undefined && b.env !== null) {
    if (typeof b.env !== "object" || Array.isArray(b.env)) return { ok: false, error: "env: an object of string values" };
    const entries = Object.entries(b.env as Record<string, unknown>);
    if (entries.length > MAX_ENV) return { ok: false, error: `env: at most ${MAX_ENV} variables` };
    for (const [k, v] of entries) {
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(k)) return { ok: false, error: `env: bad name ${JSON.stringify(k.slice(0, 40))}` };
      if (typeof v !== "string" || bytes(v) > MAX_ENV_VALUE || v.includes("\0")) return { ok: false, error: `env.${k}: a string of at most ${MAX_ENV_VALUE} bytes` };
      env[k] = v;
    }
  }
  const maxUsd = b.max_usd === undefined || b.max_usd === null ? DEFAULT_MAX_USD : Number(b.max_usd);
  if (!Number.isFinite(maxUsd) || maxUsd < MIN_MAX_USD || maxUsd > MAX_MAX_USD) {
    return { ok: false, error: `max_usd: from ${MIN_MAX_USD} to ${MAX_MAX_USD} (the spend cap for this one command)` };
  }
  const want = b.timeout_secs === undefined || b.timeout_secs === null ? DEFAULT_TIMEOUT_SECS : Number(b.timeout_secs);
  if (!Number.isInteger(want) || want < 1 || want > MAX_TIMEOUT_SECS) return { ok: false, error: `timeout_secs: a whole number from 1 to ${MAX_TIMEOUT_SECS}` };
  return {
    ok: true,
    value: {
      cmd: b.cmd,
      image,
      stdin,
      env,
      timeout_secs: timeoutFor(want, maxUsd),
      max_usd: round6(maxUsd),
      network: b.network === true,
      wait: b.wait !== false,
    },
  };
}

/** What the caller sees. Output only once the job is done (charged). */
export function view(j: ExecJob) {
  const done = j.status === "done";
  return {
    id: j.id,
    status: j.status,
    image: j.image,
    exit_code: done ? j.exit_code : null,
    stdout: done ? (j.stdout ?? "") : null,
    stderr: done ? (j.stderr ?? "") : null,
    stdout_truncated: done && j.stdout_truncated,
    stderr_truncated: done && j.stderr_truncated,
    duration_ms: j.duration_ms,
    timed_out: j.timed_out,
    oom_killed: j.oom_killed,
    cost_usd: j.cost_usd,
    max_usd: j.max_usd,
    timeout_secs: j.timeout_secs,
    network: j.network,
    balance_usd: j.balance_usd,
    host: j.host_peer,
    /** Ran on the account's own node (`/connect shell`), not in a network sandbox. */
    owner: j.owner_node !== null,
    created_at: j.created_at,
    finished_at: j.finished_at,
    error: j.error,
  };
}
export type ExecView = ReturnType<typeof view>;

export type ExecResult = {
  id: string;
  started: boolean;
  exit_code: number | null;
  stdout: string;
  stderr: string;
  stdout_truncated: boolean;
  stderr_truncated: boolean;
  duration_ms: number;
  timed_out: boolean;
  oom_killed: boolean;
  error: string | null;
};

/** Host poll state (what the node signed). */
export type ExecHostState = {
  ready: boolean;
  reason: string | null;
  network: boolean;
  free: number;
  version: string | null;
  images: string[];
  /** The node runs its own account's commands (`[shell] owner_exec = true`). */
  owner_exec: boolean;
  results: ExecResult[];
};

const str = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : "");

export function parseHostState(raw: unknown): ExecHostState | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const results = Array.isArray(o.results) ? o.results : [];
  return {
    ready: o.ready === true,
    reason: typeof o.reason === "string" ? o.reason.slice(0, 300) : null,
    network: o.network === true,
    free: Math.max(0, Math.min(64, Math.floor(Number(o.free) || 0))),
    version: typeof o.version === "string" ? o.version.slice(0, 40) : null,
    images: Array.isArray(o.images) ? o.images.filter((k): k is string => typeof k === "string" && Object.hasOwn(IMAGES, k)) : [],
    owner_exec: o.owner_exec === true,
    results: results
      .slice(0, 64)
      .filter((x): x is Record<string, unknown> => !!x && typeof x === "object" && typeof (x as Record<string, unknown>).id === "string")
      .map((x) => ({
        id: String(x.id).slice(0, 64),
        started: x.started === true,
        exit_code: Number.isInteger(x.exit_code) ? Number(x.exit_code) : null,
        stdout: str(x.stdout, 1024 * 1024 + 1024),
        stderr: str(x.stderr, 256 * 1024 + 1024),
        stdout_truncated: x.stdout_truncated === true,
        stderr_truncated: x.stderr_truncated === true,
        duration_ms: Math.max(0, Math.floor(Number(x.duration_ms) || 0)),
        timed_out: x.timed_out === true,
        oom_killed: x.oom_killed === true,
        error: typeof x.error === "string" ? x.error.slice(0, 500) : null,
      })),
  };
}

/** One job as a host runs it. */
export type HostJob = {
  id: string;
  cmd: string;
  image: string;
  stdin: string;
  env: Record<string, string>;
  timeout_secs: number;
  cpus: number;
  memory_mb: number;
  network: boolean;
  /** Run on this node itself (`sh -c` as the worker), not in a sandbox container. */
  owner?: boolean;
};

export type Buyer = { id: string; coinpay_sub: string | null };
export type ChargeResult = { charged: true; balance_usd: number | null } | { charged: false; reason: string; balance_usd: number | null } | { error: string };
export type Charger = (subject: string, body: { idem_key: string; kind: string; cost_usd: number; meta: Record<string, unknown> }) => Promise<ChargeResult>;

export type ExecDeps = {
  store: ExecStore;
  charge: Charger;
  /** The buyer's balance in USD, or null when unknown. */
  balance: (subject: string) => Promise<number | null>;
  /** Peer ids allowed to host (C0MPUTE_EXEC_HOSTS). */
  hosts: () => string[];
  /** Profullstack's own accounts (by CoinPay sub): never charged. */
  isAdmin?: (subject: string) => Promise<boolean>;
  /** Is `peer` a node linked to account `userId`? Owner commands need it. */
  owns?: (userId: string, peer: string) => Promise<boolean>;
  topUpUrl: string;
  now?: () => Date;
  /** How long a poll or a waiting caller sleeps between store checks when nothing wakes it. */
  tickMs?: number;
};

type Seen = { at: number; ready: boolean; network: boolean; free: number; images: string[]; version: string | null; ownerExec: boolean };

/** Owner commands handed to one node per poll. */
const OWNER_PER_POLL = 4;
/** An owner command runs at most this long on the person's node. */
export const OWNER_MAX_TIMEOUT_SECS = 60;

export function createExecService(d: ExecDeps) {
  const now = () => d.now?.() ?? new Date();
  const iso = (t: Date | number) => new Date(t).toISOString();
  const tick = d.tickMs ?? 1000;
  const seen = new Map<string, Seen>();
  let pruned = 0;

  // In-process wake-ups: a queued job wakes held host polls, a finished job
  // wakes its waiting caller. Every wait also re-reads the store on a timer,
  // so a second process (or a lost wake-up) only costs latency.
  const waiters = new Set<() => void>();
  const wakeAll = () => {
    for (const w of [...waiters]) w();
  };
  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(t);
        waiters.delete(done);
        resolve();
      };
      const t = setTimeout(done, ms);
      waiters.add(done);
    });

  const admin = async (sub: string) => (d.isAdmin ? await d.isAdmin(sub).catch(() => false) : false);

  function onlineHosts(t: number) {
    const allowed = new Set(d.hosts());
    return [...seen.entries()].filter(([peer, s]) => allowed.has(peer) && s.ready && t - s.at < HOST_FRESH_MS).map(([, s]) => s);
  }

  /**
   * An owner command (`/connect shell <node>`): runs with `sh -c` on the
   * person's own node, never charged. Only a node linked to this account and
   * polling with `[shell] owner_exec = true` gets it.
   */
  async function createOwner(user: Buyer, body: unknown, node: string): Promise<ExecJob> {
    const p = parseExecRequest(body);
    if (!p.ok) throw new ExecError(400, "bad_request", p.error);
    const req = p.value;
    if (!d.owns || !(await d.owns(user.id, node).catch(() => false))) {
      throw new ExecError(403, "not_your_node", "that node is not linked to your account; /connect shell lists yours");
    }
    const t = now().getTime();
    const s = seen.get(node);
    if (!s || !s.ownerExec || t - s.at >= HOST_FRESH_MS) {
      throw new ExecError(503, "node_offline", "your node is not taking commands: it is offline, or owner exec is off (set [shell] owner_exec = true in its config.toml and restart its worker)");
    }
    if ((await d.store.openForUser(user.id)) >= MAX_OPEN_PER_USER) throw new ExecError(429, "too_many", `at most ${MAX_OPEN_PER_USER} commands at once`);
    const ts = iso(t);
    const j = await d.store.insert({
      id: `exec_${randomBytes(12).toString("base64url")}`,
      user_id: user.id,
      coinpay_sub: user.coinpay_sub ?? "",
      status: "queued",
      cmd: req.cmd,
      image: req.image,
      stdin: req.stdin,
      env: req.env,
      timeout_secs: Math.min(req.timeout_secs, OWNER_MAX_TIMEOUT_SECS),
      max_usd: 0,
      network: false,
      host_peer: null,
      owner_node: node,
      exit_code: null,
      stdout: null,
      stderr: null,
      stdout_truncated: false,
      stderr_truncated: false,
      duration_ms: null,
      timed_out: false,
      oom_killed: false,
      cost_usd: 0,
      balance_usd: null,
      error: null,
      created_at: ts,
      assigned_at: null,
      finished_at: null,
      updated_at: ts,
    });
    wakeAll();
    return j;
  }

  async function owned(user: Buyer, id: string): Promise<ExecJob> {
    const j = EXEC_ID.test(id) ? await d.store.get(id) : null;
    if (!j || j.user_id !== user.id) throw new ExecError(404, "not_found", `no exec job ${id} on this account`);
    return j;
  }

  /** Time out queued jobs nobody took and taken jobs that never came back. */
  async function expire(t: number) {
    for (const j of await d.store.withStatus(OPEN)) {
      if (j.status === "queued" && t - Date.parse(j.created_at) > QUEUE_TIMEOUT_MS) {
        await d.store.update(j.id, { status: "failed", finished_at: iso(t), error: "no_host: no exec host took it in time (nothing charged); try again" }, ["queued"]);
      } else if (j.status === "running" && t - Date.parse(j.assigned_at ?? j.created_at) > j.timeout_secs * 1000 + LOST_GRACE_MS) {
        await d.store.update(j.id, { status: "failed", finished_at: iso(t), error: "host_lost: the host never reported back (nothing charged)" }, ["running"]);
      }
    }
    if (t - pruned > 600_000) {
      pruned = t;
      await d.store.prune(iso(t - KEEP_MS)).catch(() => {});
    }
  }

  /** Apply one signed result: charge if it ran, then release or drop the output. */
  async function settle(peer: string, r: ExecResult, t: number) {
    const j = await d.store.get(r.id);
    if (!j || j.host_peer !== peer || j.status !== "running") return;
    if (!r.started) {
      await d.store.update(j.id, { status: "failed", finished_at: iso(t), duration_ms: r.duration_ms, error: `nothing ran: ${r.error ?? "the host could not start it"} (nothing charged)` }, ["running"]);
      return;
    }
    const cost = j.owner_node ? 0 : costFor(r.duration_ms, j.max_usd);
    let charged = true;
    let reason: string | null = null;
    let balance: number | null = null;
    const house = isHouseSub(j.coinpay_sub) || j.owner_node !== null;
    if (!house && !(await admin(j.coinpay_sub))) {
      const res = await d.charge(j.coinpay_sub, {
        idem_key: `exec:${j.id}`,
        kind: "exec.run",
        cost_usd: cost,
        meta: { exec: j.id, image: j.image, duration_ms: r.duration_ms, exit_code: r.exit_code, host: peer, c0mpute_user: j.user_id },
      });
      if ("error" in res) {
        // Billing did not answer: leave the job running so the next poll (the
        // host keeps an unacked result) settles it with the same idem key.
        throw new ExecError(503, "billing_unavailable", res.error);
      }
      balance = res.balance_usd;
      if (!res.charged) {
        charged = false;
        reason = res.reason;
      }
    }
    const common = { finished_at: iso(t), duration_ms: r.duration_ms, timed_out: r.timed_out, oom_killed: r.oom_killed, exit_code: r.exit_code, balance_usd: balance };
    if (charged) {
      await d.store.update(
        j.id,
        {
          ...common,
          status: "done",
          stdout: r.stdout,
          stderr: r.stderr,
          stdout_truncated: r.stdout_truncated,
          stderr_truncated: r.stderr_truncated,
          cost_usd: house || (await admin(j.coinpay_sub)) ? 0 : cost,
          error: r.timed_out ? `timed out after ${j.timeout_secs}s` : r.error,
        },
        ["running"],
      );
    } else {
      await d.store.update(j.id, { ...common, status: "unpaid", error: `not charged: ${reason ?? "insufficient_balance"}; the output was dropped. Top up at ${d.topUpUrl}` }, ["running"]);
    }
  }

  async function assign(peer: string, s: Seen, t: number, host: boolean): Promise<HostJob[]> {
    const out: HostJob[] = [];
    let free = host && s.ready ? s.free : 0;
    let ownerFree = s.ownerExec ? OWNER_PER_POLL : 0;
    if (free <= 0 && ownerFree <= 0) return out;
    for (const j of await d.store.withStatus(["queued"], 100)) {
      if (j.owner_node !== null) {
        // Only the one node it was pinned to (linked to the account when it was queued).
        if (j.owner_node !== peer || ownerFree <= 0) continue;
      } else if (free <= 0 || !s.images.includes(j.image) || (j.network && !s.network)) {
        continue;
      }
      const got = await d.store.update(j.id, { status: "running", host_peer: peer, assigned_at: iso(t) }, ["queued"]);
      if (got?.status !== "running" || got.host_peer !== peer) continue;
      if (j.owner_node !== null) {
        ownerFree--;
        out.push({ id: j.id, cmd: j.cmd, image: IMAGES[j.image] ?? IMAGES[DEFAULT_IMAGE]!, stdin: j.stdin, env: j.env, timeout_secs: j.timeout_secs, cpus: CPUS, memory_mb: MEMORY_MB, network: false, owner: true });
      } else {
        free--;
        out.push({ id: j.id, cmd: j.cmd, image: IMAGES[j.image]!, stdin: j.stdin, env: j.env, timeout_secs: j.timeout_secs, cpus: CPUS, memory_mb: MEMORY_MB, network: j.network });
      }
    }
    return out;
  }

  return {
    /**
     * Queue a command. `opts.house` (a product ref like "builder:bld_x") makes
     * it a house job: no balance check and no charge (the product bills it).
     */
    async create(user: Buyer, body: unknown, opts: { house?: string; ownerNode?: string } = {}): Promise<ExecJob> {
      if (opts.ownerNode) return createOwner(user, body, opts.ownerNode);
      const house = typeof opts.house === "string" && /^[a-z]+:[A-Za-z0-9_-]{1,64}$/.test(opts.house) ? `${HOUSE_SUB_PREFIX}${opts.house}` : null;
      if (!house && (!user.coinpay_sub || isHouseSub(user.coinpay_sub))) throw new ExecError(402, "no_account", "exec is paid from your c0mpute balance: sign in with CoinPay first", { top_up_url: d.topUpUrl });
      const sub = house ?? user.coinpay_sub!;
      const p = parseExecRequest(body);
      if (!p.ok) throw new ExecError(400, "bad_request", p.error);
      const req = p.value;
      const t = now().getTime();
      const online = onlineHosts(t).filter((s) => s.images.includes(req.image) && (!req.network || s.network));
      if (!online.length) {
        throw new ExecError(503, "no_host", req.network ? "no exec host with network access is online; try without network" : "no exec host is online right now; try again in a minute");
      }
      if ((await d.store.openForUser(user.id)) >= MAX_OPEN_PER_USER) throw new ExecError(429, "too_many", `at most ${MAX_OPEN_PER_USER} commands at once`);
      const isAdmin = house ? true : await admin(sub);
      const bal = isAdmin ? null : await d.balance(sub);
      if (bal !== null && bal < req.max_usd) {
        throw new ExecError(402, "insufficient_balance", `this command's cap is $${req.max_usd} and your balance is $${bal.toFixed(4)}`, { balance_usd: bal, top_up_url: d.topUpUrl });
      }
      const ts = iso(t);
      const j = await d.store.insert({
        id: `exec_${randomBytes(12).toString("base64url")}`,
        user_id: user.id,
        coinpay_sub: sub,
        status: "queued",
        cmd: req.cmd,
        image: req.image,
        stdin: req.stdin,
        env: req.env,
        timeout_secs: req.timeout_secs,
        max_usd: req.max_usd,
        network: req.network,
        host_peer: null,
        owner_node: null,
        exit_code: null,
        stdout: null,
        stderr: null,
        stdout_truncated: false,
        stderr_truncated: false,
        duration_ms: null,
        timed_out: false,
        oom_killed: false,
        cost_usd: 0,
        balance_usd: null,
        error: null,
        created_at: ts,
        assigned_at: null,
        finished_at: null,
        updated_at: ts,
      });
      wakeAll();
      return j;
    },

    async get(user: Buyer, id: string): Promise<ExecView> {
      return view(await owned(user, id));
    },

    async list(user: Buyer): Promise<ExecView[]> {
      return (await d.store.forUser(user.id)).map(view);
    },

    /** The job's view once it leaves queued/running, or as it is after `ms`. */
    async wait(user: Buyer, id: string, ms: number): Promise<ExecView> {
      const until = Date.now() + ms;
      for (;;) {
        const j = await owned(user, id);
        if (!OPEN.includes(j.status)) return view(j);
        await expire(now().getTime());
        const left = until - Date.now();
        if (left <= 0) return view((await d.store.get(id)) ?? j);
        await sleep(Math.min(tick, left));
      }
    },

    /**
     * One host poll: take its results (charging what ran), hand it queued
     * jobs it has room for, and when there is nothing to say hold the poll up
     * to `holdMs` for new work.
     */
    async hostPoll(peer: string, state: ExecHostState, opts: { holdMs?: number } = {}): Promise<{ jobs: HostJob[]; ack: string[] }> {
      const host = d.hosts().includes(peer);
      if (!host && !state.owner_exec) throw new ExecError(403, "not_a_host", "this node is not an exec host (C0MPUTE_EXEC_HOSTS)");
      let t = now().getTime();
      const s: Seen = { at: t, ready: state.ready, network: state.network, free: state.free, images: state.images, version: state.version, ownerExec: state.owner_exec };
      seen.set(peer, s);
      const ack: string[] = [];
      for (const r of state.results) {
        try {
          await settle(peer, r, t);
          ack.push(r.id);
        } catch (e) {
          // Billing did not answer: not acked, so the host sends it again.
          if (!(e instanceof ExecError)) throw e;
        }
      }
      if (ack.length) wakeAll();
      await expire(t);
      let jobs = await assign(peer, s, t, host);
      const until = Date.now() + (opts.holdMs ?? 0);
      while (!jobs.length && !ack.length && ((host && s.ready && s.free > 0) || s.ownerExec) && Date.now() < until) {
        await sleep(Math.min(tick, until - Date.now()));
        t = now().getTime();
        seen.set(peer, { ...s, at: t });
        jobs = await assign(peer, s, t, host);
      }
      return { jobs, ack };
    },

    /** Is `peer` polling now with `[shell] owner_exec = true` (ready for owner commands)? */
    ownerReady(peer: string): boolean {
      const s = seen.get(peer);
      return !!s && s.ownerExec && now().getTime() - s.at < HOST_FRESH_MS;
    },

    /** For status pages and tests. */
    hostsOnline(): number {
      return onlineHosts(now().getTime()).length;
    },
  };
}

export type ExecService = ReturnType<typeof createExecService>;
export type { ExecStatus };

/** C0MPUTE_EXEC_HOSTS: comma-separated peer ids. */
export function parseHosts(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter((x) => /^[1-9A-HJ-NP-Za-km-z]{40,60}$/.test(x));
}
