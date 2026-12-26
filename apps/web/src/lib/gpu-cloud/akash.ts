// Akash on the house's own wallet: open-market GPU capacity, bought only when
// a customer rents it. The wallet is ours and on chain; the hosted Akash
// Console is never used (its terms forbid resale).
//
// How a rental is bought: post a deployment with a price cap and a small
// deposit, wait for audited providers to bid, take the cheapest, send the
// manifest, and wait for SSH. Prices are per block in ACT, a dollar-pegged
// token (1 ACT = $1). The deposit is the hard cap on what one box can cost: it
// holds about TARGET_HOURS and is topped up as the customer pays each hour, so
// a box we lost track of ends by itself.
//
// Akash has no price list, only bids. `offers` lists what is free now at the
// highest price recently bid plus headroom, and that figure is the cap: a box
// is never bought above the cost its price was worked out from.

import { connect } from "node:net";
import { validSshKey } from "../rentals/service";
import { callJson, ProviderError, type BoxState, type CreateBox, type GpuImage, type GpuOffer, type GpuProvider, type OfferQuery } from "./providers";

const PRICES = "https://console-api.akash.network/v1/gpu-prices";
/** Akash's own auditor. Anyone can register a provider; only audited ones may bid. */
export const AUDITOR = "akash1365yvmc4s7awdyj3n2sav7xfx76adc6dnmlx63";
/** Blocks an hour, rounded up (they take about 6 s), so a cost is never understated. */
export const BLOCKS_PER_HOUR = 620;
export const TARGET_HOURS = 2;
/** The chain's smallest deposit for a new deployment, $. */
export const MIN_DEPOSIT = 0.5;
/** Room over the highest recent bid: those bids are for smaller boxes than ours. */
export const HEADROOM = 1.2;
const CORES_PER_GPU = 4;
const RAM_GB_PER_GPU = 16;
/** Leave a deployment this young alone when sweeping: it may still be being set up. */
const SWEEP_AGE_BLOCKS = 200;

export const AKASH_IMAGES: Partial<Record<GpuImage, string>> = {
  pytorch: "pytorch/pytorch:2.5.1-cuda12.4-cudnn9-runtime",
  cuda: "nvidia/cuda:12.4.1-runtime-ubuntu22.04",
  "cuda-devel": "nvidia/cuda:12.4.1-cudnn-devel-ubuntu22.04",
};

export type AkashBid = { provider: string; gseq: number; oseq: number; bseq: number; usd_per_hour: number };
export type AkashRef = { dseq: string; gseq: number; oseq: number; provider: string };
export type LeaseStatus = { ready: boolean; detail: string; ssh: { host: string; port: number } | null };

/** The chain and the providers, as this file needs them (akash-chain.ts). */
export interface AkashNet {
  /** Dollars in the wallet that can be spent. */
  funds(): Promise<number>;
  createDeployment(sdl: unknown, depositUsd: number): Promise<string>;
  bids(dseq: string): Promise<AkashBid[]>;
  /** The provider's address, or null when it has no usable public one. */
  hostOf(provider: string): Promise<string | null>;
  createLease(dseq: string, bid: AkashBid): Promise<void>;
  sendManifest(ref: AkashRef, sdl: unknown): Promise<void>;
  leaseOpen(ref: AkashRef): Promise<boolean>;
  leaseStatus(ref: AkashRef): Promise<LeaseStatus>;
  /** Dollars left in the deployment's deposit. */
  escrow(dseq: string): Promise<number>;
  addDeposit(dseq: string, usd: number): Promise<void>;
  /** Close it; one that is already closed is not an error. */
  close(dseq: string): Promise<void>;
  /** Our open deployments, with their age in blocks. */
  open(): Promise<{ dseq: string; age: number }[]>;
}

