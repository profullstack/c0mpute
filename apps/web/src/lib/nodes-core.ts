// The node board, read from the status aggregators. No "server-only" import,
// so background jobs started from instrumentation.ts can read it too; pages and
// routes import ./nodes.
import { aggregatorUrls } from "./aggregators";

export type LiveCapacity = {
  /** Load average over CPUs: 1 means every core has work. */
  load: number;
  ram_free_bytes?: number;
  disk_free_bytes?: number;
  jobs?: number;
  /** Measured on the node's own recent downloads; absent until it made one. */
  down_bytes_per_s?: number;
  gpu?: { vram_total_bytes: number; vram_free_bytes: number; busy_pct: number };
};

const gib = (b: number) => (b >= 1024 ** 4 ? `${(b / 1024 ** 4).toFixed(1)} TB` : `${Math.round(b / 1024 ** 3)} GB`);

/** The free-now lines of one node, in plain words. */
export function liveLines(l: LiveCapacity | undefined): string[] {
  if (!l) return [];
  const out = [`CPU ${Math.min(999, Math.round(l.load * 100))}% busy`];
  if (l.gpu) out.push(`GPU ${l.gpu.busy_pct}% busy, ${gib(l.gpu.vram_free_bytes)} of ${gib(l.gpu.vram_total_bytes)} free`);
  if (l.ram_free_bytes != null) out.push(`${gib(l.ram_free_bytes)} RAM free`);
  if (l.disk_free_bytes != null) out.push(`${gib(l.disk_free_bytes)} disk free`);
  if (l.down_bytes_per_s != null) out.push(`${((l.down_bytes_per_s * 8) / 1e6).toFixed(l.down_bytes_per_s < 1.25e6 ? 1 : 0)} Mbit/s down`);
  return out;
}

/** One node's record from real jobs, as the jobs bridge measured it. */
export type Verified = {
  jobs: number;
  failed: number;
  /** Actual time over promised time, averaged: 1 keeps its word, 2 takes twice as long. */
  vs_promise?: number;
  /** Upload speed seen on its results: at least this. */
  up_bytes_per_s?: number;
};

/** Attach the bridge's records (by full peer id) to the board's rows (its last 8 characters). */
export function withVerified(p: NodesPayload, observed: Record<string, unknown> | null): NodesPayload {
  if (!observed) return p;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);
  const by = new Map<string, Verified>();
  for (const [peer, raw] of Object.entries(observed)) {
    const r = (raw ?? {}) as Record<string, unknown>;
    const v: Verified = { jobs: n(r.jobs) ?? 0, failed: n(r.failed) ?? 0, vs_promise: n(r.vs_promise), up_bytes_per_s: n(r.up_bytes_per_s) };
    if (v.jobs || v.failed || v.up_bytes_per_s) by.set(peer.slice(-8), v);
  }
  return { ...p, nodes: p.nodes.map((x) => (by.has(x.id) ? { ...x, verified: by.get(x.id) } : x)) };
}

/** The record in plain words. */
export function verifiedLines(v: Verified | undefined): string[] {
  if (!v) return [];
  const out: string[] = [];
  const all = v.jobs + v.failed;
  if (all) out.push(`${v.jobs.toLocaleString("en-US")} of ${all.toLocaleString("en-US")} jobs done`);
  const r = v.vs_promise;
  if (r !== undefined) out.push(r > 1.25 ? `${r.toFixed(1)}x slower than it said` : r < 0.8 ? "faster than it said" : "as fast as it said");
  if (v.up_bytes_per_s) out.push(`${Math.max(0.1, (v.up_bytes_per_s * 8) / 1e6).toFixed(v.up_bytes_per_s < 1.25e6 ? 1 : 0)}+ Mbit/s up`);
  return out;
}

type HostRow = Pick<NodeRow, "id" | "cores" | "ram_bytes" | "live" | "storage">;

/**
 * Nodes grouped by the computer they run on, by node id. Several nodes on one
 * box each report the whole box, so a total must count it once. Nodes of one
 * box see the same exact memory size; one that does not say its size joins the
 * box whose free memory and disk match its own.
 */
