// The Akash chain and provider API behind akash.ts, through Akash's own SDK.
// One wallet, one transaction at a time: two at once would reuse a sequence
// number and one would be thrown away.

import type { SDLInput } from "@akashnetwork/chain-sdk";
import { usdPerHour, type AkashBid, type AkashNet, type AkashRef, type LeaseStatus } from "./akash";
import { ProviderError } from "./providers";

export const MAINNET = { rest: "https://rest-akash.ecostake.com", rpc: "https://rpc-akash.ecostake.com:443" };

/** Akash protocol enum values (akash.base.deposit.v1.Source, akash.escrow.id.v1.Scope, akash.deployment.v1.Deployment.State); the SDK does not export them. */
const FROM_BALANCE = 1;
const DEPLOYMENT_SCOPE = 1;
const DEPLOYMENT_ACTIVE = 1;

/** A provider's own address, if it is a public https host by name. Anyone can register anything. */
export function safeHost(uri: string): string | null {
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return null;
  }
  const h = u.hostname.toLowerCase();
  const named = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/.test(h);
  if (u.protocol !== "https:" || u.username || u.password || !named) return null;
  if (/\.(local|localhost|internal|invalid|test|example|lan|home|arpa|corp)$/.test(h) || /(^|\.)(sslip\.io|nip\.io|rbndr\.us|localtest\.me)$/.test(h)) return null;
  return `https://${h}${u.port ? `:${u.port}` : ""}`;
}

/** What a provider says about a lease -> whether it is up, and its SSH address. */
export function readLeaseStatus(v: unknown): LeaseStatus {
  const o = (v && typeof v === "object" ? v : {}) as { services?: Record<string, Record<string, unknown>>; forwarded_ports?: Record<string, Record<string, unknown>[]> };
  const s = o.services?.box ?? {};
  const ready = Number(s.ready_replicas ?? s.available_replicas ?? 0) >= 1;
  const p = (o.forwarded_ports?.box ?? []).find((x) => Number(x.port) === 22);
  const host = String(p?.host ?? "");
  const port = Number(p?.externalPort);
  const ok = /^[A-Za-z0-9.-]{1,253}$/.test(host) && Number.isInteger(port) && port > 0 && port < 65_536;
  return { ready, detail: ready ? "running" : "starting the container", ssh: ok ? { host, port } : null };
}

