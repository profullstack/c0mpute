import { expect, test } from "bun:test";
import { akashOfferRows, AUDITOR, cardName, createAkash, HEADROOM, parseRef, perBlock, sdlFor, startScript, usdPerHour, type AkashBid, type AkashNet } from "./akash";
import { readLeaseStatus, safeHost } from "./akash-chain";
import type { GpuOffer, OfferQuery } from "./providers";

const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl me@laptop";
const P1 = `akash1${"a".repeat(38)}`;
const P2 = `akash1${"b".repeat(38)}`;
const Q: OfferQuery = { num_gpus: 1, min_gpu_ram_gb: 0, disk_gb: 40, max_cost_usd_per_hour: 2, limit: 20 };
const model = (m: string, ram: string, available: number, max: number | null, vendor = "nvidia") => ({ vendor, model: m, ram, availability: { total: 9, available }, price: max === null ? null : { min: 0.01, max } });
const offer = { provider_offer_id: "rtx3090-24gi_x1", cost_usd_per_hour: 0.2, disk_gb: 40 } as GpuOffer;

function fakeNet(o: { bids?: AkashBid[][]; hosts?: Record<string, string | null>; manifest?: () => void } = {}) {
  const log: string[] = [];
  let look = 0;
  const net: AkashNet = {
    funds: async () => 20,
    createDeployment: async (_s, usd) => (log.push(`deploy ${usd}`), "500"),
    bids: async () => {
      const b = o.bids ?? [];
      return b[Math.min(look++, b.length - 1)] ?? [];
    },
    hostOf: async (p) => (o.hosts && p in o.hosts ? o.hosts[p]! : "https://p.example.org"),
    createLease: async (_d, b) => void log.push(`lease ${b.provider === P1 ? "P1" : "P2"} ${b.usd_per_hour}`),
    sendManifest: async () => {
      o.manifest?.();
      log.push("manifest");
    },
    leaseOpen: async () => true,
    leaseStatus: async () => ({ ready: true, detail: "running", ssh: { host: "p.example.org", port: 31000 } }),
    escrow: async () => 0.25,
    addDeposit: async (_d, usd) => void log.push(`deposit ${usd}`),
    close: async (d) => void log.push(`close ${d}`),
    open: async () => [
      { dseq: "500", age: 9_000 },
      { dseq: "501", age: 9_000 },
      { dseq: "502", age: 5 },
    ],
  };
  const quiet = { sleep: async () => {}, log: () => {} };
  return { net, log, p: createAkash({ net: () => net, sshAnswers: async () => true, ...quiet }) };
}
const bid = (provider: string, usd: number): AkashBid => ({ provider, gseq: 1, oseq: 1, bseq: 0, usd_per_hour: usd });
const create = (p: ReturnType<typeof createAkash>) => p.create({ offer, image: "pytorch", ssh_key: KEY, label: "t" });

test("offers: free NVIDIA cards with a known price, dearest recent bid plus headroom", () => {
  const v = { models: [model("rtx3090", "24Gi", 4, 0.18), model("rtx4090", "24Gi", 0, 0.3), model("t4", "16Gi", 1, null), model("mi300", "128Gi", 2, 1, "amd"), model("v100", "32Gi", 3, 0.22), model("v100", "32Gi", 3, 0.28), model("rtx4080", "16Gi", 1, 5)] };
  const rows = akashOfferRows(v, Q);
  expect(rows.map((r) => r.id)).toEqual(["akash:rtx3090-24gi_x1", "akash:v100-32gi_x1"]);
  expect(rows[0]!.cost_usd_per_hour).toBeCloseTo(0.18 * HEADROOM, 3);
  expect(rows[1]!.cost_usd_per_hour).toBeCloseTo(0.28 * HEADROOM, 3);
  expect(akashOfferRows(v, { ...Q, num_gpus: 4 }).map((r) => r.id)).toEqual(["akash:rtx3090-24gi_x4"]);
  expect(akashOfferRows(v, { ...Q, gpu: "RTX 3090" })).toHaveLength(1);
  expect(akashOfferRows(v, { ...Q, offer_id: "v100-32gi_x1" })).toHaveLength(1);
  expect(akashOfferRows(null, Q)).toEqual([]);
});

test("card names", () => {
  expect(["rtx3060ti", "rtx4000ada", "a100", "gtx1050"].map(cardName)).toEqual(["RTX 3060 Ti", "RTX 4000 Ada", "A100", "GTX 1050"]);
});

test("the posted cap never exceeds the quoted cost", () => {
  for (const usd of [0.05, 0.217, 1.999]) expect(usdPerHour(perBlock(usd))).toBeLessThanOrEqual(usd);
});

