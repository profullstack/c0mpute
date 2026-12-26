// Thunder Compute on the house account (api.thundercompute.com:8443).
//
// The rate card and live availability need no key (GET /v2/pricing,
// /v2/status), so offers list before an account exists. Renting needs
// THUNDER_API_TOKEN. Create: POST /v1/instances/create {template, gpu_type,
// num_gpus, cpu_cores, disk_size_gb, public_key} -> {identifier, uuid, key};
// public_key seeds authorized_keys, so the buyer's key is the only way in.
// List: GET /v1/instances/list, a map id -> {status, ip, port, ...}. Delete:
// POST /v1/instances/{id}/delete. There is no balance API (Thunder bills a
// card), so funds() is null and the house daily cap is the ceiling.
// Checked against the live OpenAPI and /v2 feeds 2026-12-02.

import { callJson, ProviderError, type BoxState, type GpuImage, type GpuOffer, type GpuProvider, type OfferQuery } from "./providers";

const BASE = "https://api.thundercompute.com:8443";

/** Thunder templates for our images (GET /v1/thunder-templates). */
export const THUNDER_TEMPLATES: Record<GpuImage, string> = {
  pytorch: "base",
  cuda: "cuda12-8",
  "cuda-devel": "cuda12-8",
  ollama: "ollama",
};

/** [gpu_type, card, VRAM GB per GPU, vCPUs per GPU (the included amount)]. Reviewed 2026-12-02. */
export const THUNDER_GPUS: [string, string, number, number][] = [
  ["a6000", "RTX A6000", 48, 6],
  ["l40", "NVIDIA L40", 48, 6],
  ["a100xl", "NVIDIA A100", 80, 8],
  ["h100", "NVIDIA H100", 80, 4],
];
export const THUNDER_MIN_DISK_GB = 100;

/** Offers from the public rate card and availability: one per GPU type and count that is available. */
export function thunderOfferRows(pricing: unknown, status: unknown, q: OfferQuery): GpuOffer[] {
  const table = ((pricing as { pricing?: unknown })?.pricing ?? pricing) as Record<string, unknown> | null;
  const specs = ((status as { specs?: unknown })?.specs ?? {}) as Record<string, unknown>;
  if (!table || typeof table !== "object") return [];
  const disk = Math.max(THUNDER_MIN_DISK_GB, q.disk_gb);
  const perGb = Number(table.disk_gb);
  const diskHour = disk * (Number.isFinite(perGb) && perGb > 0 ? perGb : 0.0003);
  const out: GpuOffer[] = [];
  for (const [type, card, vram, vcpus] of THUNDER_GPUS) {
    const key = `${type}_x${q.num_gpus}`;
    if (String(specs[key] ?? "").toLowerCase() !== "available") continue;
    const gpu = Number(table[key]);
    if (!Number.isFinite(gpu) || gpu <= 0) continue;
    if (q.gpu && !`${card} ${type}`.toLowerCase().includes(q.gpu.toLowerCase().replace(/^(nvidia|rtx)\s+/, ""))) continue;
    if (vram < q.min_gpu_ram_gb) continue;
    const cost = Math.round((gpu + diskHour) * 1e6) / 1e6;
    if (cost > q.max_cost_usd_per_hour) continue;
    out.push({
      id: `thunder:${key}`,
      provider: "thunder",
      provider_offer_id: key,
      gpu_name: card,
      num_gpus: q.num_gpus,
      gpu_ram_gb: vram,
      cpu_cores: vcpus * q.num_gpus,
      cpu_ram_gb: null,
      disk_gb: disk,
      location: "US",
      reliability: null,
      cost_usd_per_hour: cost,
    });
  }
  return out.sort((a, b) => a.cost_usd_per_hour - b.cost_usd_per_hour);
}

