// Live inputs for the model catalog: the ids GET /v1/models returns,
// Infernet's per-1M-token prices and the hosted models' status on the
// network (the jobs bridge's model board), cached briefly. A failed upstream
// leaves the router, the Experts and the hosted models on the page.
import { listModels } from "@/lib/chat/completions";
import { env, infernet } from "@/lib/chat/server";
import { experts } from "@/lib/experts/catalog";
import type { PriceTable } from "@/lib/router/registry";
import { CATALOG, ratesFrom } from "./api";
import { buildCatalog, HOSTING_LIVE, type Catalog, type StatusMap } from "./catalog";
import { modelSummary } from "./hosting";

/** The router ids /v1/models lists first (app/api/v1/models/route.ts). */
export const ROUTER_IDS = ["auto", "auto:fast", "auto:standard", "auto:high", "auto:max"];

let cached: { at: number; catalog: Catalog; liveOk: boolean } | null = null;

export async function loadCatalog(ttlMs = 15_000): Promise<{ catalog: Catalog; liveOk: boolean }> {
  if (cached && Date.now() - cached.at < ttlMs) return cached;
  const ex = experts();
  const [network, prices, board] = await Promise.all([
    listModels(infernet).catch(() => null),
    infernet("/api/v1/pricing", { signal: AbortSignal.timeout(10_000) })
      .then((r) => (r.ok ? (r.json() as Promise<PriceTable>) : undefined))
      .catch(() => undefined),
    modelSummary(),
  ]);
  const status: StatusMap | null = board && board.nodes > 0 ? Object.fromEntries(Object.entries(board.models).map(([id, v]) => [id, { status: v.status, warm_nodes: v.warm_nodes ?? 0 }])) : null;
  const ids = [...ROUTER_IDS, ...ex.map((m) => `expert:${m.slug}`), ...(network ?? [])];
  const catalog = buildCatalog({ ids, prices, experts: Object.fromEntries(ex.map((m) => [m.slug, m.name])) }, new Date(), CATALOG, HOSTING_LIVE, ratesFrom(env), status);
  const out = { at: Date.now(), catalog, liveOk: network !== null };
  // Keep a good answer; retry a failed one on the next request.
  if (network !== null) cached = out;
  return out;
}
