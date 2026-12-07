// Which chat models the network is serving right now, and on what.
//
// A hardcoded model list goes stale: the marketer's default named models that
// only loaded CPU nodes held, so calls sat "waiting for a free inference slot"
// while two GPU nodes were serving the house 9B (2026-12-04, issue #719). The
// status aggregators know better: every node's capability ad lists the models
// it serves, and the node board says which nodes are GPU nodes. This module
// reads both (the same public facts /nodes and /api/v1/autoscale/signal show)
// and orders a caller's model list by them:
//
//   1. the caller's models a GPU node serves right now,
//   2. when none of them is, the chat models GPU nodes do serve (the live
//      list wins over the hardcoded one),
//   3. the caller's small models that only CPU nodes serve,
//   4. the caller's big models that only CPU nodes serve (they answer in
//      minutes, when at all), last.
//
// A model no online node advertises is dropped. When no aggregator answers,
// or none of the caller's models is served anywhere, the list is returned as
// it was: a stale list beats no list.
//
// No "server-only" import, so background jobs started from instrumentation.ts
// can use it.

import { aggregatorUrls } from "../aggregators";
import { fetchSignal, type Signal } from "../autoscale";
import { getNodesPayload } from "../nodes-core";
import { parseModel } from "../router/registry";

/** Online nodes that advertise each model: GPU-class nodes, and nodes of any class. */
export type Served = { gpu: Record<string, number>; any: Record<string, number> };

/** A CPU node writes a model this size or smaller fast enough to be worth a try. */
export const CPU_MAX_PARAMS_B = 8;
/** Live GPU models added when none of the caller's own is on a GPU. */
export const MAX_LIVE_EXTRA = 2;
const MAX_NODES = 40;
const TTL_MS = 60_000;
/** A list this old is no longer "right now": callers fall back to their own order. */
const STALE_MS = 10 * 60_000;
/** A model call never waits longer than this for the list. */
const WAIT_MS = 4_000;

const isGpuClass = (c: unknown) => typeof c === "string" && c.startsWith("gpu");

/**
 * A chat model, by its id. Capability ads also carry the node's music, image,
 * video and embedding models ("ace-step-1.5", "wan2.1-t2v-1.3b",
 * "bge-small-en-v1.5"); chat models are runtime tags with a ":" in them.
 */
export function isChatModel(id: string): boolean {
  if (!id.includes(":")) return false;
  const p = parseModel(id);
  return !p.tags.includes("embedding");
}

/** Count, per model, the online nodes that advertise it. `serves` is keyed by node id. */
export function servedFrom(nodes: { id: string; class: string }[], serves: Record<string, string[] | undefined>): Served {
  const out: Served = { gpu: {}, any: {} };
  for (const n of nodes) {
    for (const m of new Set(serves[n.id] ?? [])) {
      if (typeof m !== "string" || !m) continue;
      out.any[m] = (out.any[m] ?? 0) + 1;
      if (isGpuClass(n.class)) out.gpu[m] = (out.gpu[m] ?? 0) + 1;
    }
  }
  return out;
}

/** Chat models GPU nodes serve right now that are fit for general work: most nodes first, then the bigger model. */
export function liveGpuModels(served: Served): string[] {
  return Object.keys(served.gpu)
    .filter(isChatModel)
    .map((id) => ({ id, p: parseModel(id), n: served.gpu[id]! }))
    .filter((x) => !x.p.tags.includes("tiny") && !x.p.specialty)
    .sort((a, b) => b.n - a.n || (b.p.paramsB ?? 7) - (a.p.paramsB ?? 7) || a.id.localeCompare(b.id))
    .map((x) => x.id);
}

/**
 * `configured` in the order worth trying right now (see the top of the file).
 * `extra: 0` never adds a model the caller did not list (signed expert
 * manifests name their own models).
 */