test("the box: audited providers only, one open port, keys only, and the customer's key cannot inject shell", () => {
  const s = sdlFor({ offer, image: "pytorch", ssh_key: KEY });
  expect(s.profiles.placement.any).toEqual({ signedBy: { anyOf: [AUDITOR] }, pricing: { box: { denom: "uact", amount: perBlock(0.2) } } });
  expect(s.services.box.expose).toEqual([{ port: 22, as: 22, to: [{ global: true }] }]);
  const script = startScript(KEY);
  expect(script).toContain("PasswordAuthentication=no");
  expect(script).not.toContain("me@laptop");
  expect(script).toContain(Buffer.from(`${KEY}\n`).toString("base64"));
  expect(() => startScript("not a key")).toThrow();
  expect(() => sdlFor({ offer, image: "ollama", ssh_key: KEY })).toThrow(/Akash boxes run/);
});

test("rents the cheapest reachable bid under the cap, on a two-hour deposit", async () => {
  const bids = [bid(P1, 0.19), bid(P2, 0.12), bid(P1, 0.5)];
  const a = fakeNet({ bids: [[], bids] });
  expect(await create(a.p)).toBe(`500/1/1/${P2}`);
  expect(a.log).toEqual(["deploy 0.5", "lease P2 0.12", "manifest"]);
  const b = fakeNet({ bids: [bids], hosts: { [P2]: null } });
  await create(b.p);
  expect(b.log).toContain("lease P1 0.19");
});

test("no bid, or a provider that will not take the box: closed, and the rental fails", async () => {
  const none = fakeNet({ bids: [[bid(P1, 0.9)]] });
  await expect(create(none.p)).rejects.toThrow(/no Akash provider/);
  expect(none.log).toEqual(["deploy 0.5", "close 500"]);
  const refuses = fakeNet({
    bids: [[bid(P1, 0.1)]],
    manifest: () => {
      throw new Error("422");
    },
  });
  await expect(create(refuses.p)).rejects.toThrow("422");
  expect(refuses.log.at(-1)).toBe("close 500");
});

test("status: running only once SSH answers; a silent provider is not a dead box; a closed lease is gone", async () => {
  const ref = `500/1/1/${P1}`;
  const { net, p } = fakeNet();
  expect(await p.status(ref)).toMatchObject({ state: "running", ssh_host: "p.example.org", ssh_port: 31000, ssh_user: "root" });
  const deaf = createAkash({ net: () => net, sshAnswers: async () => false });
  expect((await deaf.status(ref)).state).toBe("starting");
  net.leaseStatus = async () => {
    throw new Error("timeout");
  };
  expect((await p.status(ref)).state).toBe("starting");
  net.leaseOpen = async () => false;
  expect((await p.status(ref)).state).toBe("gone");
});

test("extend tops the deposit up to two hours; sweep closes only old boxes nobody owns", async () => {
  const { p, log } = fakeNet();
  await p.extend!(`500/1/1/${P1}`, 0.2);
  await p.extend!(`500/1/1/${P1}`, 0.1);
  expect(log).toEqual(["deposit 0.15"]);
  await p.sweep!([`500/1/1/${P1}`]);
  expect(log.slice(1)).toEqual(["close 501"]);
});

test("without a wallet it lists but cannot rent", async () => {
  const p = createAkash({ net: () => null });
  expect(p.configured()).toBe(false);
  expect(() => p.funds()).toThrow(/not configured/);
});

test("a provider's address must be a public https name", () => {
  expect(safeHost("https://provider.ahn3-na.akash.pub:8443")).toBe("https://provider.ahn3-na.akash.pub:8443");
  for (const bad of ["http://a.example.com:8443", "https://10.0.0.1:8443", "https://kubernetes.default.svc.cluster.local:443", "https://provider.localhost:8443", "https://0--ffff-7f00-1.sslip.io:3000", "https://7f000001.01010101.rbndr.us", "https://u:p@a.example.com", "nonsense", ""]) expect(safeHost(bad)).toBeNull();
});

test("lease status: the port outside, not the one inside", () => {
  expect(readLeaseStatus({ services: { box: { ready_replicas: 1 } }, forwarded_ports: { box: [{ host: "h.example.org", port: 22, externalPort: 30123, proto: "TCP" }] } })).toEqual({ ready: true, detail: "running", ssh: { host: "h.example.org", port: 30123 } });
  expect(readLeaseStatus({ services: { box: { ready_replicas: 0 } }, forwarded_ports: null })).toMatchObject({ ready: false, ssh: null });
  expect(readLeaseStatus({ services: { box: { ready_replicas: 1 } }, forwarded_ports: { box: [{ host: "-oProxyCommand=x y", port: 22, externalPort: 1 }] } }).ssh).toBeNull();
});

test("references round trip", () => {
  expect(parseRef(`12/1/2/${P1}`)).toEqual({ dseq: "12", gseq: 1, oseq: 2, provider: P1 });
  expect(() => parseRef("12; rm")).toThrow();
});
