// RunPod Secure Cloud on the house account.
//
// RunPod's terms allow resale only with its written consent, so this provider
// neither lists nor rents until C0MPUTE_RESALE_OK names it (server.ts).
//
// Prices and stock need no key (GraphQL gpuTypes). Create: POST /v1/pods;
// read: GET /v1/pods/{id}, whose publicIp and portMappings["22"] are the SSH
// address; delete: DELETE /v1/pods/{id}. Credit is prepaid and pods stop at
// zero. Written from the OpenAPI document and the live gpuTypes feed read
// 2026-12-26; creating a pod has not been run against a live account.

import { sshAnswers, startScript } from "./akash";
import { callJson, ProviderError, type BoxState, type GpuImage, type GpuOffer, type GpuProvider, type OfferQuery } from "./providers";

const REST = "https://rest.runpod.io/v1";
const GRAPHQL = "https://api.runpod.io/graphql";
/** Container disk, $ per GB an hour ($0.10 a month). */
const DISK_GB_HOUR = 0.1 / 730;

export const RUNPOD_IMAGES: Partial<Record<GpuImage, string>> = {
  pytorch: "pytorch/pytorch:2.5.1-cuda12.4-cudnn9-runtime",
  cuda: "nvidia/cuda:12.4.1-runtime-ubuntu22.04",
  "cuda-devel": "nvidia/cuda:12.4.1-cudnn-devel-ubuntu22.04",
};

const query = (n: number) =>
  `{ gpuTypes { id displayName memoryInGb manufacturer lowestPrice(input: { gpuCount: ${n}, secureCloud: true, supportPublicIp: true }) { uninterruptablePrice stockStatus minVcpu minMemory } } }`;
const slug = (id: string) => id.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const num = (v: unknown) => (v !== null && v !== undefined && Number.isFinite(Number(v)) ? Number(v) : null);

/** In-stock Secure Cloud GPUs -> our offers, cheapest first, with RunPod's own type id. */
export function runpodOfferRows(v: unknown, q: OfferQuery): (GpuOffer & { type_id: string })[] {
  const types = ((v as { data?: { gpuTypes?: unknown[] } } | null)?.data?.gpuTypes ?? []) as Record<string, unknown>[];
  const plain = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "").replace(/^nvidia/, "");
  return types
    .flatMap((t) => {
      const p = t.lowestPrice as Record<string, unknown> | null;
      // The price is for each GPU.
      const each = num(p?.uninterruptablePrice);
      const ram = num(t.memoryInGb);
      const type = String(t.id ?? "");
      const id = `${slug(type)}_x${q.num_gpus}`;
      if (!type || !each || each <= 0 || !p?.stockStatus || p.stockStatus === "None" || (t.manufacturer && String(t.manufacturer).toLowerCase() !== "nvidia")) return [];
      if ((ram ?? 0) < q.min_gpu_ram_gb || (q.offer_id && q.offer_id !== id)) return [];
      const name = String(t.displayName ?? type);
      if (q.gpu && !plain(name).includes(plain(q.gpu))) return [];
      const cost = Math.ceil((each * q.num_gpus + q.disk_gb * DISK_GB_HOUR) * 10_000) / 10_000;
      if (cost > q.max_cost_usd_per_hour) return [];
      return [{ id: `runpod:${id}`, provider: "runpod", provider_offer_id: id, gpu_name: name, num_gpus: q.num_gpus, gpu_ram_gb: ram, cpu_cores: num(p.minVcpu), cpu_ram_gb: num(p.minMemory), disk_gb: q.disk_gb, location: null, reliability: null, cost_usd_per_hour: cost, type_id: type }];
    })
    .sort((a, b) => a.cost_usd_per_hour - b.cost_usd_per_hour);
}

/** One pod -> our state, before SSH has been tried. */
export function runpodState(v: unknown): BoxState {
  const p = v && typeof v === "object" ? (v as Record<string, unknown>) : null;
  if (!p?.id) return { state: "gone" };
  const want = String(p.desiredStatus ?? "");
  if (want === "EXITED" || want === "TERMINATED") return { state: "dead", detail: want.toLowerCase() };
  const ip = String(p.publicIp ?? "");
  const port = num((p.portMappings as Record<string, unknown> | null)?.["22"]);
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip) && port && port > 0 && port < 65_536) return { state: "running", detail: "running", ssh_host: ip, ssh_port: port, ssh_user: "root" };
  return { state: "starting", detail: "waiting for an address" };
}

