import { expect, test } from "bun:test";
import { buildDesk } from "./desk";
import type { GpuRental } from "./store";

const now = Date.parse("2026-12-30T12:00:00Z");
const offer = { gpu: "RTX 3060", gpu_ram_gb: 12, provider: "vast", cost_usd_per_hour: 0.07, price_usd_per_hour: 0.09 };
const rental = (over: Partial<GpuRental>) => ({ id: "gpu_1", user_id: "customer", status: "stopped", provider: "vast", gpu_name: "RTX 3060", cost_usd_per_hour: 0.1, price_usd_per_hour: 0.15, charged_usd: 0.3, created_at: "2026-12-30T09:00:00Z", started_at: "2026-12-30T09:00:00Z", ended_at: "2026-12-30T11:00:00Z", ...over }) as GpuRental;

test("one row per GPU: its cheapest offer, best profit first", () => {
  const d = buildDesk([{ ...offer, price_usd_per_hour: 0.12, cost_usd_per_hour: 0.09 }, offer, { ...offer, gpu: "RTX 4090", cost_usd_per_hour: 0.4, price_usd_per_hour: 0.5 }], [], "me", now);
  expect(d.rows.map((r) => [r.gpu, r.price_usd_per_hour, r.profit_usd_per_hour, r.offers])).toEqual([["RTX 4090", 0.5, 0.1, 1], ["RTX 3060", 0.09, 0.02, 2]]);
});

test("profit is what customers paid minus what the provider billed; our own rentals are not sales", () => {
  const d = buildDesk([], [rental({}), rental({ id: "gpu_2", user_id: "me", charged_usd: 9 }), rental({ id: "gpu_3", started_at: null }), rental({ id: "gpu_4", status: "running", ended_at: null, started_at: "2026-12-30T11:00:00Z", charged_usd: 0.15 })], "me", now);
  expect(d.totals_30d).toEqual({ rentals: 2, sales_usd: 0.45, cost_usd: 0.3, profit_usd: 0.15, own_rentals: 1 });
  expect(d.running.map((r) => r.id)).toEqual(["gpu_4"]);
  expect(d.recent.find((r) => r.id === "gpu_2")!.own).toBe(true);
});