/** Up to the next cent; the rounding first keeps 0.15 from becoming 0.16. */
const centsUp = (usd: number) => Math.ceil(Math.round(usd * 1e6) / 1e4) / 100;
export const usdPerHour = (uactPerBlock: number) => Math.round(((uactPerBlock * BLOCKS_PER_HOUR) / 1e6) * 1e6) / 1e6;
/** The most we may pay per block, in micro-dollars, for an hourly cost. */
export const perBlock = (usd: number) => Math.floor((usd * 1e6) / BLOCKS_PER_HOUR);

export const refText = (r: AkashRef) => `${r.dseq}/${r.gseq}/${r.oseq}/${r.provider}`;
export function parseRef(s: string): AkashRef {
  const m = /^(\d{1,20})\/(\d{1,6})\/(\d{1,6})\/(akash1[a-z0-9]{38})$/.exec(s);
  if (!m) throw new ProviderError("not an Akash rental reference", 400);
  return { dseq: m[1]!, gseq: Number(m[2]), oseq: Number(m[3]), provider: m[4]! };
}

const OFFER = /^([a-z0-9]{1,24})-(\d{1,4})gi_x([1-8])$/;
/** "rtx3090" as people write it. */
export function cardName(model: string): string {
  const m = /^(rtx|gtx)(\d+)(.*)$/.exec(model);
  if (!m) return model.toUpperCase();
  const tail: Record<string, string> = { ti: " Ti", ada: " Ada", super: " Super" };
  return `${m[1]!.toUpperCase()} ${m[2]}${tail[m[3]!] ?? m[3]!.toUpperCase()}`;
}

/** Offers from the network's free GPUs, cheapest first. */
export function akashOfferRows(v: unknown, q: OfferQuery): GpuOffer[] {
  const models = ((v as { models?: unknown[] } | null)?.models ?? []) as Record<string, unknown>[];
  const best = new Map<string, GpuOffer>();
  for (const m of models) {
    const model = String(m.model ?? "").toLowerCase();
    const ram = Number(/^(\d+)Gi$/.exec(String(m.ram ?? ""))?.[1]);
    const id = `${model}-${ram}gi_x${q.num_gpus}`;
    if (m.vendor !== "nvidia" || !OFFER.test(id) || ram < q.min_gpu_ram_gb) continue;
    if (!(Number((m.availability as { available?: unknown } | null)?.available) >= q.num_gpus)) continue;
    const high = Number((m.price as { max?: unknown } | null)?.max);
    if (!Number.isFinite(high) || high <= 0) continue;
    const name = cardName(model);
    const plain = (s: string) => s.toLowerCase().replace(/^nvidia/, "").replace(/[^a-z0-9]/g, "");
    if (q.gpu && !plain(name).includes(plain(q.gpu))) continue;
    if (q.offer_id && q.offer_id !== id) continue;
    const cost = Math.ceil(high * HEADROOM * q.num_gpus * 1000) / 1000;
    if (cost > q.max_cost_usd_per_hour) continue;
    const had = best.get(id);
    // One card can be listed twice (PCIe and SXM): keep the dearer, so either can bid.
    if (had && had.cost_usd_per_hour >= cost) continue;
    best.set(id, {
      id: `akash:${id}`,
      provider: "akash",
      provider_offer_id: id,
      gpu_name: name,
      num_gpus: q.num_gpus,
      gpu_ram_gb: ram,
      cpu_cores: CORES_PER_GPU * q.num_gpus,
      cpu_ram_gb: RAM_GB_PER_GPU * q.num_gpus,
      disk_gb: q.disk_gb,
      location: null,
      reliability: null,
      cost_usd_per_hour: cost,
    });
  }
  return [...best.values()].sort((a, b) => a.cost_usd_per_hour - b.cost_usd_per_hour);
}

