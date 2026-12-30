// The house's GPU resale desk, for the operator's live board: what each GPU
// costs us right now, what we sell it for, and what has really been rented.
// Provider costs are the house's own business, so only admins are sent this.

import type { GpuRental } from "./store";

export type DeskOffer = { gpu: string; gpu_ram_gb: number | null; provider: string; cost_usd_per_hour: number; price_usd_per_hour: number };
export type DeskRow = DeskOffer & { profit_usd_per_hour: number; offers: number };
export type DeskRental = { id: string; gpu: string; provider: string; status: string; own: boolean; price_usd_per_hour: number; profit_usd_per_hour: number; started_at: string | null; ended_at: string | null };
export type Desk = {
  at: number;
  /** GPUs we can rent and resell now: the cheapest offer of each model, best profit first. */
  rows: DeskRow[];
  offers: number;
  running: DeskRental[];
  recent: DeskRental[];
  /** Customers only: a rental by the viewer's own account is our money moving, not a sale. */
  totals_30d: { rentals: number; sales_usd: number; cost_usd: number; profit_usd: number; own_rentals: number };
};

const r2 = (n: number) => Math.round(n * 1e4) / 1e4;
const HOUR = 3_600_000;

/** What the provider billed: from start to end (or now), at the hourly cost. */
function providerCost(r: GpuRental, now: number): number {
  if (!r.started_at) return 0;
  const end = r.ended_at ? Date.parse(r.ended_at) : now;
  return Math.max(0, (end - Date.parse(r.started_at)) / HOUR) * r.cost_usd_per_hour;
}

export function buildDesk(offers: DeskOffer[], rentals: GpuRental[], viewer: string, now: number): Desk {
  const best = new Map<string, DeskRow>();
  for (const o of offers) {
    const have = best.get(o.gpu);
    const count = (have?.offers ?? 0) + 1;
    if (!have || o.price_usd_per_hour < have.price_usd_per_hour) best.set(o.gpu, { ...o, profit_usd_per_hour: r2(o.price_usd_per_hour - o.cost_usd_per_hour), offers: count });
    else have.offers = count;
  }
  const one = (r: GpuRental): DeskRental => ({
    id: r.id,
    gpu: r.gpu_name,
    provider: r.provider,
    status: r.status,
    own: r.user_id === viewer,
    price_usd_per_hour: r.price_usd_per_hour,
    profit_usd_per_hour: r2(r.price_usd_per_hour - r.cost_usd_per_hour),
    started_at: r.started_at,
    ended_at: r.ended_at,
  });
  const live = (r: GpuRental) => r.status === "creating" || r.status === "running" || r.status === "stopping";
  const month = rentals.filter((r) => r.started_at && Date.parse(r.created_at) >= now - 30 * 24 * HOUR);
  const sold = month.filter((r) => r.user_id !== viewer);
  const sales = sold.reduce((a, r) => a + (Number(r.charged_usd) || 0), 0);
  const cost = sold.reduce((a, r) => a + providerCost(r, now), 0);
  return {
    at: now,
    rows: [...best.values()].sort((a, b) => b.profit_usd_per_hour - a.profit_usd_per_hour || a.gpu.localeCompare(b.gpu)),
    offers: offers.length,
    running: rentals.filter(live).map(one),
    recent: rentals.filter((r) => !live(r)).slice(0, 10).map(one),
    totals_30d: { rentals: sold.length, sales_usd: r2(sales), cost_usd: r2(cost), profit_usd: r2(sales - cost), own_rentals: month.length - sold.length },
  };
}
