import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHouseSpend } from "../billing/house-spend";
import type { Sql } from "../chat/store";
import type { Charger } from "../rentals/service";
import type { BoxState, GpuOffer, GpuProvider } from "./providers";
import { BOOT_TIMEOUT_MS, CREATE_TIMEOUT_MS, createGpuService, GpuRentalError, HOUR_MS, priceFor } from "./service";
import { createGpuRentalsStore } from "./store";
import { thunderOfferRows, thunderState } from "./thunder";
import { onstartFor, vastOfferRows, vastState } from "./vast";

function memSql(): Sql {
  const db = new Database(":memory:");
  return {
    all: async (q, p = []) => db.query(q).all(...(p as never[])) as Record<string, unknown>[],
    run: async (q, p = []) => {
      db.query(q).run(...(p as never[]));
    },
  };
}

const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl me@laptop";
const buyer = { id: "u1", coinpay_sub: "cp_sub_1" };

function fakeProvider(o: { configured?: boolean; funds?: number | null; cost?: number; id?: string; count?: number } = {}) {
  const pid = o.id ?? "fake";
  const boxes = new Map<string, BoxState>();
  const destroyed: string[] = [];
  let n = 0;
  const offer: GpuOffer = {
    id: "fake:101",
    provider: "fake",
    provider_offer_id: "101",
    gpu_name: "RTX 3090",
    num_gpus: 1,
    gpu_ram_gb: 24,
    cpu_cores: 8,
    cpu_ram_gb: 32,
    disk_gb: 40,
    location: "US",
    reliability: 0.99,
    cost_usd_per_hour: o.cost ?? 0.2,
  };
  const p: GpuProvider = {
    id: pid,
    label: pid === "fake" ? "Fake Cloud" : pid,
    configured: () => o.configured !== false,
    funds: async () => (o.funds === undefined ? 100 : o.funds),
    offers: async (q) => {
      if (offer.cost_usd_per_hour > q.max_cost_usd_per_hour) return [];
      if (!o.count) return [offer];
      return Array.from({ length: o.count }, (_, i) => ({ ...offer, id: `${pid}:${i}`, provider: pid, provider_offer_id: String(i), cost_usd_per_hour: offer.cost_usd_per_hour + i / 1000 }));
    },
    create: async () => {
      const ref = `i${++n}`;
      boxes.set(ref, { state: "starting" });
      return ref;
    },
    status: async (ref) => boxes.get(ref) ?? { state: "gone" },
    destroy: async (ref) => {
      destroyed.push(ref);
      boxes.delete(ref);
    },
  };
  return { p, boxes, destroyed, up: (ref: string) => boxes.set(ref, { state: "running", ssh_host: "1.2.3.4", ssh_port: 40022, ssh_user: "root" }) };
}

function setup(opts: { funds?: number; cap?: number; provider?: ReturnType<typeof fakeProvider> } = {}) {
  let t = Date.parse("2026-12-02T00:00:00Z");
  const sql = memSql();
  const prov = opts.provider ?? fakeProvider();
  const charges: { idem_key: string; kind: string; cost_usd: number }[] = [];
  const seen = new Set<string>();
  let funds = opts.funds ?? 100;
  const charge: Charger = async (_s, body) => {
    if (seen.has(body.idem_key)) return { charged: true, balance_usd: funds };
    if (funds < body.cost_usd) return { charged: false, reason: "insufficient_balance", balance_usd: funds };
    seen.add(body.idem_key);
    funds -= body.cost_usd;
    charges.push(body);
    return { charged: true, balance_usd: funds };
  };
  const now = () => new Date(t);
  const house = createHouseSpend({ sql, cap: () => opts.cap ?? 5, now, log: () => {} });
  const svc = createGpuService({
    store: createGpuRentalsStore(sql),
    providers: [prov.p],
    charge,
    balance: async () => funds,
    house,
    margin: () => 0.25,
    maxCostPerHour: () => 2,
    topUpUrl: "https://c0mpute.com/checkout",
    now,
    log: () => {},
  });
  return { svc, prov, charges, house, advance: (ms: number) => (t += ms) };
}

const err = (p: Promise<unknown>) => p.then(() => null, (e: GpuRentalError) => [e.status, e.code]);

