// Rent-a-GPU on cloud providers: the provider contract and the registry.
//
// c0mpute rents a GPU box on its own provider account (Vast.ai, Thunder
// Compute, ...) and sells it by the hour from the buyer's c0mpute balance. Each
// provider is one adapter with the same six calls; the service never names a
// cloud. Adding one is a file here plus a line in server.ts. A provider with no
// key configured still lists (catalog reads that need no key), but is not
// rentable: `configured` is false.

export type GpuOffer = {
  /** "<provider>:<provider offer id>", what the buyer passes back to rent. */
  id: string;
  provider: string;
  provider_offer_id: string;
  gpu_name: string;
  num_gpus: number;
  gpu_ram_gb: number | null;
  cpu_cores: number | null;
  cpu_ram_gb: number | null;
  disk_gb: number;
  location: string | null;
  reliability: number | null;
  /** What the provider charges us per hour, all in (GPU + disk). Never shown to buyers. */
  cost_usd_per_hour: number;
};

export type OfferQuery = {
  gpu?: string | null;
  num_gpus: number;
  min_gpu_ram_gb: number;
  disk_gb: number;
  /** The most we may pay the provider per hour. */
  max_cost_usd_per_hour: number;
  limit: number;
  /** Only this provider offer id (re-reading the one a buyer picked). */
  offer_id?: string | null;
};

/** running: reachable over SSH. starting: on its way. dead: will never run. gone: no such instance. */
export type BoxState = {
  state: "starting" | "running" | "dead" | "gone";
  detail?: string;
  ssh_host?: string | null;
  ssh_port?: number | null;
  /** The user to SSH in as. */
  ssh_user?: string;
};

export type CreateBox = {
  offer: GpuOffer;
  image: GpuImage;
  ssh_key: string;
  label: string;
  /** A shell script run once at boot after the key is added (managed fine-tuning only; never from a buyer's body). */
  boot?: string;
};

export interface GpuProvider {
  id: string;
  label: string;
  /** True when a key is set, so it can rent (and be read). */
  configured(): boolean;
  /** True when create() runs CreateBox.boot on the box (needed by managed fine-tuning, DIP 0056). */
  bootScript?: boolean;
  /**
   * Spendable credit on the house account, USD; null when the provider has no
   * balance API (it bills a card), so only the house daily cap limits it.
   * Throws when it should be readable and cannot be.
   */
  funds(): Promise<number | null>;
  offers(q: OfferQuery): Promise<GpuOffer[]>;
  /** Rent the offer; returns the provider's instance id. Throws when refused. */
  create(c: CreateBox): Promise<string>;
  status(ref: string): Promise<BoxState>;
  /** Delete for good (a stopped box still bills disk). A missing instance is not an error. */
  destroy(ref: string): Promise<void>;
  /** The images it can run, when not all of IMAGES. */
  images?: readonly GpuImage[];
  /** Pay ahead for a box that runs on a deposit: called after each hour the buyer pays. Safe to repeat. */
  extend?(ref: string, costPerHour: number): Promise<void>;
  /** Delete boxes on our account that no live rental owns. `refs` is every live one. */
  sweep?(refs: string[]): Promise<void>;
}

export class ProviderError extends Error {
  constructor(
    message: string,
    public status = 502,
  ) {
    super(message);
  }
}

/** What may run on a rented box. A house account never runs an arbitrary image. */
export const IMAGES = ["pytorch", "cuda", "cuda-devel", "ollama"] as const;
export type GpuImage = (typeof IMAGES)[number];
export const DEFAULT_IMAGE: GpuImage = "pytorch";
export const IMAGE_INFO: Record<GpuImage, string> = {
  pytorch: "PyTorch 2.5 + CUDA 12.4 (Ubuntu)",
  cuda: "CUDA 12 runtime (Ubuntu 22.04)",
  "cuda-devel": "CUDA 12 + cuDNN dev toolkit (Ubuntu 22.04)",
  ollama: "Ollama (pull any model, OpenAI-compatible /v1 on the box)",
};
export const isImage = (v: unknown): v is GpuImage => typeof v === "string" && (IMAGES as readonly string[]).includes(v);

/** Fetch with a timeout, JSON in and out; never echoes the URL or headers (keys ride in them). */
export async function callJson(
  f: typeof fetch,
  name: string,
  method: string,
  url: string,
  opts: { token?: string | null; body?: unknown; timeoutMs?: number; notFoundNull?: boolean } = {},
): Promise<unknown> {
  const res = await f(url, {
    method,
    headers: {
      accept: "application/json",
      ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
      ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
    cache: "no-store",
  });
  const text = await res.text();
  if (res.status === 404 && opts.notFoundNull) return null;
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    // not JSON
  }
  if (!res.ok) {
    const d = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
    const why = String(d.msg ?? d.message ?? d.error ?? text).slice(0, 200);
    throw new ProviderError(`${name} ${method} -> ${res.status}: ${why}`, res.status >= 500 ? 502 : res.status);
  }
  return data;
}