export function hostsOf<T extends HostRow>(nodes: T[]): Map<string, T[]> {
  const hosts = new Map<string, T[]>();
  const add = (k: string, n: T) => hosts.set(k, [...(hosts.get(k) ?? []), n]);
  for (const n of nodes) if (n.ram_bytes) add(`ram:${n.ram_bytes}`, n);
  const near = (a: number | undefined, b: number | undefined, by: number) => !!a && !!b && Math.abs(a - b) <= Math.max(a, b) * by;
  for (const n of nodes) {
    if (n.ram_bytes) continue;
    const same = [...hosts].find(([, on]) => on.some((o) => near(o.live?.disk_free_bytes, n.live?.disk_free_bytes, 0.01) && near(o.live?.ram_free_bytes, n.live?.ram_free_bytes, 0.1)));
    add(same?.[0] ?? `node:${n.id}`, n);
  }
  return new Map([...hosts.values()].map((on) => [on.map((n) => n.id).sort()[0], on]));
}

/** What the reporting nodes have free, each computer counted once. Self-reported. */
export function liveTotals(nodes: HostRow[]) {
  const hosts = [...hostsOf(nodes).values()];
  // Of one computer's nodes, the one that sees the most of it speaks for it.
  const sum = (f: (n: HostRow) => number | undefined) => hosts.reduce((a, on) => a + Math.max(0, ...on.map((n) => f(n) ?? 0)), 0);
  const prices = nodes.flatMap((n) => (n.storage && n.storage.free_bytes > 0 ? [n.storage.per_gib_month] : []));
  return {
    nodes: nodes.filter((n) => n.live).length,
    computers: hosts.length,
    cores_free: Math.round(sum((n) => (n.live ? (n.cores ?? 0) * Math.max(0, 1 - n.live.load) : 0))),
    ram_free: gib(sum((n) => n.live?.ram_free_bytes)),
    vram_free: gib(sum((n) => n.live?.gpu?.vram_free_bytes)),
    disk_free: gib(sum((n) => n.live?.disk_free_bytes)),
    storage_offered: gib(sum((n) => n.storage?.free_bytes)),
    /** The cheapest offer, dollars per TB (1,024 GB) a month; null when nobody offers any. */
    storage_from_usd_tb_month: prices.length ? Math.round(Math.min(...prices) * 1024 * 100) / 100 : null,
    // Jobs are each node's own, not the computer's.
    jobs: nodes.reduce((a, n) => a + (n.live?.jobs ?? 0), 0),
  };
}

/** A node's storage offer in plain words. */
export function storageLines(s: NodeRow["storage"]): string[] {
  if (!s) return [];
  return [`${gib(s.free_bytes)} of ${gib(s.total_bytes)} for rent`, `$${(s.per_gib_month * 1024).toFixed(2)}/TB a month`];
}

/**
 * One row of the public node board, as served by the aggregator's `GET /nodes`.
 *
 * Public fields only: short peer id, class, cores, bench, version, ref. Never
 * the CPU model string (it fingerprints an operator's machine); older
 * aggregators still send `cpu`, so `publicRow` strips it.
 */