describe("pricing", () => {
  test("cost x (1 + margin), rounded up to the cent, no float overcharge", () => {
    expect(priceFor(0.2, 0.25)).toBe(0.25);
    expect(priceFor(1.12, 1)).toBe(2.24);
    expect(priceFor(0.0533, 0.25)).toBe(0.07);
    expect(priceFor(3.23, 0.25)).toBe(4.04);
  });
});

describe("gpu rentals", () => {
  test("lists offers at our price, never the provider cost", async () => {
    const { svc } = setup();
    const { offers, providers } = await svc.offers({});
    expect(offers).toHaveLength(1);
    expect(offers[0]!.price_usd_per_hour).toBe(0.25);
    expect(offers[0]).not.toHaveProperty("cost_usd_per_hour");
    expect(offers[0]!.rentable).toBe(true);
    expect(providers).toEqual([{ id: "fake", label: "Fake Cloud", rentable: true }]);
  });

  test("checks the account, key, image, hours and offer", async () => {
    const { svc } = setup();
    expect(await err(svc.create({ id: "u1", coinpay_sub: null }, { offer_id: "fake:101", ssh_key: KEY }))).toEqual([402, "no_account"]);
    expect(await err(svc.create(buyer, { offer_id: "fake:101", ssh_key: "nope" }))).toEqual([400, "bad_request"]);
    expect(await err(svc.create(buyer, { offer_id: "fake:101", ssh_key: KEY, image: "evil/miner" }))).toEqual([400, "bad_request"]);
    expect(await err(svc.create(buyer, { offer_id: "fake:101", ssh_key: KEY, hours: 9999 }))).toEqual([400, "bad_request"]);
    expect(await err(svc.create(buyer, { offer_id: "nope:1", ssh_key: KEY }))).toEqual([400, "bad_request"]);
    expect(await err(svc.create(buyer, { offer_id: "fake:999", ssh_key: KEY }))).toEqual([409, "offer_gone"]);
  });

  test("refuses with no balance, and an unconfigured provider", async () => {
    expect(await err(setup({ funds: 0.1 }).svc.create(buyer, { offer_id: "fake:101", ssh_key: KEY }))).toEqual([402, "insufficient_balance"]);
    const off = setup({ provider: fakeProvider({ configured: false }) });
    expect(await err(off.svc.create(buyer, { offer_id: "fake:101", ssh_key: KEY }))).toEqual([409, "provider_unavailable"]);
  });

  test("refuses when the house provider credit is low", async () => {
    const low = setup({ provider: fakeProvider({ funds: 3 }) });
    expect(await err(low.svc.create(buyer, { offer_id: "fake:101", ssh_key: KEY }))).toEqual([409, "no_capacity"]);
  });

  test("nothing charged while booting; hour 1 charged when up; then hourly; capped hours end it", async () => {
    const { svc, prov, charges, advance, house } = setup();
    const r = await svc.create(buyer, { offer_id: "fake:101", ssh_key: KEY, hours: 2 });
    expect(r.status).toBe("creating");
    await svc.tick();
    expect(charges).toHaveLength(0);

    prov.up("i1");
    await svc.tick();
    let v = await svc.get(buyer, r.id);
    expect(v.status).toBe("running");
    expect(v.connect).toBe("ssh -p 40022 root@1.2.3.4");
    expect(charges.map((c) => [c.idem_key, c.kind, c.cost_usd])).toEqual([[`gpu:${r.id}:h0`, "rent.gpu", 0.25]]);
    expect((await house.status()).spent_24h_usd).toBe(0.2);

    // A repeated tick charges nothing new.
    await svc.tick();
    expect(charges).toHaveLength(1);

    advance(HOUR_MS - 4 * 60_000);
    await svc.tick();
    v = await svc.get(buyer, r.id);
    expect(v.hours_paid).toBe(2);
    expect(v.charged_usd).toBe(0.5);

    // At the cap: no third hour; it ends when hour 2 does.
    advance(HOUR_MS);
    await svc.tick();
    expect(charges).toHaveLength(2);
    advance(5 * 60_000);
    await svc.tick();
    v = await svc.get(buyer, r.id);
    expect(v.status).toBe("expired");
    expect(prov.destroyed).toEqual(["i1"]);
  });

  test("a box that never comes up is deleted at no charge", async () => {
    const { svc, prov, charges, advance } = setup();
    const r = await svc.create(buyer, { offer_id: "fake:101", ssh_key: KEY });
    advance(BOOT_TIMEOUT_MS + 1);
    await svc.tick();
    const v = await svc.get(buyer, r.id);
    expect(v.status).toBe("failed");
    expect(charges).toHaveLength(0);
    expect(prov.destroyed).toEqual(["i1"]);
  });

  test("a provider that takes minutes to answer: the tick leaves the rental alone, and a stop meanwhile deletes the box", async () => {
    const s = setup();
    let answer = (_: string) => {};
    s.prov.p.create = () => new Promise<string>((r) => (answer = r));
    const slow = s.svc.create(buyer, { offer_id: "fake:101", ssh_key: KEY });
    await Bun.sleep(5);
    s.advance(CREATE_TIMEOUT_MS - 1_000);
    await s.svc.tick();
    expect((await s.svc.list(buyer))[0]!.status).toBe("creating");
    answer("slow1");
    expect((await slow).status).toBe("creating");
    expect(s.prov.destroyed).toEqual([]);

    const stopped = s.svc.create(buyer, { offer_id: "fake:101", ssh_key: KEY });
    await Bun.sleep(5);
    for (const r of await s.svc.list(buyer)) if (r.status === "creating") await s.svc.stop(buyer, r.id);
    answer("slow2");
    expect((await stopped).status).toBe("stopped");
    expect(s.prov.destroyed).toContain("slow2");
    expect(s.charges).toEqual([]);
  });

  test("a deposit provider is paid ahead after each renewed hour, and told which boxes are ours", async () => {
    const s = setup();
    const paid: unknown[] = [];
    const swept: string[][] = [];
    s.prov.p.extend = async (ref, cost) => void paid.push([ref, cost]);
    s.prov.p.sweep = async (refs) => void swept.push(refs);
    await s.svc.create(buyer, { offer_id: "fake:101", ssh_key: KEY });
    s.prov.up("i1");
    await s.svc.tick();
    expect(paid).toEqual([]);
    s.advance(HOUR_MS - 60_000);
    await s.svc.tick();
    expect(paid).toEqual([["i1", 0.2]]);
    expect(swept).toEqual([["i1"], ["i1"]]);
  });

  test("a balance that cannot pay hour 1 deletes the box", async () => {
    // $0.30 covers one $0.25 hour; two boxes boot together, so the second cannot be paid.
    const s = setup({ funds: 0.3 });
    const r = await s.svc.create(buyer, { offer_id: "fake:101", ssh_key: KEY });
    const r2 = await s.svc.create(buyer, { offer_id: "fake:101", ssh_key: KEY });
    s.prov.up("i1");
    s.prov.up("i2");
    await s.svc.tick();
    const views = await Promise.all([s.svc.get(buyer, r.id), s.svc.get(buyer, r2.id)]);
    expect(views.map((x) => x.status).sort()).toEqual(["failed", "running"]);
    expect(s.charges).toHaveLength(1);
  });

  test("the house daily cap: the paid hour runs, then the box ends", async () => {
    const { svc, prov, advance } = setup({ cap: 0.1, provider: fakeProvider({ cost: 0.05 }) });
    const r = await svc.create(buyer, { offer_id: "fake:101", ssh_key: KEY });
    prov.up("i1");
    await svc.tick();
    advance(HOUR_MS - 4 * 60_000);
    await svc.tick(); // hour 2 fits ($0.10)
    advance(HOUR_MS);
    await svc.tick(); // hour 3 is charged but the guard refuses its cost: ends after it
    const v = await svc.get(buyer, r.id);
    expect(v.hours_paid).toBe(3);
    expect(v.max_hours).toBe(3);
    expect(v.error).toContain("house daily GPU budget");
  });

  test("stop deletes the box at once; other people's rentals are invisible", async () => {
    const { svc, prov } = setup();
    const r = await svc.create(buyer, { offer_id: "fake:101", ssh_key: KEY });
    expect(await err(svc.get({ id: "u2", coinpay_sub: "x" }, r.id))).toEqual([404, "not_found"]);
    const v = await svc.stop(buyer, r.id);
    expect(v.status).toBe("stopped");
    expect(prov.destroyed).toEqual(["i1"]);
  });

  test("at most two live rentals", async () => {
    const { svc } = setup();
    await svc.create(buyer, { offer_id: "fake:101", ssh_key: KEY });
    await svc.create(buyer, { offer_id: "fake:101", ssh_key: KEY });
    expect(await err(svc.create(buyer, { offer_id: "fake:101", ssh_key: KEY }))).toEqual([429, "too_many"]);
  });
});