/** The start script: SSH with the customer's key, and nothing else listening. */
export function startScript(sshKey: string): string {
  if (!validSshKey(sshKey)) throw new ProviderError("ssh_key must be one OpenSSH public key line", 400);
  // base64: the key reaches the shell as plain letters, whatever its comment says.
  const key = Buffer.from(`${sshKey.trim()}\n`).toString("base64");
  return [
    "set -e",
    "export DEBIAN_FRONTEND=noninteractive",
    "command -v sshd >/dev/null || { apt-get update -qq && apt-get install -y -qq --no-install-recommends openssh-server; }",
    "mkdir -p /run/sshd /root/.ssh && chmod 700 /root/.ssh",
    `echo ${key} | base64 -d > /root/.ssh/authorized_keys && chmod 600 /root/.ssh/authorized_keys`,
    "ssh-keygen -A >/dev/null",
    // An SSH login does not inherit the container's own variables (CUDA paths).
    "env | grep -E '^(PATH|LD_LIBRARY_PATH|CUDA|NVIDIA)' > /etc/environment || true",
    "exec /usr/sbin/sshd -D -e -o PasswordAuthentication=no -o KbdInteractiveAuthentication=no -o PermitRootLogin=prohibit-password",
  ].join("\n");
}

/** The deployment to post for an offer, capped at its cost. `gpu: false` and no auditor are for the test network. */
export function sdlFor(c: Pick<CreateBox, "offer" | "image" | "ssh_key">, opts: { auditor?: string | null; gpu?: boolean } = {}) {
  const m = OFFER.exec(c.offer.provider_offer_id);
  if (!m) throw new ProviderError(`not an Akash offer: ${c.offer.provider_offer_id}`, 400);
  const image = AKASH_IMAGES[c.image];
  if (!image) throw new ProviderError(`Akash boxes run ${Object.keys(AKASH_IMAGES).join(", ")}`, 400);
  const n = Number(m[3]);
  const auditor = opts.auditor === undefined ? AUDITOR : opts.auditor;
  const gpu = { units: n, attributes: { vendor: { nvidia: [{ model: m[1]!, ram: `${m[2]}Gi` }] } } };
  return {
    version: "2.0",
    services: {
      box: {
        image,
        command: ["bash", "-c"],
        args: [startScript(c.ssh_key)],
        expose: [{ port: 22, as: 22, to: [{ global: true }] }],
      },
    },
    profiles: {
      compute: {
        box: {
          resources: {
            cpu: { units: opts.gpu === false ? 1 : CORES_PER_GPU * n },
            memory: { size: `${opts.gpu === false ? 1 : RAM_GB_PER_GPU * n}Gi` },
            storage: { size: `${c.offer.disk_gb}Gi` },
            ...(opts.gpu === false ? {} : { gpu }),
          },
        },
      },
      placement: {
        any: {
          ...(auditor ? { signedBy: { anyOf: [auditor] } } : {}),
          pricing: { box: { denom: "uact", amount: perBlock(c.offer.cost_usd_per_hour) } },
        },
      },
    },
    deployment: { box: { any: { profile: "box", count: 1 } } },
  };
}

/** True once an SSH server answers: a port can be open minutes before one does. */
export function sshAnswers(host: string, port: number, timeoutMs = 5_000): Promise<boolean> {
  return new Promise((resolve) => {
    const s = connect({ host, port });
    const done = (ok: boolean) => {
      s.destroy();
      resolve(ok);
    };
    s.setTimeout(timeoutMs, () => done(false));
    s.once("error", () => done(false));
    s.once("close", () => resolve(false));
    s.once("data", (b) => done(b.toString("latin1").startsWith("SSH-")));
  });
}