export interface NodeRow {
  id: string;
  class: string;
  cores: number | null;
  ram_bytes: number | null;
  /** What the node has free right now, measured by the node twice a minute (0.3.232+). */
  live?: LiveCapacity;
  /** What it did with real jobs c0mpute.com gave it, against what it promised. */
  verified?: Verified;
  bench_score: number | null;
  bench_at: string | null;
  benchmarks: Record<string, WorkloadBenchmark> | null;
  version: string | null;
  ref: string | null;
  /** The operator's nickname (`c0mpute name`); absent on nodes older than 0.2.64. */
  name?: string | null;
  /**
   * The email the operator offers for questions about this node (`c0mpute
   * contact`), public by their choice; the aggregator passes only plain
   * addresses. Absent when unset and on nodes older than 0.3.74.
   */
  contact?: string | null;
  /** The node's secure-chat address: message whoever runs it with `c0mpute dm send <id>` (0.3.74+). */
  dm?: string | null;
  /** The operator's listing; absent on nodes older than 0.2.35. */
  pricing?: Pricing | null;
  /**
   * The node's gateway origin (`http://host:7777`), only when its operator set
   * `gateway.announce`. Clients that are not libp2p peers find gateways that
   * serve hosted sites (`/s/<site_id>/`) here. Absent on older aggregators.
   */
  gateway?: string | null;
  /** Projects the node donates idle compute to (e.g. `crowdgpt`); absent when none. */
  donates?: string[];
  last_seen_s: number;
  /**
   * One identity running as more than one process (a copied identity dir, or
   * two services on one box). `instances`: processes the aggregator heard;
   * `reported`: the node detected it itself; `yielding`: this is the older
   * process and it stopped bidding. Absent when there is no duplicate.
   */
  duplicate?: { instances: number; reported: boolean; yielding: boolean } | null;
  /**
   * Jobs this node completed in the last 24h as the aggregator heard them on
   * the job topics: run time (accept to receipt) and what buyers agreed to pay,
   * before the fee, by workload type. Absent when it completed none, and from
   * aggregators older than this field.
   */
  jobs_24h?: NodeJobs | null;
  /** The node's disk offer (OpenDisk): free and total bytes, $/GiB-month. Absent when it offers none. */
  storage?: { free_bytes: number; total_bytes: number; per_gib_month: number } | null;
  /** A network operator banned this node (`c0mpute op ban`): every node refuses it and it wins no jobs. */
  banned?: boolean;
  /**
   * The TURN/STUN relay the node runs (DIP 0053), while healthy: host, ports,
   * relay public key, generation, allocations and bandwidth. Read by
   * /api/v1/rtc/credentials through lib/rtc/turn.ts parseRelayOffer.
   */
  rtc_relay?: unknown;
}

export interface WorkloadJobs {
  jobs: number;
  busy_s: number;
  paid_usd: number;
}

export interface NodeJobs extends WorkloadJobs {
  by_type: Record<string, WorkloadJobs>;
}

export interface BenchSample {
  threads: number;
  duration_us: number;
  speedup: number;
  throughput: number;
}

export interface WorkloadBenchmark {
  params: string;
  samples: BenchSample[];
}

/** How a node prices its bids, set by its operator with `c0mpute pricing set`. */
export interface Pricing {
  mode: "dynamic" | "fixed";
  min_usd: number;
  fixed_usd?: number;
}

/** "dynamic · min $0.02" / "fixed $0.30" / "-" for the market table. */
export function priceLabel(p: Pricing | null | undefined): string {
  if (!p) return "-";
  const usd = (n: number) => `$${n < 0.01 && n > 0 ? n : n.toFixed(2)}`;
  if (p.mode === "fixed" && p.fixed_usd != null) {
    return `fixed ${usd(Math.max(p.fixed_usd, p.min_usd))}`;
  }
  return p.min_usd > 0 ? `dynamic · min ${usd(p.min_usd)}` : "dynamic";
}

export { operatorEarnings } from "./node-costs";

/** One row of the network-wide "by job type" table. */
export interface WorkloadSummary extends WorkloadJobs {
  type: string;
  nodes: number;
}

/** Sum every node's 24h jobs by workload type, busiest type first. */
export function summarizeByType(nodes: NodeRow[]): WorkloadSummary[] {
  const by = new Map<string, WorkloadSummary>();
  for (const n of nodes) {
    for (const [type, w] of Object.entries(n.jobs_24h?.by_type ?? {})) {
      const row = by.get(type) ?? { type, jobs: 0, busy_s: 0, paid_usd: 0, nodes: 0 };
      row.jobs += w.jobs;
      row.busy_s += w.busy_s;
      row.paid_usd += w.paid_usd;
      row.nodes += 1;
      by.set(type, row);
    }
  }
  return [...by.values()].sort((a, b) => b.jobs - a.jobs || a.type.localeCompare(b.type));
}

/** "$0.0042" for sub-cent amounts, "$1.23" otherwise, "$0" for nothing. */
export function usd(n: number): string {
  if (n === 0) return "$0";
  const sign = n < 0 ? "-" : "";
  const a = Math.abs(n);
  return a < 0.01 ? `${sign}$${a.toPrecision(2)}` : `${sign}$${a.toFixed(2)}`;
}

