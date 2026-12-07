import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { Sql } from "../chat/store";
import { accessToken } from "./desktop";
import {
  createRentalsService,
  DESKTOP_BLOCK_MINUTES,
  DESKTOP_DEFAULT_USD_PER_HOUR,
  DESKTOP_MATCH_MS,
  desktopBlockUsd,
  desktopHostFor,
  hostDirect,
  desktopMinutes,
  parseHostState,
  RentalError,
  type Charger,
} from "./service";
import { createRentalsStore, type RentHost } from "./store";

// Rent-a-desktop (DIP 0048): 120 free minutes a day, then billed by the 5 minutes at the
// host's hourly rate, and matched to the cheapest ready host at or under the renter's price.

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
const HOST = "12D3KooWRBhwfeP2Y7TCx1SM6s8rWoXGvYUiYqfGNs6S1ujzBn7m";
const CHEAP = "12D3KooWCheapCheapCheapCheapCheapCheapCheapCheapCh1";
const MIN = 60_000;
const DAY = 86_400_000;
const buyer = { id: "u1", coinpay_sub: "cp_sub_1" };
const guest = { id: "g1", coinpay_sub: null };

function setup(opts: { balance?: number | null; fundsFor?: number; admin?: boolean; free?: number } = {}) {
  let t = Date.parse("2026-12-01T00:00:00Z");
  const charges: { subject: string; idem_key: string; kind: string; cost_usd: number; meta?: Record<string, unknown> }[] = [];
  const seen = new Set<string>();
  let funds = opts.fundsFor ?? 1_000;
  const charge: Charger = async (subject, body) => {
    if (seen.has(body.idem_key)) return { charged: true, balance_usd: funds };
    if (funds < body.cost_usd) return { charged: false, reason: "insufficient_balance", balance_usd: funds };
    seen.add(body.idem_key);
    funds -= body.cost_usd;
    charges.push({ subject, ...body });
    return { charged: true, balance_usd: funds };
  };
  const svc = createRentalsService({
    store: createRentalsStore(memSql()),
    charge,
    balance: async () => (opts.balance === undefined ? 100 : opts.balance),
    hosts: () => [HOST, CHEAP],
    isAdmin: async () => opts.admin === true,
    desktopFreeMinutes: opts.free === undefined ? undefined : () => opts.free!,
    topUpUrl: "https://c0mpute.com/checkout",
    now: () => new Date(t),
  });
  const poll = (peer: string, rentals: { id: string; status: string }[] = [], rate?: number) =>
    svc.hostPoll(peer, parseHostState({ ready: true, kinds: ["shell", "desktop"], free: 4, rentals, ...(rate === undefined ? {} : { rates: { desktop: rate } }) })!);
  /** Bring a new desktop up on `peer` and return its id. */
  const up = async (who: { id: string; coinpay_sub: string | null; ip_bucket?: string }, body: Record<string, unknown>, peer = HOST, rate?: number) => {
    const r = await svc.create(who, { kind: "desktop", ...body });
    expect((await poll(peer, [], rate)).rentals.map((x) => x.id)).toContain(r.id);
    await poll(peer, [{ id: r.id, status: "running" }], rate);
    return r.id;
  };
  /** Run a desktop for `minutes`, the host polling every 4 minutes. */
  const run = async (id: string, minutes: number, peer = HOST, rate?: number) => {
    for (let m = 0; m < minutes; m += 4) {
      t += 4 * MIN;
      await poll(peer, [{ id, status: "running" }], rate);
    }
  };
  return { svc, charges, poll, up, run, advance: (ms: number) => (t += ms), now: () => t };
}

const err = async (p: Promise<unknown>) => p.then(() => null, (e: RentalError) => [e.status, e.code]);

