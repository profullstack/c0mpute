// Vast.ai on the house account (moved here from r4ck.dev, 2026-12-02).
//
// API facts (checked 2026-11): offers = POST /api/v0/bundles/, create =
// PUT /api/v0/asks/{offer}/ answering `new_contract` (not `id`), one instance =
// GET /api/v0/instances/{id}/ -> { instances: {...} }, destroy =
// DELETE /api/v0/instances/{id}/, account = GET /api/v0/users/current/.
// gpu_ram and cpu_ram are MB in REST (GB in the CLI). Once actual_status is
// exited|unknown|offline an instance never reaches running: destroy it. The
// same account runs our own autoscaled node, so only ever touch instance ids
// this service created.

import { validSshKey } from "../rentals/service";
import { callJson, ProviderError, type BoxState, type GpuImage, type GpuOffer, type GpuProvider, type OfferQuery } from "./providers";

const BASE = "https://console.vast.ai";

export const VAST_IMAGES: Record<GpuImage, string> = {
  pytorch: "pytorch/pytorch:2.5.1-cuda12.4-cudnn9-runtime",
  cuda: "nvidia/cuda:12.4.1-runtime-ubuntu22.04",
  "cuda-devel": "nvidia/cuda:12.4.1-cudnn-devel-ubuntu22.04",
  ollama: "ollama/ollama:0.5.4",
};

/** The boot script: only the buyer's validated key is added. */
export function onstartFor(sshKey: string): string {
  if (!validSshKey(sshKey)) throw new ProviderError("ssh_key must be one OpenSSH public key line", 400);
  return `#!/bin/sh\nmkdir -p /root/.ssh && chmod 700 /root/.ssh\nprintf '%s\\n' '${sshKey.trim()}' >> /root/.ssh/authorized_keys\nchmod 600 /root/.ssh/authorized_keys\n`;
}

const num = (v: unknown): number | null => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));

/** Vast bundles -> our offers, within the cap, cheapest first. */
export function vastOfferRows(v: unknown, cap: number, diskGb: number): GpuOffer[] {
  const offers = ((v as { offers?: unknown[] } | null)?.offers ?? []) as Record<string, unknown>[];
  return offers
    .map((o) => {
      const id = String(o.id ?? "");
      const mb = num(o.gpu_ram);
      const cmb = num(o.cpu_ram);
      return {
        id: `vast:${id}`,
        provider: "vast",
        provider_offer_id: id,
        gpu_name: String(o.gpu_name ?? "?"),
        num_gpus: num(o.num_gpus) ?? 1,
        gpu_ram_gb: mb === null ? null : Math.round(mb / 100) / 10,
        cpu_cores: num(o.cpu_cores_effective ?? o.cpu_cores),
        cpu_ram_gb: cmb === null ? null : Math.round(cmb / 100) / 10,
        disk_gb: diskGb,
        location: o.geolocation ? String(o.geolocation) : null,
        reliability: num(o.reliability2),
        cost_usd_per_hour: Number(o.dph_total),
      };
    })
    .filter((o) => o.provider_offer_id && Number.isFinite(o.cost_usd_per_hour) && o.cost_usd_per_hour > 0 && o.cost_usd_per_hour <= cap)
    .sort((a, b) => a.cost_usd_per_hour - b.cost_usd_per_hour);
}

/** One instance -> our state. */
export function vastState(v: unknown): BoxState {
  const o = v && typeof v === "object" ? (v as Record<string, unknown>) : null;
  const i = (o && o.instances && typeof o.instances === "object" ? o.instances : o) as Record<string, unknown> | null;
  if (!i || !Object.keys(i).length) return { state: "gone" };
  const actual = String(i.actual_status ?? "").toLowerCase();
  const intended = String(i.intended_status ?? "").toLowerCase();
  const detail = `${actual || "?"}/${intended || "?"} ${String(i.status_msg ?? "").slice(0, 120)}`.trim();
  const port = num(i.ssh_port);
  if (actual === "running" && intended !== "stopped") {
    return { state: "running", detail, ssh_host: i.ssh_host ? String(i.ssh_host) : null, ssh_port: port, ssh_user: "root" };
  }
  if (["exited", "unknown", "offline", "stopped"].includes(actual)) return { state: "dead", detail };
  return { state: "starting", detail };
}

export function createVast(opts: { key: () => string; fetch?: typeof fetch }): GpuProvider {
  const f = opts.fetch ?? globalThis.fetch;
  const call = (method: string, path: string, body?: unknown, notFoundNull = false) => {
    const key = opts.key();
    if (!key) throw new ProviderError("Vast.ai is not configured (VAST_API_KEY)", 503);
    return callJson(f, "vast", method, `${BASE}${path}`, { token: key, body, notFoundNull });
  };
  return {
    id: "vast",
    label: "Vast.ai",
    configured: () => !!opts.key(),
    bootScript: true,
    async funds() {
      const v = (await call("GET", "/api/v0/users/current/")) as Record<string, unknown> | null;
      const credit = Number(v?.credit);
      if (!Number.isFinite(credit)) throw new ProviderError("vast account has no credit field");
      const balance = Number(v?.balance);
      return credit + (Number.isFinite(balance) ? Math.min(balance, 0) : 0);
    },
    async offers(q: OfferQuery) {
      const body: Record<string, unknown> = {
        verified: { eq: true },
        external: { eq: false },
        rentable: { eq: true },
        rented: { eq: false },
        num_gpus: { eq: q.num_gpus },
        reliability2: { gte: 0.97 },
        dph_total: { lte: q.max_cost_usd_per_hour },
        order: [["dph_total", "asc"]],
        type: "on-demand",
        allocated_storage: q.disk_gb,
        limit: Math.min(Math.max(1, q.limit), 64),
      };
      // Vast accepts a filter on `id` and matches nothing with it; the offer's id is `ask_contract_id` here.
      if (q.offer_id) body.ask_contract_id = { eq: Number(q.offer_id) };
      else if (q.gpu) body.gpu_name = { in: [q.gpu] };
      if (q.min_gpu_ram_gb > 0) body.gpu_ram = { gte: q.min_gpu_ram_gb * 1000 };
      return vastOfferRows(await call("POST", "/api/v0/bundles/", body), q.max_cost_usd_per_hour, q.disk_gb);
    },
    async create(c) {
      const v = (await call("PUT", `/api/v0/asks/${encodeURIComponent(c.offer.provider_offer_id)}/`, {
        client_id: "me",
        image: VAST_IMAGES[c.image],
        disk: c.offer.disk_gb,
        label: c.label,
        onstart: c.boot ? `${onstartFor(c.ssh_key)}${c.boot.replace(/^#![^\n]*\n/, "")}` : onstartFor(c.ssh_key),
        runtype: "ssh_direc ssh_proxy",
        cancel_unavail: true,
      })) as Record<string, unknown> | null;
      const id = v?.new_contract;
      if (id === undefined || id === null) throw new ProviderError(`vast create gave no instance id: ${JSON.stringify(v).slice(0, 200)}`);
      return String(id);
    },
    async status(ref) {
      return vastState(await call("GET", `/api/v0/instances/${encodeURIComponent(ref)}/`, undefined, true));
    },
    async destroy(ref) {
      await call("DELETE", `/api/v0/instances/${encodeURIComponent(ref)}/`, {}, true);
    },
  };
}