export function createRunpod(opts: { key: () => string; resaleOk: () => boolean; fetch?: typeof fetch; sshAnswers?: typeof sshAnswers }): GpuProvider {
  const f = opts.fetch ?? globalThis.fetch;
  const answers = opts.sshAnswers ?? sshAnswers;
  const token = () => {
    if (!opts.resaleOk()) throw new ProviderError("RunPod has not given its consent to resale", 503);
    const key = opts.key();
    if (!key) throw new ProviderError("RunPod is not configured (RUNPOD_API_KEY)", 503);
    return key;
  };
  const cache = new Map<number, { at: number; v: unknown }>();
  const catalog = async (n: number) => {
    const hit = cache.get(n);
    if (hit && Date.now() - hit.at < 60_000) return hit.v;
    const v = await callJson(f, "runpod", "POST", GRAPHQL, { body: { query: query(n) } });
    cache.set(n, { at: Date.now(), v });
    return v;
  };
  const remove = (ref: string) => callJson(f, "runpod", "DELETE", `${REST}/pods/${encodeURIComponent(ref)}`, { token: token(), notFoundNull: true });
  return {
    id: "runpod",
    label: "RunPod",
    configured: () => opts.resaleOk() && !!opts.key(),
    images: Object.keys(RUNPOD_IMAGES) as GpuImage[],
    async funds() {
      const v = (await callJson(f, "runpod", "POST", GRAPHQL, { token: token(), body: { query: "{ myself { clientBalance } }" } })) as { data?: { myself?: { clientBalance?: unknown } | null } } | null;
      const usd = num(v?.data?.myself?.clientBalance);
      if (usd === null) throw new ProviderError("runpod account has no balance field");
      return usd;
    },
    async offers(q) {
      if (!opts.resaleOk()) return [];
      return runpodOfferRows(await catalog(q.num_gpus), q)
        .slice(0, q.limit)
        .map(({ type_id: _t, ...o }) => o);
    },
    async create(c) {
      const image = RUNPOD_IMAGES[c.image];
      if (!image) throw new ProviderError(`RunPod boxes run ${Object.keys(RUNPOD_IMAGES).join(", ")}`, 400);
      const cap = c.offer.cost_usd_per_hour;
      cache.delete(c.offer.num_gpus);
      const now = runpodOfferRows(await catalog(c.offer.num_gpus), { num_gpus: c.offer.num_gpus, min_gpu_ram_gb: 0, disk_gb: c.offer.disk_gb, max_cost_usd_per_hour: cap + 1e-9, limit: 1, offer_id: c.offer.provider_offer_id })[0];
      if (!now) throw new ProviderError("that RunPod GPU is no longer available at that price", 409);
      const v = (await callJson(f, "runpod", "POST", `${REST}/pods`, {
        token: token(),
        body: {
          name: c.label,
          imageName: image,
          cloudType: "SECURE",
          computeType: "GPU",
          gpuTypeIds: [now.type_id],
          gpuCount: c.offer.num_gpus,
          containerDiskInGb: c.offer.disk_gb,
          volumeInGb: 0,
          ports: ["22/tcp"],
          interruptible: false,
          dockerEntrypoint: ["bash", "-c"],
          dockerStartCmd: [startScript(c.ssh_key)],
        },
      })) as Record<string, unknown> | null;
      const ref = v?.id ? String(v.id) : null;
      if (!ref) throw new ProviderError("RunPod created a pod without an id");
      const cost = num(v?.costPerHr);
      if (cost !== null && cost > cap + 0.005) {
        await remove(ref);
        throw new ProviderError("RunPod asked more than the quoted price", 409);
      }
      return ref;
    },
    async status(ref) {
      const st = runpodState(await callJson(f, "runpod", "GET", `${REST}/pods/${encodeURIComponent(ref)}`, { token: token(), notFoundNull: true }));
      if (st.state === "running" && !(await answers(st.ssh_host!, st.ssh_port!))) return { state: "starting", detail: "waiting for SSH" };
      return st;
    },
    async destroy(ref) {
      await remove(ref);
    },
  };
}