export function createAkash(opts: {
  /** The chain, or null when no wallet is set: offers list but cannot be rented. */
  net: () => AkashNet | null;
  fetch?: typeof fetch;
  sshAnswers?: typeof sshAnswers;
  sleep?: (ms: number) => Promise<void>;
  sdl?: Parameters<typeof sdlFor>[1];
  log?: (line: string) => void;
}): GpuProvider {
  const f = opts.fetch ?? globalThis.fetch;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const log = opts.log ?? ((l: string) => console.log(l));
  const answers = opts.sshAnswers ?? sshAnswers;
  const net = () => {
    const n = opts.net();
    if (!n) throw new ProviderError("Akash is not configured (AKASH_MNEMONIC)", 503);
    return n;
  };
  let cache: { at: number; v: unknown } | null = null;
  const catalog = async () => {
    if (cache && Date.now() - cache.at < 120_000) return cache.v;
    const v = await callJson(f, "akash", "GET", PRICES);
    cache = { at: Date.now(), v };
    return v;
  };

  /** The cheapest bid from a provider we can reach, waiting for the first few to come in. */
  async function pickBid(n: AkashNet, dseq: string, cap: number): Promise<AkashBid> {
    let quiet = 0;
    let had = 0;
    for (let i = 0; i < 10; i++) {
      await sleep(5_000);
      const bids = (await n.bids(dseq)).filter((b) => b.usd_per_hour > 0 && b.usd_per_hour <= cap + 1e-9);
      quiet = bids.length && bids.length === had ? quiet + 1 : 0;
      had = bids.length;
      // Two looks in a row with nothing new, or time is up: choose.
      if (!bids.length || (quiet < 2 && i < 9)) continue;
      for (const b of bids.sort((a, c) => a.usd_per_hour - c.usd_per_hour)) if (await n.hostOf(b.provider)) return b;
    }
    throw new ProviderError("no Akash provider offered that GPU at that price just now", 409);
  }

  return {
    id: "akash",
    label: "Akash",
    configured: () => !!opts.net(),
    images: Object.keys(AKASH_IMAGES) as GpuImage[],
    funds: () => net().funds(),
    async offers(q) {
      return akashOfferRows(await catalog(), q).slice(0, q.limit);
    },
    async create(c) {
      const n = net();
      const sdl = sdlFor(c, opts.sdl);
      const cap = c.offer.cost_usd_per_hour;
      const dseq = await n.createDeployment(sdl, Math.max(MIN_DEPOSIT, centsUp(cap * TARGET_HOURS)));
      try {
        const bid = await pickBid(n, dseq, cap);
        await n.createLease(dseq, bid);
        const ref = { dseq, gseq: bid.gseq, oseq: bid.oseq, provider: bid.provider };
        // The provider learns of the lease a block or two after we do.
        for (let i = 0; ; i++) {
          try {
            await n.sendManifest(ref, sdl);
            break;
          } catch (e) {
            if (i >= 4) throw e;
            await sleep(4_000);
          }
        }
        return refText(ref);
      } catch (e) {
        // Nothing half-bought is left running. If this fails too, sweep() gets it.
        await n.close(dseq).catch((x) => log(`akash: could not close ${dseq}: ${x instanceof Error ? x.message : x}`));
        throw e;
      }
    },
    async status(s): Promise<BoxState> {
      const n = net();
      const ref = parseRef(s);
      if (!(await n.leaseOpen(ref))) return { state: "gone", detail: "the lease ended" };
      let st: LeaseStatus;
      try {
        st = await n.leaseStatus(ref);
      } catch (e) {
        // The lease is open on chain; the provider's own API being away is not the box being dead.
        return { state: "starting", detail: `provider not answering (${e instanceof Error ? e.message.slice(0, 100) : "error"})` };
      }
      if (!st.ready || !st.ssh) return { state: "starting", detail: st.detail };
      if (!(await answers(st.ssh.host, st.ssh.port))) return { state: "starting", detail: "waiting for SSH" };
      return { state: "running", detail: st.detail, ssh_host: st.ssh.host, ssh_port: st.ssh.port, ssh_user: "root" };
    },
    async destroy(s) {
      await net().close(parseRef(s).dseq);
    },
    async extend(s, costPerHour) {
      const n = net();
      const { dseq } = parseRef(s);
      const missing = costPerHour * TARGET_HOURS - (await n.escrow(dseq));
      if (missing > 0.01) await n.addDeposit(dseq, centsUp(missing));
    },
    async sweep(refs) {
      const n = net();
      const keep = new Set(refs.map((r) => parseRef(r).dseq));
      for (const d of await n.open()) {
        if (keep.has(d.dseq) || d.age < SWEEP_AGE_BLOCKS) continue;
        log(`akash: closing deployment ${d.dseq}, which no rental owns`);
        await n.close(d.dseq);
      }
    },
  };
}
