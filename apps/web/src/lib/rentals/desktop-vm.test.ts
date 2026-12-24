import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { Sql } from "../chat/store";
import { createRentalsService, DESKTOP_FLAVORS, desktopFlavor, parseHostState, RentalError, vmUser, type Charger } from "./service";
import { createRentalsStore } from "./store";

// VM desktops (DIP 0049): the renter picks GNOME, KDE or Xfce and gets a VM of
// their own, as a normal user with passwordless sudo. Only a host that has that
// environment ready (KVM + the image) takes the order.

function memSql(): Sql {
  const db = new Database(":memory:");
  return {
    all: async (q, p = []) => db.query(q).all(...(p as never[])) as Record<string, unknown>[],
    run: async (q, p = []) => {
      db.query(q).run(...(p as never[]));
    },
  };
}

const PLAIN = "12D3KooWRBhwfeP2Y7TCx1SM6s8rWoXGvYUiYqfGNs6S1ujzBn7m"; // a host with no KVM: the container desktop only
const KVM = "12D3KooWKvmKvmKvmKvmKvmKvmKvmKvmKvmKvmKvmKvmKvmKv1"; // offers kde and xfce VMs
const CHEAPKVM = "12D3KooWCheapKvmCheapKvmCheapKvmCheapKvmCheapKvm1";
const buyer = { id: "u_94eca8e12d8c5d465430b610", coinpay_sub: "cp_sub_1", name: "Anthony" };

function setup() {
  let t = Date.parse("2026-12-05T00:00:00Z");
  const charge: Charger = async () => ({ charged: true, balance_usd: 100 });
  const svc = createRentalsService({
    store: createRentalsStore(memSql()),
    charge,
    balance: async () => 100,
    hosts: () => [PLAIN, KVM, CHEAPKVM],
    topUpUrl: "https://c0mpute.com/checkout",
    now: () => new Date(t),
  });
  const poll = (peer: string, o: { desktops?: string[]; rentals?: { id: string; status: string }[]; rate?: number } = {}) =>
    svc.hostPoll(peer, parseHostState({ ready: true, kinds: ["desktop"], free: 4, rentals: o.rentals ?? [], ...(o.desktops ? { desktops: o.desktops } : {}), ...(o.rate ? { rates: { desktop: o.rate } } : {}) })!);
  return { svc, poll, advance: (ms: number) => (t += ms) };
}

const err = async (p: Promise<unknown>) => p.then(() => null, (e: RentalError) => [e.status, e.code]);