export function createAkashNet(o: { mnemonic: string; rest?: string; rpc?: string; fetch?: typeof fetch; hosts?: (uri: string) => string | null }): AkashNet & { address(): Promise<string> } {
  const f = o.fetch ?? globalThis.fetch;
  const hostFrom = o.hosts ?? safeHost;
  let ready: ReturnType<typeof open> | null = null;
  async function open() {
    const [sdk, web, amino, proto] = await Promise.all([import("@akashnetwork/chain-sdk"), import("@akashnetwork/chain-sdk/web"), import("@cosmjs/amino"), import("@cosmjs/proto-signing")]);
    const wallet = await proto.DirectSecp256k1HdWallet.fromMnemonic(o.mnemonic, { prefix: "akash" });
    const address = (await wallet.getAccounts())[0]!.address;
    const chain = web.createChainNodeWebSDK({
      query: { baseUrl: o.rest ?? MAINNET.rest },
      tx: { signer: sdk.createStargateClient({ baseUrl: o.rpc ?? MAINNET.rpc, signer: wallet }) },
    });
    const jwt = new sdk.JwtTokenManager(await amino.Secp256k1HdWallet.fromMnemonic(o.mnemonic, { prefix: "akash" }));
    return { sdk, chain, address, jwt };
  }
  const get = () =>
    (ready ??= open().catch((e) => {
      ready = null;
      throw e;
    }));

  let last: Promise<unknown> = Promise.resolve();
  /** Transactions strictly one after another. */
  const tx = <T>(run: () => Promise<T>): Promise<T> => {
    const p = last.then(run, run);
    last = p.catch(() => {});
    return p;
  };

  const height = async () => {
    const { chain } = await get();
    const b = await chain.cosmos.base.tendermint.v1beta1.getLatestBlock({});
    return Number(b.sdkBlock?.header?.height ?? b.block?.header?.height ?? 0);
  };
  const manifest = async (sdl: unknown) => {
    const { sdk } = await get();
    const m = sdk.generateManifest(sdl as SDLInput);
    if (!m.ok) throw new ProviderError(`Akash refused the box description: ${JSON.stringify(m.value).slice(0, 200)}`, 500);
    return m.value;
  };
  const deployment = async (dseq: string) => {
    const { chain, address } = await get();
    return chain.akash.deployment.v1beta4.getDeployment({ id: { owner: address, dseq: BigInt(dseq) as never } });
  };
  const hosts = new Map<string, { at: number; host: string | null }>();
  const hostOf = async (provider: string) => {
    const hit = hosts.get(provider);
    if (hit && Date.now() - hit.at < 600_000) return hit.host;
    const { chain } = await get();
    const host = hostFrom((await chain.akash.provider.v1beta4.getProvider({ owner: provider })).provider?.hostUri ?? "");
    hosts.set(provider, { at: Date.now(), host });
    return host;
  };
  /** Ask a provider, with a token that opens only this provider's leases, for five minutes. */
  const ask = async (ref: AkashRef, method: string, path: string, body?: string) => {
    const { jwt, address } = await get();
    const host = await hostOf(ref.provider);
    if (!host) throw new ProviderError("the provider has no usable address");
    const now = Math.floor(Date.now() / 1000);
    const token = await jwt.generateToken({ version: "v1", iss: address, iat: now - 5, nbf: now - 5, exp: now + 300, leases: { access: "granular", permissions: [{ provider: ref.provider, access: "full" }] } });
    const r = await f(`${host}${path}`, { method, body, redirect: "error", headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) }, signal: AbortSignal.timeout(20_000), cache: "no-store" });
    const text = (await r.text()).slice(0, 100_000);
    if (!r.ok) throw new ProviderError(`akash provider ${method} -> ${r.status}: ${text.slice(0, 160)}`);
    return text;
  };

  return {
    address: async () => (await get()).address,
    async funds() {
      const { chain, address } = await get();
      const b = await chain.cosmos.bank.v1beta1.getBalance({ address, denom: "uact" });
      return Number(b.balance?.amount ?? 0) / 1e6;
    },
    async createDeployment(sdl, depositUsd) {
      const { sdk, chain, address } = await get();
      const m = await manifest(sdl);
      const hash = await sdk.generateManifestVersion(m.groups);
      return tx(async () => {
        const dseq = await height();
        if (!dseq) throw new ProviderError("the Akash network did not answer");
        await chain.akash.deployment.v1beta4.createDeployment(
          {
            id: { owner: address, dseq: BigInt(dseq) as never },
            groups: m.groupSpecs,
            hash,
            deposit: { amount: { denom: "uact", amount: String(Math.round(depositUsd * 1e6)) }, sources: [FROM_BALANCE] },
          } as never,
          { memo: "c0mpute" },
        );
        return String(dseq);
      });
    },
    async bids(dseq) {
      const { chain, address } = await get();
      const r = await chain.akash.market.v1beta5.getBids({ filters: { owner: address, dseq: BigInt(dseq) as never, state: "open" } as never });
      return (r.bids ?? []).flatMap((x): AkashBid[] => {
        const b = x.bid;
        if (!b?.id || b.price?.denom !== "uact") return [];
        return [{ provider: b.id.provider, gseq: b.id.gseq, oseq: b.id.oseq, bseq: b.id.bseq, usd_per_hour: usdPerHour(Number(b.price.amount)) }];
      });
    },
    hostOf,
    async createLease(dseq, bid) {
      const { chain, address } = await get();
      await tx(() => chain.akash.market.v1beta5.createLease({ bidId: { owner: address, dseq: BigInt(dseq) as never, gseq: bid.gseq, oseq: bid.oseq, provider: bid.provider, bseq: bid.bseq } }));
    },
    async sendManifest(ref, sdl) {
      const { sdk } = await get();
      await ask(ref, "PUT", `/deployment/${ref.dseq}/manifest`, sdk.manifestToSortedJSON((await manifest(sdl)).groups));
    },
    async leaseOpen(ref) {
      const { chain, address } = await get();
      const r = await chain.akash.market.v1beta5.getLeases({ filters: { owner: address, dseq: BigInt(ref.dseq) as never, state: "active" } as never });
      return (r.leases ?? []).some((l) => l.lease?.id?.provider === ref.provider);
    },
    leaseStatus: async (ref) => readLeaseStatus(JSON.parse(await ask(ref, "GET", `/lease/${ref.dseq}/${ref.gseq}/${ref.oseq}/status`))),
    async escrow(dseq) {
      const st = (await deployment(dseq)).escrowAccount?.state;
      const uact = (st?.funds ?? []).filter((x) => x.denom === "uact").reduce((a, x) => a + Number(x.amount), 0);
      // The chain settles now and then: take off what has run up since.
      const { chain, address } = await get();
      const r = await chain.akash.market.v1beta5.getLeases({ filters: { owner: address, dseq: BigInt(dseq) as never, state: "active" } as never });
      const rate = (r.leases ?? []).reduce((a, l) => a + Number(l.lease?.price?.amount ?? 0), 0);
      const since = Math.max(0, (await height()) - Number(st?.settledAt ?? 0));
      return Math.max(0, uact - rate * since) / 1e6;
    },
    async addDeposit(dseq, usd) {
      const { chain, address } = await get();
      await tx(() =>
        chain.akash.escrow.v1.accountDeposit({
          signer: address,
          id: { scope: DEPLOYMENT_SCOPE, xid: `${address}/${dseq}` },
          deposit: { amount: { denom: "uact", amount: String(Math.round(usd * 1e6)) }, sources: [FROM_BALANCE] },
        }),
      );
    },
    async close(dseq) {
      const { chain, address } = await get();
      const d = await deployment(dseq);
      if (d.deployment && Number(d.deployment.state) !== DEPLOYMENT_ACTIVE) return;
      await tx(() => chain.akash.deployment.v1beta4.closeDeployment({ id: { owner: address, dseq: BigInt(dseq) as never } }));
    },
    async open() {
      const { chain, address } = await get();
      const [r, h] = [await chain.akash.deployment.v1beta4.getDeployments({ filters: { owner: address, state: "active" } as never }), await height()];
      return (r.deployments ?? []).flatMap((x) => (x.deployment?.id ? [{ dseq: String(x.deployment.id.dseq), age: h - Number(x.deployment.createdAt) }] : []));
    },
  };
}