describe("rent-a-desktop: free minutes, then metered", () => {
  test("starts on free minutes with no CoinPay account and no balance, and charges nothing", async () => {
    const { svc, charges, up } = setup({ balance: null });
    const id = await up(guest, {});
    const r = await svc.get(guest, id);
    expect(r).toMatchObject({ kind: "desktop", status: "running", charged_usd: 0, minutes_cap: 120, minutes_used: DESKTOP_BLOCK_MINUTES, free_minutes_used: DESKTOP_BLOCK_MINUTES, usd_per_hour: DESKTOP_DEFAULT_USD_PER_HOUR });
    expect(r.free_minutes_today_left).toBe(115);
    expect(charges).toHaveLength(0);
    // The renter still gets the c0mpute.com/desktop link and what `rent connect` needs.
    expect(r.password).toMatch(/^[A-Za-z0-9_-]{16}$/);
    expect(r.connect).toMatch(/^https:\/\/c0mpute\.com\/desktop#d=[A-Za-z0-9_-]+$/);
    expect(r.desktop).toMatchObject({ host: HOST, token: accessToken(id, r.password!) });
    expect(accessToken("rent_abc12345", "pw")).toBe(createHash("sha256").update("c0mpute-desktop-access:rent_abc12345:pw").digest("hex"));
  });

  test("the first 120 minutes of the day are free, then each 5 minutes is one charge at the host's rate", async () => {
    const { svc, charges, up, run } = setup();
    const id = await up(buyer, { minutes: 180 });
    // 112 minutes in: every block so far was free.
    await run(id, 112);
    expect(charges).toHaveLength(0);
    expect(await svc.get(buyer, id)).toMatchObject({ status: "running", charged_usd: 0 });
    // Past the 120th minute the blocks are paid.
    await run(id, 20);
    const r = await svc.get(buyer, id);
    expect(r.status).toBe("running");
    expect(charges.length).toBeGreaterThanOrEqual(2);
    for (const c of charges) {
      expect(c).toMatchObject({ subject: "cp_sub_1", kind: "rent.desktop", cost_usd: desktopBlockUsd(DESKTOP_DEFAULT_USD_PER_HOUR) });
      expect(c.idem_key).toMatch(new RegExp(`^desk:${id}:b\\d+$`));
    }
    expect(new Set(charges.map((c) => c.idem_key)).size).toBe(charges.length);
    expect(r.charged_usd).toBeCloseTo(charges.length * desktopBlockUsd(DESKTOP_DEFAULT_USD_PER_HOUR), 6);
    expect(r.free_minutes_used).toBe(120);
  });

  test("a desktop ends at its minute cap without a charge when the cap is inside the free minutes", async () => {
    const { svc, charges, up, run, poll } = setup({ balance: null });
    const id = await up(guest, { minutes: 30 });
    await run(id, 40);
    await poll(HOST, [{ id, status: "stopped" }]);
    const r = await svc.get(guest, id);
    expect(["expired", "stopped"]).toContain(r.status);
    expect(r.minutes_used).toBe(30);
    expect(charges).toHaveLength(0);
  });

  test("with no account or no balance it is stopped with a note when the free minutes run out", async () => {
    const a = setup({ balance: null });
    const id = await a.up(guest, { minutes: 240 });
    await a.run(id, 124);
    const r = await a.svc.get(guest, id);
    expect(r.status).toBe("stopping");
    expect(r.error).toContain("free minutes used up");
    expect(r.error).toContain("https://c0mpute.com/checkout");
    expect(a.charges).toHaveLength(0);

    const b = setup({ fundsFor: 0 });
    const id2 = await b.up(buyer, { minutes: 240 });
    await b.run(id2, 124);
    expect(await b.svc.get(buyer, id2)).toMatchObject({ status: "stopping", charged_usd: 0 });
  });

  test("once the free minutes are gone a new desktop needs an account and a balance", async () => {
    const { svc, up, run } = setup({ balance: null });
    const id = await up(guest, { minutes: 120 });
    await run(id, 120);
    expect(await err(svc.create(guest, { kind: "desktop" }))).toEqual([402, "no_account"]);
    const poor = setup({ balance: 0 });
    const id2 = await poor.up(buyer, { minutes: 120 });
    await poor.run(id2, 120);
    expect(await err(poor.svc.create(buyer, { kind: "desktop" }))).toEqual([402, "insufficient_balance"]);
  });

  test("the allowance is also counted per IP bucket, so a second account on it gets no more", async () => {
    const { svc, up, run } = setup({ balance: null });
    const first = { id: "a1", coinpay_sub: null, ip_bucket: "203.0.113.7" };
    const second = { id: "a2", coinpay_sub: null, ip_bucket: "203.0.113.7" };
    const elsewhere = { id: "a3", coinpay_sub: null, ip_bucket: "198.51.100.9" };
    const id = await up(first, { minutes: 120 });
    await run(id, 120);
    expect(await err(svc.create(second, { kind: "desktop" }))).toEqual([402, "no_account"]);
    expect((await svc.desktopStatus(second)).free_minutes_today_left).toBe(0);
    expect((await svc.desktopStatus(elsewhere)).free_minutes_today_left).toBe(120);
  });

  test("the allowance comes back on the next UTC day", async () => {
    const { svc, up, run, advance } = setup({ balance: null });
    const id = await up(guest, { minutes: 120 });
    await run(id, 120);
    expect((await svc.desktopStatus(guest)).free_minutes_today_left).toBe(0);
    advance(DAY);
    expect((await svc.desktopStatus(guest)).free_minutes_today_left).toBe(120);
  });

  test("the free tier can be turned off", async () => {
    const { svc, charges, up } = setup({ free: 0 });
    expect(await err(svc.create(guest, { kind: "desktop" }))).toEqual([402, "no_account"]);
    await up(buyer, {});
    expect(charges).toHaveLength(1);
  });

  test("our own accounts are free and use none of the allowance", async () => {
    const { svc, charges, up, run } = setup({ admin: true });
    const id = await up(buyer, { minutes: 180 });
    await run(id, 60);
    expect(charges).toHaveLength(0);
    expect((await svc.desktopStatus(buyer)).free_minutes_today_left).toBe(120);
    expect(await svc.get(buyer, id)).toMatchObject({ status: "running", free_minutes_used: 0 });
  });

  test("an older client's days is read as a cap in minutes, and bad caps are refused", async () => {
    const { svc } = setup();
    expect(await svc.create(buyer, { kind: "desktop", days: 2 })).toMatchObject({ kind: "desktop", minutes_cap: 2880 });
    expect(await err(svc.create(buyer, { kind: "desktop", minutes: 3 }))).toEqual([400, "bad_request"]);
    expect(await err(svc.create(buyer, { kind: "desktop", max_usd_per_hour: 0 }))).toEqual([400, "bad_request"]);
    expect(await err(svc.create(buyer, { kind: "desktop", max_usd_per_hour: 500 }))).toEqual([400, "bad_request"]);
    expect(desktopMinutes(7)).toBe(10);
    expect(desktopMinutes(4)).toBeNull();
  });

  test("a shell is still $5 a day, charged when it comes up", async () => {
    const { svc, charges, poll } = setup();
    const r = await svc.create(buyer, { kind: "shell", days: 2, ssh_key: KEY });
    await poll(HOST);
    await svc.hostPoll(HOST, parseHostState({ ready: true, kinds: ["shell", "desktop"], free: 3, rentals: [{ id: r.id, status: "running", address: "203.0.113.9:28000" }] })!);
    expect(charges.map((c) => [c.kind, c.cost_usd])).toEqual([["rent.shell", 10]]);
  });
});

describe("rent-a-desktop: the cheapest ready host at or under the price", () => {
  test("the cheaper host gets the order whichever polls first, and its rate is the price", async () => {
    for (const cheapFirst of [true, false]) {
      const { svc, poll, charges, run } = setup({ free: 0 });
      // Both hosts are known before the order exists.
      await poll(HOST, [], 0.2);
      await poll(CHEAP, [], 0.1);
      const r = await svc.create(buyer, { kind: "desktop", minutes: 60 });
      if (!cheapFirst) expect((await poll(HOST, [], 0.2)).rentals).toHaveLength(0);
      expect((await poll(CHEAP, [], 0.1)).rentals.map((x) => x.id)).toEqual([r.id]);
      expect((await poll(HOST, [], 0.2)).rentals).toHaveLength(0);
      await poll(CHEAP, [{ id: r.id, status: "running" }], 0.1);
      await run(r.id, 8, CHEAP, 0.1);
      expect(await svc.get(buyer, r.id)).toMatchObject({ status: "running", usd_per_hour: 0.1 });
      expect(charges.every((c) => c.cost_usd === desktopBlockUsd(0.1))).toBe(true);
      expect(charges.length).toBeGreaterThan(0);
    }
  });

  test("a host over the renter's price never gets the order, and the order says why when it times out", async () => {
    const { svc, poll, advance } = setup();
    await poll(HOST, [], 0.2);
    await poll(CHEAP, [], 0.1);
    const r = await svc.create(buyer, { kind: "desktop", max_usd_per_hour: 0.05 });
    expect((await poll(HOST, [], 0.2)).rentals).toHaveLength(0);
    expect((await poll(CHEAP, [], 0.1)).rentals).toHaveLength(0);
    advance(DESKTOP_MATCH_MS + 1_000);
    expect((await poll(HOST, [], 0.2)).rentals).toHaveLength(0);
    advance(31 * MIN);
    await poll(HOST, [], 0.2);
    await poll(CHEAP, [], 0.1);
    const end = await svc.get(buyer, r.id);
    expect(end.status).toBe("failed");
    expect(end.error).toContain("at or under your price");
  });

  test("an order that has waited goes to any host under the price, so a cheap host that left cannot starve it", async () => {
    const { svc, poll, advance } = setup();
    await poll(CHEAP, [], 0.1);
    await poll(HOST, [], 0.2);
    const r = await svc.create(buyer, { kind: "desktop" });
    expect((await poll(HOST, [], 0.2)).rentals).toHaveLength(0);
    advance(DESKTOP_MATCH_MS + 1_000);
    expect((await poll(HOST, [], 0.2)).rentals.map((x) => x.id)).toEqual([r.id]);
    await poll(HOST, [{ id: r.id, status: "running" }], 0.2);
    expect(await svc.get(buyer, r.id)).toMatchObject({ status: "running", usd_per_hour: 0.2 });
  });

  test("desktopHostFor: the rule on its own", () => {
    const now = Date.parse("2026-12-01T00:10:00Z");
    const order = { created_at: new Date(now - 10_000).toISOString(), max_usd_per_hour: 0.2 };
    const host = (peer: string, rate: number | null, over: Partial<RentHost> = {}): RentHost => ({ peer, ready: true, kinds: ["desktop"], free: 1, mac_free: 0, seen_at: new Date(now - 20_000).toISOString(), desktop_usd_per_hour: rate, ...over });
    const me = { peer: "me", rate: 0.2 };
    expect(desktopHostFor(order, me, [], now)).toBe(true);
    expect(desktopHostFor(order, me, [host("b", 0.1)], now)).toBe(false);
    // Equal rate, a full host, a stale host, a host without desktops, and one that is not ready do not outbid.
    expect(desktopHostFor(order, me, [host("b", 0.2)], now)).toBe(true);
    expect(desktopHostFor(order, me, [host("b", null)], now)).toBe(true);
    expect(desktopHostFor(order, me, [host("b", 0.1, { free: 0 })], now)).toBe(true);
    expect(desktopHostFor(order, me, [host("b", 0.1, { seen_at: new Date(now - DESKTOP_MATCH_MS - 1).toISOString() })], now)).toBe(true);
    expect(desktopHostFor(order, me, [host("b", 0.1, { kinds: ["shell"] })], now)).toBe(true);
    expect(desktopHostFor(order, me, [host("b", 0.1, { ready: false })], now)).toBe(true);
    // Over the renter's price: never, however long the order waits.
    expect(desktopHostFor({ ...order, max_usd_per_hour: 0.1 }, me, [], now)).toBe(false);
    expect(desktopHostFor({ created_at: new Date(now - DAY).toISOString(), max_usd_per_hour: 0.1 }, me, [], now)).toBe(false);
    // Waited past the window: a cheaper host no longer blocks.
    expect(desktopHostFor({ ...order, created_at: new Date(now - DESKTOP_MATCH_MS - 1).toISOString() }, me, [host("b", 0.1)], now)).toBe(true);
  });

  test("desktopHostFor: a host peers can dial directly beats a relayed one (issue #799)", () => {
    const now = Date.parse("2026-12-01T00:10:00Z");
    const order = { created_at: new Date(now - 10_000).toISOString(), max_usd_per_hour: 0.2 };
    const host = (peer: string, rate: number | null, over: Partial<RentHost> = {}): RentHost => ({ peer, ready: true, kinds: ["desktop"], free: 1, mac_free: 0, seen_at: new Date(now - 20_000).toISOString(), desktop_usd_per_hour: rate, ...over });
    // A cheap relayed home host yields to a dearer direct one within the renter's price.
    expect(desktopHostFor(order, { peer: "home", rate: 0.06, direct: false }, [host("dc", 0.2, { direct: true })], now)).toBe(false);
    expect(desktopHostFor(order, { peer: "home", rate: 0.06, direct: null }, [host("dc", 0.2, { direct: true })], now)).toBe(false);
    expect(desktopHostFor(order, { peer: "dc", rate: 0.2, direct: true }, [host("home", 0.06, { direct: false })], now)).toBe(true);
    expect(desktopHostFor(order, { peer: "dc", rate: 0.2, direct: true }, [host("home", 0.06)], now)).toBe(true);
    // Never past the renter's price, however reachable.
    expect(desktopHostFor(order, { peer: "home", rate: 0.06, direct: false }, [host("dc", 0.3, { direct: true })], now)).toBe(true);
    // Same reachability: the cheaper host still wins.
    expect(desktopHostFor(order, { peer: "a", rate: 0.2, direct: true }, [host("b", 0.1, { direct: true })], now)).toBe(false);
    expect(desktopHostFor(order, { peer: "a", rate: 0.2, direct: false }, [host("b", 0.1, { direct: null })], now)).toBe(false);
    // A direct host that is full or stale does not block, and after the window anyone may take it.
    expect(desktopHostFor(order, { peer: "home", rate: 0.06, direct: false }, [host("dc", 0.2, { direct: true, free: 0 })], now)).toBe(true);
    expect(desktopHostFor({ ...order, created_at: new Date(now - DESKTOP_MATCH_MS - 1).toISOString() }, { peer: "home", rate: 0.06, direct: false }, [host("dc", 0.2, { direct: true })], now)).toBe(true);
  });

  test("hostDirect: the node's word, else a declared public address, else unknown", () => {
    expect(hostDirect({ direct: true, host: null })).toBe(true);
    expect(hostDirect({ direct: false, host: "203.0.113.9" })).toBe(false);
    expect(hostDirect({ direct: null, host: "203.0.113.9" })).toBe(true);
    expect(hostDirect({ host: null })).toBe(null);
    expect(parseHostState({ ready: true, kinds: [], free: 1, rentals: [], direct: false })!.direct).toBe(false);
    expect(parseHostState({ ready: true, kinds: [], free: 1, rentals: [], direct: "yes" })!.direct).toBe(null);
  });

  test("a relayed host polling first does not get a desktop a direct host can take", async () => {
    const { svc } = setup();
    const pollAs = (peer: string, rate: number, direct: boolean, rentals: { id: string; status: string }[] = []) =>
      svc.hostPoll(peer, parseHostState({ ready: true, kinds: ["shell", "desktop"], free: 2, rentals, rates: { desktop: rate }, direct })!);
    await pollAs(HOST, 0.2, true);
    const r = await svc.create(buyer, { kind: "desktop" });
    expect((await pollAs(CHEAP, 0.06, false)).rentals).toHaveLength(0);
    expect((await pollAs(HOST, 0.2, true)).rentals.map((x) => x.id)).toEqual([r.id]);
  });
});

describe("house hosts: a node linked to one of our accounts needs no list entry", () => {
  const LINKED = "12D3KooWLinkedLinkedLinkedLinkedLinkedLinkedLinke1";
  const STRANGER = "12D3KooWStrangerStrangerStrangerStrangerStrangerSt1";
  function house() {
    let t = Date.parse("2026-12-01T00:00:00Z");
    const svc = createRentalsService({
      store: createRentalsStore(memSql()),
      charge: async () => ({ charged: true, balance_usd: 100 }),
      balance: async () => 100,
      hosts: () => [HOST],
      houseOwned: async (peer) => peer === LINKED,
      topUpUrl: "https://c0mpute.com/checkout",
      now: () => new Date(t),
    });
    const poll = (peer: string, rentals: { id: string; status: string }[] = [], rate?: number) =>
      svc.hostPoll(peer, parseHostState({ ready: true, kinds: ["desktop"], free: 2, rentals, ...(rate === undefined ? {} : { rates: { desktop: rate } }) })!);
    return { svc, poll, advance: (ms: number) => (t += ms) };
  }

  test("it is accepted, takes a desktop and counts in the price match; an unlinked node is refused", async () => {
    const { svc, poll } = house();
    await expect(poll(STRANGER)).rejects.toThrow();
    // Both are known; the linked node is cheaper, so the listed host must leave the order to it.
    await poll(HOST, [], 0.2);
    await poll(LINKED, [], 0.06);
    const r = await svc.create(buyer, { kind: "desktop" });
    expect((await poll(HOST, [], 0.2)).rentals).toHaveLength(0);
    expect((await poll(LINKED, [], 0.06)).rentals.map((x) => x.id)).toEqual([r.id]);
    await poll(LINKED, [{ id: r.id, status: "running" }], 0.06);
    expect(await svc.get(buyer, r.id)).toMatchObject({ status: "running", usd_per_hour: 0.06 });
    expect((await svc.desktopStatus(buyer)).usd_per_hour).toBe(0.06);
  });
});