describe("picking a desktop", () => {
  test("the field: a flavor, nothing for the container desktop, anything else refused", () => {
    expect(DESKTOP_FLAVORS).toEqual(["xfce", "kde", "gnome"]);
    expect(desktopFlavor("KDE")).toBe("kde");
    expect(desktopFlavor(undefined)).toBeNull();
    expect(desktopFlavor("")).toBeNull();
    expect(desktopFlavor("container")).toBeNull();
    expect(desktopFlavor("windows")).toBeUndefined();
    expect(desktopFlavor(7)).toBeUndefined();
  });

  test("the VM user is the account's username when the guest would accept it, else c0- and the account's tail", () => {
    expect(vmUser("Anthony", "u_1")).toBe("anthony");
    expect(vmUser("a.b d", "u_1")).toBe("abd");
    expect(vmUser("abc", "u_94eca8e12d8c5d465430b610")).toBe("c0-30b610");
    expect(vmUser("Admin", "u_94eca8e12d8c5d465430b610")).toBe("c0-30b610");
    expect(vmUser(null, "u_94eca8e12d8c5d465430b610")).toBe("c0-30b610");
    expect(vmUser("root", "u_94eca8e12d8c5d465430b610")).toBe("c0-30b610");
    expect(vmUser("9lives", "u_abcdef123456")).toBe("c0-123456");
    expect(vmUser("x".repeat(80), "u_1")).toHaveLength(32);
    expect(vmUser("", "")).toBe("c0");
  });

  test("a KDE order waits for a host that has KDE ready, runs there as the renter, and says so", async () => {
    const s = setup();
    await s.poll(PLAIN);
    await s.poll(KVM, { desktops: ["xfce", "kde"] });
    expect((await s.svc.desktopStatus(buyer)).desktops).toEqual(["xfce", "kde"]);
    const r = await s.svc.create(buyer, { kind: "desktop", desktop: "kde", minutes: 30 });
    const user = r.user;
    expect(r).toMatchObject({ desktop_env: "kde", vm: true, sudo: true, user: expect.stringMatching(/^c0[a-z0-9]{6}$/), status: "pending" });
    // The host with no VM desktops polls first and gets nothing.
    expect((await s.poll(PLAIN)).rentals).toEqual([]);
    const got = (await s.poll(KVM, { desktops: ["xfce", "kde"] })).rentals;
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ id: r.id, kind: "desktop", action: "run", desktop: "kde", user });
    expect(typeof got[0]!.password).toBe("string");
    await s.poll(KVM, { desktops: ["xfce", "kde"], rentals: [{ id: r.id, status: "running" }] });
    const up = await s.svc.get(buyer, r.id);
    expect(up.status).toBe("running");
    expect(up.connect).toContain("https://c0mpute.com/desktop#d=");
    expect(up.user).toBe(user);
  });

  test("no host has that desktop: refused at once with what is on offer, nothing queued", async () => {
    const s = setup();
    await s.poll(PLAIN);
    await s.poll(KVM, { desktops: ["xfce"] });
    const e = await s.svc.create(buyer, { kind: "desktop", desktop: "gnome" }).then(() => null, (x: RentalError) => x);
    expect(e).toBeInstanceOf(RentalError);
    expect([e!.status, e!.code]).toEqual([409, "no_host"]);
    expect(e!.extra).toMatchObject({ desktops: ["xfce"] });
    expect(await s.svc.list(buyer)).toEqual([]);
    // A host that stopped polling does not count.
    s.advance(10 * 60_000);
    expect(await err(s.svc.create(buyer, { kind: "desktop", desktop: "xfce" }))).toEqual([409, "no_host"]);
  });

  test("an order with no desktop named is the container desktop, on any host, exactly as before", async () => {
    const s = setup();
    await s.poll(KVM, { desktops: ["kde"] });
    const r = await s.svc.create(buyer, { kind: "desktop" });
    expect(r).toMatchObject({ desktop_env: "xfce", vm: false, sudo: false, user: "c0" });
    const got = (await s.poll(PLAIN)).rentals;
    expect(got).toHaveLength(1);
    expect(got[0]).not.toHaveProperty("desktop");
    expect(got[0]).not.toHaveProperty("user");
  });

  test("a cheaper host without that desktop does not hold the order back; a cheaper one with it wins", async () => {
    const s = setup();
    await s.poll(PLAIN, { rate: 0.01 });
    await s.poll(KVM, { desktops: ["kde"], rate: 0.06 });
    const a = await s.svc.create(buyer, { kind: "desktop", desktop: "kde" });
    expect((await s.poll(KVM, { desktops: ["kde"], rate: 0.06 })).rentals.map((x) => x.id)).toEqual([a.id]);
    await s.poll(CHEAPKVM, { desktops: ["kde"], rate: 0.03 });
    const b = await s.svc.create({ ...buyer, id: "u_2" }, { kind: "desktop", desktop: "kde" });
    expect((await s.poll(KVM, { desktops: ["kde"], rate: 0.06 })).rentals.map((x) => x.id)).not.toContain(b.id);
    expect((await s.poll(CHEAPKVM, { desktops: ["kde"], rate: 0.03 })).rentals.map((x) => x.id)).toEqual([b.id]);
  });

  test("a desktop environment on anything but a desktop, or an unknown one, is a bad request", async () => {
    const s = setup();
    await s.poll(KVM, { desktops: ["kde"] });
    expect(await err(s.svc.create(buyer, { kind: "browser", minutes: 30, desktop: "kde" }))).toEqual([400, "bad_request"]);
    expect(await err(s.svc.create(buyer, { kind: "desktop", desktop: "windows" }))).toEqual([400, "bad_request"]);
  });

  test("a host's report keeps only the environments we know", () => {
    expect(parseHostState({ ready: true, kinds: ["desktop"], free: 1, rentals: [], desktops: ["kde", "windows", 7, "gnome"] })!.desktops).toEqual(["kde", "gnome"]);
    expect(parseHostState({ ready: true, kinds: ["desktop"], free: 1, rentals: [] })!.desktops).toEqual([]);
  });
});