export function orderByServed(configured: string[], served: Served | null | undefined, o: { extra?: number } = {}): string[] {
  if (!served || !Object.keys(served.any).length) return configured;
  const list = [...new Set(configured)];
  const onGpu = list.filter((m) => (served.gpu[m] ?? 0) > 0);
  const onCpu = list.filter((m) => !(served.gpu[m] ?? 0) && (served.any[m] ?? 0) > 0);
  const extra = o.extra ?? MAX_LIVE_EXTRA;
  const live = onGpu.length || extra <= 0 ? [] : liveGpuModels(served).slice(0, extra);
  const small = (m: string) => (parseModel(m).paramsB ?? 7) <= CPU_MAX_PARAMS_B;
  const out = [...onGpu, ...live, ...onCpu.filter(small), ...onCpu.filter((m) => !small(m))];
  return out.length ? out : configured;
}

export type ServedDeps = {
  /** The node board: every node online now, with its class. */
  nodes: () => Promise<{ id: string; class: string }[]>;
  /** One node's capability ad as the aggregators heard it. */
  signal: (node: string) => Promise<Pick<Signal, "node"> | null>;
  now?: () => number;
  ttlMs?: number;
  waitMs?: number;
};

/**
 * The served list, refreshed at most once a minute and shared by every caller.
 * Never throws and never holds a caller longer than `waitMs` (and only when
 * it has no list from the last ten minutes): it answers with the last list it
 * has, or null when that is too old or there is none.
 */
export function createServed(d: ServedDeps) {
  const now = d.now ?? Date.now;
  const ttl = d.ttlMs ?? TTL_MS;
  let cached: { at: number; served: Served } | null = null;
  let inflight: Promise<void> | null = null;

  async function refresh() {
    const nodes = (await d.nodes()).filter((n) => n && typeof n.id === "string");
    if (!nodes.length) return;
    // GPU nodes first, so a long board never crowds them out of the cap.
    const pick = [...nodes.filter((n) => isGpuClass(n.class)), ...nodes.filter((n) => !isGpuClass(n.class))].slice(0, MAX_NODES);
    const serves: Record<string, string[]> = {};
    await Promise.all(
      pick.map(async (n) => {
        const s = await d.signal(n.id).catch(() => null);
        if (s?.node?.online && Array.isArray(s.node.serves)) serves[n.id] = s.node.serves;
      }),
    );
    const served = servedFrom(pick, serves);
    if (Object.keys(served.any).length) cached = { at: now(), served };
  }

  const fresh = () => (cached && now() - cached.at < STALE_MS ? cached.served : null);

  return async (): Promise<Served | null> => {
    if (cached && now() - cached.at < ttl) return cached.served;
    inflight ??= refresh()
      .catch(() => {})
      .finally(() => {
        inflight = null;
      });
    // A list from the last ten minutes answers at once while the new one loads.
    const last = fresh();
    if (last) return last;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      inflight,
      new Promise<void>((r) => {
        timer = setTimeout(r, d.waitMs ?? WAIT_MS);
        (timer as { unref?: () => void }).unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
    return fresh();
  };
}

let shared: (() => Promise<Served | null>) | null = null;
/** The live list from this site's status aggregators (null when none is configured or none answers). */
export const servedModels = (): Promise<Served | null> =>
  (shared ??= createServed({
    nodes: async () => (aggregatorUrls().length ? (await getNodesPayload()).nodes : []),
    signal: (node) => fetchSignal({ node, peer_id: null, models: [], window_s: 1200 }, aggregatorUrls()),
  }))();

/**
 * A caller's model list for "auto": an operator's own list (set in the
 * environment) is used as written; the default list is ordered by what the
 * network serves right now.
 */
export async function autoModels(fromEnv: string, defaults: string[], served: () => Promise<Served | null> = servedModels, o: { extra?: number } = {}): Promise<string[]> {
  const own = fromEnv
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (own.length) return own;
  return orderByServed(defaults, await served().catch(() => null), o);
}