describe("offer mix", () => {
  test("a big cheap provider does not fill the list unless all=1 or it is named", async () => {
    const big = fakeProvider({ id: "big", cost: 0.05, count: 50 });
    const small = fakeProvider({ id: "small", cost: 1, count: 3 });
    const svc = createGpuService({
      store: createGpuRentalsStore(memSql()),
      providers: [big.p, small.p],
      charge: async () => ({ charged: true, balance_usd: 1 }),
      balance: async () => 1,
      house: createHouseSpend({ sql: memSql(), log: () => {} }),
      topUpUrl: "x",
      log: () => {},
    });
    const mixed = (await svc.offers({ limit: "10" })).offers.map((o) => o.provider);
    expect(mixed.filter((p) => p === "small")).toHaveLength(3);
    expect(mixed).toHaveLength(10);
    expect((await svc.offers({ limit: "10", all: "1" })).offers.every((o) => o.provider === "big")).toBe(true);
    expect((await svc.offers({ limit: "10", provider: "big" })).offers.every((o) => o.provider === "big")).toBe(true);
  });
});

describe("vast adapter", () => {
  test("offers: MB to GB, cap, cheapest first", () => {
    const rows = vastOfferRows({ offers: [{ id: 2, gpu_name: "RTX 4090", gpu_ram: 24564, dph_total: 0.4 }, { id: 1, gpu_name: "RTX 3060", gpu_ram: 12288, dph_total: 0.06 }, { id: 3, dph_total: 9 }] }, 1, 40);
    expect(rows.map((r) => [r.id, r.gpu_ram_gb])).toEqual([["vast:1", 12.3], ["vast:2", 24.6]]);
  });
  test("state", () => {
    expect(vastState({ instances: { actual_status: "running", intended_status: "running", ssh_host: "ssh4.vast.ai", ssh_port: 1234 } })).toMatchObject({ state: "running", ssh_port: 1234, ssh_user: "root" });
    expect(vastState({ instances: { actual_status: "exited", intended_status: "running" } }).state).toBe("dead");
    expect(vastState({ instances: { actual_status: "loading" } }).state).toBe("starting");
    expect(vastState(null).state).toBe("gone");
  });
  test("onstart adds only a valid key", () => {
    expect(onstartFor(KEY)).toContain(KEY);
    expect(() => onstartFor("x'; rm -rf /")).toThrow();
  });
});

describe("thunder adapter", () => {
  const pricing = { pricing: { a100xl_x1: 1.09, h100_x1: 3.2, l40_x1: 0.79, disk_gb: 0.0003 } };
  const status = { specs: { a100xl_x1: "available", h100_x1: "available", l40_x1: "unavailable" } };
  test("offers from the public rate card: available only, under the cap, disk included", () => {
    const rows = thunderOfferRows(pricing, status, { num_gpus: 1, min_gpu_ram_gb: 0, disk_gb: 40, max_cost_usd_per_hour: 2, limit: 10 });
    expect(rows.map((r) => [r.id, r.cost_usd_per_hour, r.disk_gb])).toEqual([["thunder:a100xl_x1", 1.12, 100]]);
  });
  test("state", () => {
    expect(thunderState({ status: "running", ip: "1.2.3.4", port: 2222 })).toMatchObject({ state: "running", ssh_port: 2222, ssh_user: "ubuntu" });
    expect(thunderState({ status: "running" }).state).toBe("starting");
    expect(thunderState({ status: "deleted" }).state).toBe("dead");
    expect(thunderState(null).state).toBe("gone");
  });
});