/** "42s" / "3.5m" / "2.1h". */
export function duration(seconds: number): string {
  if (seconds < 90) return `${Math.round(seconds)}s`;
  if (seconds < 5400) return `${(seconds / 60).toFixed(1)}m`;
  return `${(seconds / 3600).toFixed(1)}h`;
}

export interface NodesPayload {
  generated_at: string;
  workers_online: number;
  nodes: NodeRow[];
  /** Nodes online per nickname; absent from aggregators older than 0.2.64. */
  operators: { name: string; nodes: number }[];
  referrers: { ref: string; nodes: number }[];
  source: "aggregator" | "unavailable";
}

/** Mark the rows a network operator banned (board ids). */
export function withBans(p: NodesPayload, banned: Set<string>): NodesPayload {
  if (!banned.size) return p;
  return { ...p, nodes: p.nodes.map((n) => (banned.has(n.id) ? { ...n, banned: true } : n)) };
}

/** The mission number. A goal, not a count. */
export const NODE_GOAL = 100_000;

/** Keep only the public fields of a row; drops `cpu` from older aggregators. */
export function publicRow(row: NodeRow & { cpu?: unknown }): NodeRow {
  const { cpu, ...rest } = row;
  void cpu;
  return rest;
}

type RawNodes = Omit<NodesPayload, "source">;

/**
 * Overlay each node's 24h job stats from every aggregator onto `base`, taking
 * for each node the answer that counted the most jobs. Each aggregator keeps
 * its 24h window in memory, so one restarted by a deploy starts at zero while
 * another still holds the whole day; the board should show the fuller one.
 */
export function mergeJobStats(base: NodeRow[], answers: RawNodes[]): NodeRow[] {
  const best = new Map<string, NodeJobs>();
  for (const a of answers) {
    for (const n of Array.isArray(a.nodes) ? a.nodes : []) {
      const j = n.jobs_24h;
      if (!j || !(j.jobs > 0)) continue;
      const cur = best.get(n.id);
      if (!cur || j.jobs > cur.jobs) best.set(n.id, j);
    }
  }
  return base.map((n) => {
    const j = best.get(n.id);
    return j ? { ...n, jobs_24h: j } : n;
  });
}

async function fetchNodesFrom(base: string): Promise<RawNodes | null> {
  try {
    const r = await fetch(`${base}/nodes`, { signal: AbortSignal.timeout(2_000), cache: "no-store" });
    return r.ok ? ((await r.json()) as RawNodes) : null;
  } catch {
    return null;
  }
}

export async function getNodesPayload(): Promise<NodesPayload> {
  const answers = (await Promise.all(aggregatorUrls().map(fetchNodesFrom))).filter(
    (a): a is RawNodes => a !== null && typeof a === "object",
  );
  // The board itself comes from the aggregator that sees the most workers.
  const data = answers.reduce<RawNodes | null>(
    (b, a) => (b === null || (a.workers_online ?? 0) > (b.workers_online ?? 0) ? a : b),
    null,
  );
  if (data) {
    return {
      ...data,
      nodes: mergeJobStats(Array.isArray(data.nodes) ? data.nodes.map(publicRow) : [], answers),
      operators: Array.isArray(data.operators) ? data.operators : [],
      referrers: Array.isArray(data.referrers) ? data.referrers : [],
      source: "aggregator",
    };
  }
  return {
    generated_at: new Date().toISOString(),
    workers_online: 0,
    nodes: [],
    operators: [],
    referrers: [],
    source: "unavailable",
  };
}

/** A referral code as the worker accepts it: lowercase [a-z0-9_-], 1 to 32 chars. */
export function sanitizeRef(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const code = raw.trim().toLowerCase();
  return /^[a-z0-9_-]{1,32}$/.test(code) ? code : null;
}

export function installLine(ref?: string | null): string {
  const code = sanitizeRef(ref);
  return code
    ? `curl -fsSL https://c0mpute.com/install.sh | C0MPUTE_REF=${code} sh`
    : "curl -fsSL https://c0mpute.com/install.sh | sh";
}