/** Thunder's free-text status -> our state. */
export function thunderState(i: Record<string, unknown> | null | undefined): BoxState {
  if (!i) return { state: "gone" };
  const status = String(i.status ?? "").toLowerCase();
  if (status === "running" && i.ip) {
    return { state: "running", detail: status, ssh_host: String(i.ip), ssh_port: Number(i.port) || 22, ssh_user: "ubuntu" };
  }
  if (["stopped", "terminated", "deleted", "failed", "error"].includes(status)) return { state: "dead", detail: status };
  return { state: "starting", detail: status || "starting" };
}

/** `resaleOk`: Thunder's terms need its written permission to resell; without it the rate card lists but nothing can be rented. */
export function createThunder(opts: { token: () => string; resaleOk: () => boolean; fetch?: typeof fetch }): GpuProvider {
  const f = opts.fetch ?? globalThis.fetch;
  const authed = (method: string, path: string, body?: unknown, notFoundNull = false) => {
    const token = opts.token();
    if (!token) throw new ProviderError("Thunder Compute is not configured (THUNDER_API_TOKEN)", 503);
    return callJson(f, "thunder", method, `${BASE}${path}`, { token, body, notFoundNull });
  };
  let cache: { at: number; pricing: unknown; status: unknown } | null = null;
  const catalog = async () => {
    if (cache && Date.now() - cache.at < 60_000) return cache;
    const [pricing, status] = await Promise.all([callJson(f, "thunder", "GET", `${BASE}/v2/pricing`), callJson(f, "thunder", "GET", `${BASE}/v2/status`)]);
    return (cache = { at: Date.now(), pricing, status });
  };
  const list = async () => {
    const data = (await authed("GET", "/v1/instances/list")) as Record<string, Record<string, unknown>> | null;
    return data && typeof data === "object" ? data : {};
  };
  return {
    id: "thunder",
    label: "Thunder Compute",
    configured: () => opts.resaleOk() && !!opts.token(),
    funds: async () => null,
    async offers(q) {
      const c = await catalog();
      return thunderOfferRows(c.pricing, c.status, q).slice(0, q.limit);
    },
    async create(c) {
      const m = /^([a-z0-9]+)_x(\d+)$/.exec(c.offer.provider_offer_id);
      const row = m ? THUNDER_GPUS.find((g) => g[0] === m[1]) : null;
      if (!m || !row) throw new ProviderError(`not a Thunder offer: ${c.offer.provider_offer_id}`, 400);
      // Re-read the rate card: never rent above the price the buyer was quoted from.
      cache = null;
      const now = thunderOfferRows((await catalog()).pricing, (await catalog()).status, {
        num_gpus: Number(m[2]),
        min_gpu_ram_gb: 0,
        disk_gb: c.offer.disk_gb,
        max_cost_usd_per_hour: c.offer.cost_usd_per_hour + 1e-9,
        limit: 10,
      }).find((o) => o.provider_offer_id === c.offer.provider_offer_id);
      if (!now) throw new ProviderError("that Thunder GPU is no longer available at that price", 409);
      const v = (await authed("POST", "/v1/instances/create", {
        template: THUNDER_TEMPLATES[c.image],
        gpu_type: m[1],
        num_gpus: Number(m[2]),
        cpu_cores: row[3] * Number(m[2]),
        disk_size_gb: c.offer.disk_gb,
        public_key: c.ssh_key.trim(),
      })) as Record<string, unknown> | null;
      const ref = v?.identifier ?? v?.uuid;
      if (ref === undefined || ref === null) throw new ProviderError("Thunder created an instance without an identifier");
      return String(ref);
    },
    async status(ref) {
      const all = await list();
      const hit = all[ref] ?? Object.values(all).find((i) => String(i?.uuid ?? "") === ref || String(i?.id ?? "") === ref);
      return thunderState(hit ?? null);
    },
    async destroy(ref) {
      await authed("POST", `/v1/instances/${encodeURIComponent(ref)}/delete`, {}, true);
    },
  };
}
