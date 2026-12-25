import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { Sql } from "../chat/store";
import { accessToken } from "./desktop";
import { enabledSlugs, parsePrefs, readPrefs } from "./extensions";
import { RENTAL_TOOLS, rentalTool } from "./mcp";
import { chunks, createRentalsService, macPriceUsdPerDay, parseHosts, parseHostState, RentalError, rentalUser, validNotifyEmail, validSshKey, type Charger } from "./service";
import { createRentalsStore } from "./store";
import { renderRentalMail, rentalMailLines } from "./mail";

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
const DAY = 86_400_000;
const buyer = { id: "u1", coinpay_sub: "cp_sub_1" };

const PEER = "12D3KooWPeerMacPeerMacPeerMacPeerMacPeerMacPeerMac1";

function setup(opts: { balance?: number | null; fundsFor?: number; admin?: boolean; macLeasing?: boolean; macCost?: string; linked?: Record<string, string> } = {}) {
  const mails: { id: string; to: string | null; user: string; password?: string; connect?: string }[] = [];
  let t = Date.parse("2026-12-01T00:00:00Z");
  const charges: { subject: string; idem_key: string; kind: string; cost_usd: number; provider?: string; meta?: Record<string, unknown> }[] = [];
  const seen = new Set<string>();
  let funds = opts.fundsFor ?? 1_000;
  const charge: Charger = async (subject, body) => {
    // Idempotent per key, like Infernet.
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
    hosts: () => [HOST],
    isAdmin: async () => opts.admin === true,
    macLeasing: () => opts.macLeasing === true,
    macHostUsdPerDay: () => opts.macCost,
    peerOwner: async (peer) => opts.linked?.[peer] ?? null,
    topUpUrl: "https://c0mpute.com/checkout",
    now: () => new Date(t),
    notifyRunning: async (r, v) => {
      mails.push({ id: r.id, to: r.notify_email, user: v.user, password: v.password ?? undefined, connect: v.connect ?? undefined });
    },
  });
  return { svc, charges, mails, advance: (ms: number) => (t += ms), now: () => t };
}

describe("rentals", () => {
  test("checks the buyer, the kind, the days and the key", async () => {
    const { svc } = setup();
    const err = async (p: Promise<unknown>) => p.then(() => null, (e: RentalError) => [e.status, e.code]);
    expect(await err(svc.create({ id: "u2", coinpay_sub: null }, { kind: "shell", ssh_key: KEY }))).toEqual([402, "no_account"]);
    expect(await err(svc.create(buyer, { kind: "vps" }))).toEqual([400, "bad_request"]);
    expect(await err(svc.create(buyer, { kind: "shell", days: 31, ssh_key: KEY }))).toEqual([400, "bad_request"]);
    expect(await err(svc.create(buyer, { kind: "shell", days: 1.5, ssh_key: KEY }))).toEqual([400, "bad_request"]);
    expect(await err(svc.create(buyer, { kind: "shell", ssh_key: "not a key" }))).toEqual([400, "bad_request"]);
    const poor = setup({ balance: 2 });
    expect(await err(poor.svc.create(buyer, { kind: "shell", ssh_key: KEY }))).toEqual([402, "insufficient_balance"]);
    expect(validSshKey(KEY)).toBe(true);
    expect(validSshKey(`${KEY}\nssh-rsa AAAA`)).toBe(false);
    expect(chunks(25)).toEqual([10, 10, 5]);
    expect(chunks(1)).toEqual([1]);
    expect(parseHosts(`${HOST}, junk, ,`)).toEqual([HOST]);
  });

  // A shell: desktops are metered since DIP 0048 (desktop.test.ts has the desktop link checks that were here).
  test("nothing is charged until the host reports the box running; then $5/day in chunks", async () => {
    const { svc, charges, advance, now } = setup();
    const r = await svc.create(buyer, { kind: "shell", days: 12, ssh_key: KEY });
    expect(r.status).toBe("pending");
    // A non-host is refused.
    await expect(svc.hostPoll("12D3KooWNotAHostNotAHostNotAHostNotAHostNotAHost1", parseHostState({ ready: true, kinds: ["shell"], free: 4, rentals: [] })!)).rejects.toThrow();
    // The host takes it.
    const first = await svc.hostPoll(HOST, parseHostState({ ready: true, kinds: ["shell", "desktop"], free: 4, rentals: [] })!);
    expect(first.rentals).toHaveLength(1);
    expect(first.rentals[0]).toMatchObject({ id: r.id, kind: "shell", action: "run", ssh_key: KEY });
    expect(charges).toHaveLength(0);
    expect((await svc.get(buyer, r.id)).status).toBe("starting");
    // It reports running: charged 10 + 2 days, clock starts now.
    advance(60_000);
    const report = { ready: true, kinds: ["shell", "desktop"], free: 3, rentals: [{ id: r.id, status: "running", address: "203.0.113.9:28000" }] };
    const second = await svc.hostPoll(HOST, parseHostState(report)!);
    expect(charges.map((c) => [c.kind, c.cost_usd, c.idem_key])).toEqual([
      ["rent.shell", 50, `rent:${r.id}:start:0`],
      ["rent.shell", 10, `rent:${r.id}:start:1`],
    ]);
    const up = await svc.get(buyer, r.id);
    expect(up).toMatchObject({ status: "running", days_paid: 12, charged_usd: 60, user: "c0", price_usd_per_day: 5, connect: "ssh -p 28000 c0@203.0.113.9" });
    expect(Date.parse(up.expires_at!)).toBe(now() + 12 * DAY);
    expect(second.rentals[0]!.expires).toBe(Math.floor((now() + 12 * DAY) / 1000));
    // The same report again charges nothing more.
    await svc.hostPoll(HOST, parseHostState(report)!);
    expect(charges).toHaveLength(2);
  });

  test("a W3BS OS box: an SSH box at $1/day, charged as rent.w3bs", async () => {
    const { svc, charges } = setup();
    const err = async (p: Promise<unknown>) => p.then(() => null, (e: RentalError) => [e.status, e.code]);
    expect(await err(svc.create(buyer, { kind: "w3bs" }))).toEqual([400, "bad_request"]);
    expect(await err(svc.create(buyer, { kind: "w3bs", ssh_key: "not a key" }))).toEqual([400, "bad_request"]);
    // One day's price is enough balance: $1, where a shell needs $5.
    const poor = setup({ balance: 2 });
    expect((await poor.svc.create(buyer, { kind: "w3bs", ssh_key: KEY })).price_usd_per_day).toBe(1);
    expect(await err(poor.svc.create(buyer, { kind: "shell", ssh_key: KEY }))).toEqual([402, "insufficient_balance"]);
    const r = await svc.create(buyer, { kind: "w3bs", days: 12, ssh_key: KEY });
    expect(r).toMatchObject({ kind: "w3bs", status: "pending", price_usd_per_day: 1 });
    expect(r.password).toBeUndefined();
    // A host that does not offer w3bs (old node, or the image is not pulled) never gets it.
    expect((await svc.hostPoll(HOST, parseHostState({ ready: true, kinds: ["shell", "desktop"], free: 4, rentals: [] })!)).rentals).toHaveLength(0);
    const first = await svc.hostPoll(HOST, parseHostState({ ready: true, kinds: ["shell", "desktop", "w3bs"], free: 4, rentals: [] })!);
    expect(first.rentals[0]).toMatchObject({ id: r.id, kind: "w3bs", action: "run", ssh_key: KEY });
    // An older node (no ssh_net) gets no secret: it cannot admit SSH over the c0mpute network (shell.test.ts).
    expect(first.rentals[0]!.password).toBeUndefined();
    await svc.hostPoll(HOST, parseHostState({ ready: true, kinds: ["w3bs"], free: 3, rentals: [{ id: r.id, status: "running", address: "203.0.113.9:28004" }] })!);
    expect(charges.map((c) => [c.kind, c.cost_usd, c.idem_key])).toEqual([
      ["rent.w3bs", 10, `rent:${r.id}:start:0`],
      ["rent.w3bs", 2, `rent:${r.id}:start:1`],
    ]);
    expect(await svc.get(buyer, r.id)).toMatchObject({ status: "running", days_paid: 12, charged_usd: 12, connect: "ssh -p 28004 c0@203.0.113.9" });
    await svc.extend(buyer, r.id, { days: 3 });
    expect(charges.at(-1)).toMatchObject({ kind: "rent.w3bs", cost_usd: 3 });
  });

  test("a box that never starts or fails costs nothing; a short balance buys fewer days", async () => {
    const a = setup();
    const r1 = await a.svc.create(buyer, { kind: "shell", ssh_key: KEY });
    await a.svc.hostPoll(HOST, parseHostState({ ready: true, kinds: ["shell"], free: 4, rentals: [] })!);
    await a.svc.hostPoll(HOST, parseHostState({ ready: true, kinds: ["shell"], free: 4, rentals: [{ id: r1.id, status: "failed", error: "no free port" }] })!);
    expect(await a.svc.get(buyer, r1.id)).toMatchObject({ status: "failed", charged_usd: 0 });
    const r2 = await a.svc.create(buyer, { kind: "shell", ssh_key: KEY });
    await a.svc.hostPoll(HOST, parseHostState({ ready: true, kinds: ["shell"], free: 4, rentals: [] })!);
    a.advance(16 * 60_000);
    await a.svc.hostPoll(HOST, parseHostState({ ready: true, kinds: ["shell"], free: 4, rentals: [] })!);
    expect((await a.svc.get(buyer, r2.id)).status).toBe("failed");
    expect(a.charges).toHaveLength(0);
    // Funds for 10 days only: a 15-day rental runs 10.
    const b = setup({ fundsFor: 50 });
    const r3 = await b.svc.create(buyer, { kind: "shell", days: 15, ssh_key: KEY });
    await b.svc.hostPoll(HOST, parseHostState({ ready: true, kinds: ["shell"], free: 4, rentals: [] })!);
    await b.svc.hostPoll(HOST, parseHostState({ ready: true, kinds: ["shell"], free: 4, rentals: [{ id: r3.id, status: "running", address: "203.0.113.9:28000" }] })!);
    expect(await b.svc.get(buyer, r3.id)).toMatchObject({ status: "running", days_paid: 10, charged_usd: 50, connect: "ssh -p 28000 c0@203.0.113.9" });
    // Not even one day: failed, and the host is told to stop it (no longer listed).
    const c = setup({ fundsFor: 0 });
    const r4 = await c.svc.create(buyer, { kind: "shell", ssh_key: KEY });
    await c.svc.hostPoll(HOST, parseHostState({ ready: true, kinds: ["shell"], free: 4, rentals: [] })!);
    const after = await c.svc.hostPoll(HOST, parseHostState({ ready: true, kinds: ["shell"], free: 4, rentals: [{ id: r4.id, status: "running", address: "203.0.113.9:28000" }] })!);
    expect((await c.svc.get(buyer, r4.id)).status).toBe("failed");
    expect(after.rentals.find((x) => x.id === r4.id)).toBeUndefined();
  });

  test("extend, stop and expiry", async () => {
    const { svc, charges, advance } = setup();
    const r = await svc.create(buyer, { kind: "shell", days: 1, ssh_key: KEY });
    await svc.hostPoll(HOST, parseHostState({ ready: true, kinds: ["shell"], free: 4, rentals: [] })!);
    await svc.hostPoll(HOST, parseHostState({ ready: true, kinds: ["shell"], free: 4, rentals: [{ id: r.id, status: "running", address: "203.0.113.9:28000" }] })!);
    const before = Date.parse((await svc.get(buyer, r.id)).expires_at!);
    const ext = await svc.extend(buyer, r.id, { days: 2 });
    expect(ext.days_paid).toBe(3);
    expect(Date.parse(ext.expires_at!)).toBe(before + 2 * DAY);
    expect(charges.at(-1)).toMatchObject({ cost_usd: 10, idem_key: `rent:${r.id}:x1:0` });
    await expect(svc.extend(buyer, r.id, { days: 30 })).rejects.toThrow("at most 30 days");
    await expect(svc.extend({ id: "someone-else", coinpay_sub: "x" }, r.id, { days: 1 })).rejects.toThrow("no rental");
    // Stop: the host gets action stop, then reports it stopped.
    expect((await svc.stop(buyer, r.id)).status).toBe("stopping");
    const poll = await svc.hostPoll(HOST, parseHostState({ ready: true, kinds: ["shell"], free: 4, rentals: [{ id: r.id, status: "running", address: "203.0.113.9:28000" }] })!);
    expect(poll.rentals[0]).toMatchObject({ id: r.id, action: "stop" });
    await svc.hostPoll(HOST, parseHostState({ ready: true, kinds: ["shell"], free: 4, rentals: [{ id: r.id, status: "stopped" }] })!);
    expect((await svc.get(buyer, r.id)).status).toBe("stopped");
    // Expiry: past expires_at it is over and no longer listed for the host.
    const r2 = await svc.create(buyer, { kind: "shell", days: 1, ssh_key: KEY });
    await svc.hostPoll(HOST, parseHostState({ ready: true, kinds: ["shell"], free: 4, rentals: [] })!);
    await svc.hostPoll(HOST, parseHostState({ ready: true, kinds: ["shell"], free: 4, rentals: [{ id: r2.id, status: "running", address: "203.0.113.9:28001" }] })!);
    advance(DAY + 1000);
    const late = await svc.hostPoll(HOST, parseHostState({ ready: true, kinds: ["shell"], free: 4, rentals: [{ id: r2.id, status: "running", address: "203.0.113.9:28001" }] })!);
    expect((await svc.get(buyer, r2.id)).status).toBe("expired");
    expect(late.rentals.find((x) => x.id === r2.id)).toBeUndefined();
    // Stopping a pending rental ends it with nothing charged.
    const r3 = await svc.create(buyer, { kind: "desktop" });
    expect((await svc.stop(buyer, r3.id)).status).toBe("stopped");
  });

  test("hosts get only kinds they run and only as many as they have room for; at most 3 per person", async () => {
    const { svc } = setup();
    await svc.create(buyer, { kind: "desktop" });
    await svc.create(buyer, { kind: "shell", ssh_key: KEY });
    await svc.create(buyer, { kind: "shell", ssh_key: KEY });
    await expect(svc.create(buyer, { kind: "shell", ssh_key: KEY })).rejects.toThrow("at most 3");
    const p = await svc.hostPoll(HOST, parseHostState({ ready: true, kinds: ["shell"], free: 1, rentals: [] })!);
    expect(p.rentals.map((r) => r.kind)).toEqual(["shell"]);
    const notReady = await svc.hostPoll(HOST, parseHostState({ ready: false, kinds: ["shell", "desktop"], free: 4, rentals: [] })!);
    expect(notReady.rentals).toHaveLength(1);
  });

  test("a renter gets a random user name of their own on a host that makes them, never a shared c0", async () => {
    const { svc } = setup();
    const alice = { ...buyer, name: "Alice" };
    const sh = await svc.create(alice, { kind: "shell", days: 1, ssh_key: KEY });
    const host = { ready: true, kinds: ["shell", "mac"], free: 4, mac_free: 1, users: true, rentals: [] as { id: string; status: string; address?: string }[] };
    const got = await svc.hostPoll(HOST, parseHostState(host)!);
    expect(sh.user).toMatch(/^c0[a-z0-9]{6}$/);
    expect(got.rentals).toEqual([expect.objectContaining({ id: sh.id, kind: "shell", user: sh.user })]);
    await svc.hostPoll(HOST, parseHostState({ ...host, rentals: [{ id: sh.id, status: "running", address: "203.0.113.9:28000" }] })!);
    expect(await svc.get(alice, sh.id)).toMatchObject({ status: "running", user: sh.user, connect: `ssh -p 28000 ${sh.user}@203.0.113.9` });
    // Every rental gets a fresh name, so two rentals never share one.
    const sh2 = await svc.create(alice, { kind: "shell", days: 1, ssh_key: KEY });
    expect(sh2.user).not.toBe(sh.user);
    const bob = { id: "u_94eca8e12d8c5d465430b610", coinpay_sub: "cp9", name: "root" };
    const macs = setup({ macLeasing: true });
    const macHost = { ready: true, kinds: ["mac"], free: 4, mac_free: 1, users: true, rentals: [] };
    await macs.svc.hostPoll(HOST, parseHostState(macHost)!);
    const mac = await macs.svc.create(bob, { kind: "mac", days: 1, accept_apple_sla: true });
    const m = await macs.svc.hostPoll(HOST, parseHostState(macHost)!);
    expect(m.rentals).toEqual([expect.objectContaining({ id: mac.id, kind: "mac", user: mac.user })]);
    await macs.svc.hostPoll(HOST, parseHostState({ ...macHost, mac_free: 0, rentals: [{ id: mac.id, status: "running" }] })!);
    const upMac = await macs.svc.get(bob, mac.id);
    expect(mac.user).toMatch(/^c0[a-z0-9]{6}$/);
    expect(upMac).toMatchObject({ status: "running", user: mac.user, desktop: { user: mac.user } });
    expect(JSON.parse(Buffer.from(upMac.connect!.split("#d=")[1]!, "base64url").toString())).toMatchObject({ u: mac.user });
    // An older host (no users): the order keeps c0, and the renter is told c0, the name that works there.
    const old = setup();
    const o = await old.svc.create(alice, { kind: "shell", days: 1, ssh_key: KEY });
    const og = await old.svc.hostPoll(HOST, parseHostState({ ready: true, kinds: ["shell"], free: 4, rentals: [] })!);
    expect(og.rentals[0]).not.toHaveProperty("user");
    await old.svc.hostPoll(HOST, parseHostState({ ready: true, kinds: ["shell"], free: 4, rentals: [{ id: o.id, status: "running", address: "203.0.113.9:28001" }] })!);
    expect(await old.svc.get(alice, o.id)).toMatchObject({ user: "c0", connect: "ssh -p 28001 c0@203.0.113.9" });
  });

  test("a renter is emailed their login once, when the box comes up", async () => {
    const { svc, mails } = setup();
    const err = async (p: Promise<unknown>) => p.then(() => null, (e: RentalError) => [e.status, e.code]);
    expect(await err(svc.create(buyer, { kind: "shell", days: 1, ssh_key: KEY, email: "not an email" }))).toEqual([400, "bad_request"]);
    const r = await svc.create(buyer, { kind: "shell", days: 1, ssh_key: KEY, email: " Renter@Example.com " });
    const host = { ready: true, kinds: ["shell"], free: 4, users: true, rentals: [] as { id: string; status: string; address?: string }[] };
    await svc.hostPoll(HOST, parseHostState(host)!);
    expect(mails).toHaveLength(0);
    const up = { ...host, rentals: [{ id: r.id, status: "running", address: "203.0.113.9:28000" }] };
    await svc.hostPoll(HOST, parseHostState(up)!);
    expect(mails).toEqual([{ id: r.id, to: "renter@example.com", user: r.user, password: undefined, connect: `ssh -p 28000 ${r.user}@203.0.113.9` }]);
    await svc.hostPoll(HOST, parseHostState(up)!);
    expect(mails).toHaveLength(1);
    // No address given: the server falls back to the account's confirmed alert email (null here).
    const r2 = await svc.create(buyer, { kind: "shell", days: 1, ssh_key: KEY });
    await svc.hostPoll(HOST, parseHostState(up)!);
    await svc.hostPoll(HOST, parseHostState({ ...host, rentals: [...up.rentals, { id: r2.id, status: "running", address: "203.0.113.9:28001" }] })!);
    expect(mails.map((m) => [m.id, m.to])).toEqual([[r.id, "renter@example.com"], [r2.id, null]]);
  });

  test("the login email has the user name, password, address and how to connect", async () => {
    expect(rentalUser()).toMatch(/^c0[a-z0-9]{6}$/);
    expect(new Set(Array.from({ length: 50 }, rentalUser)).size).toBe(50);
    expect(validNotifyEmail("a@b.co")).toBe(true);
    for (const bad of ["", "a@b", "a b@c.co", "a@b..co", `${"x".repeat(250)}@b.co`, 5]) expect(validNotifyEmail(bad)).toBe(false);
    const base = { id: "r_desk1", kind: "desktop", desktop: "kde", vm_user: "c0ab12cd", expires_at: "2026-12-25T10:00:00.000Z" };
    const view = { user: "c0ab12cd", password: "pw-Secret-1", address: "203.0.113.9:5901", connect: "https://c0mpute.com/desktop#d=x" };
    const l = rentalMailLines(base as never, view as never, "https://c0mpute.com/");
    expect(l.subject).toBe("Your c0mpute KDE desktop is ready: r_desk1");
    expect(l.rows).toEqual([["Rental", "r_desk1"], ["User name", "c0ab12cd"], ["Password", "pw-Secret-1"], ["Address", "203.0.113.9:5901"], ["Ends", "Fri, 25 Dec 2026 10:00:00 UTC"]]);
    expect(l.steps.join("\n")).toContain("c0mpute rent connect r_desk1");
    expect(l.steps.at(-1)).toBe("Extend it, stop it or see these details again: https://c0mpute.com/rent");
    const m = await renderRentalMail("renter@example.com", base as never, view as never, "https://c0mpute.com");
    expect(m.to).toBe("renter@example.com");
    for (const s of ["c0ab12cd", "pw-Secret-1", "203.0.113.9:5901"]) {
      expect(m.text).toContain(s);
      expect(m.html).toContain(s);
    }
    // A shell gets no password line: the renter signs in with their own SSH key.
    const sh = rentalMailLines({ id: "r_sh1", kind: "shell", vm_user: "c0zz99yy", expires_at: null } as never, { user: "c0zz99yy", password: "x", connect: "ssh -p 28000 c0zz99yy@203.0.113.9" } as never, "https://c0mpute.com");
    expect(sh.rows.map((r) => r[0])).toEqual(["Rental", "User name", "Ends"]);
    expect(sh.steps[0]).toContain("ssh -p 28000 c0zz99yy@203.0.113.9");
  });

  test("our own (admin) accounts run house boxes without a balance or a charge", async () => {
    const { svc, charges } = setup({ admin: true, balance: 0, fundsFor: 0 });
    const r = await svc.create(buyer, { kind: "shell", days: 2, ssh_key: KEY });
    await svc.hostPoll(HOST, parseHostState({ ready: true, kinds: ["shell"], free: 4, rentals: [] })!);
    await svc.hostPoll(HOST, parseHostState({ ready: true, kinds: ["shell"], free: 4, rentals: [{ id: r.id, status: "running", address: "203.0.113.9:28000" }] })!);
    expect(await svc.get(buyer, r.id)).toMatchObject({ status: "running", days_paid: 2, charged_usd: 0 });
    expect(charges).toHaveLength(0);
  });

  test("rent-a-mac: 2x the host's cost, Apple's terms first, only when a Mac is free, one lessee per Mac", async () => {
    expect(macPriceUsdPerDay(undefined)).toBe(12);
    expect(macPriceUsdPerDay("5.7")).toBe(11.4);
    expect(macPriceUsdPerDay("junk")).toBe(12);
    expect(chunks(9, 12)).toEqual([4, 4, 1]);
    const err = async (p: Promise<unknown>) => p.then(() => null, (e: RentalError) => [e.status, e.code]);
    const { svc, charges, now } = setup({ macLeasing: true });
    const MAC = { ready: true, kinds: ["mac"], free: 4, mac_free: 1, rentals: [] };
    // The renter must agree to Apple's license (development use only).
    expect(await err(svc.create(buyer, { kind: "mac", days: 1 }))).toEqual([400, "terms_required"]);
    // No Mac host has polled: honest "none available", nothing queued.
    expect(await err(svc.create(buyer, { kind: "mac", days: 1, accept_apple_sla: true }))).toEqual([409, "no_mac_available"]);
    expect(await svc.macStatus()).toMatchObject({ available: false, hosts: 0, price_usd_per_day: 12, host_usd_per_day: 6 });
    // Not leasing until Apple has been told, even with a Mac free.
    const quiet = setup({ macLeasing: false });
    await quiet.svc.hostPoll(HOST, parseHostState(MAC)!);
    expect(await err(quiet.svc.create(buyer, { kind: "mac", days: 1, accept_apple_sla: true }))).toEqual([409, "no_mac_available"]);
    // A Mac host polls: one Mac free.
    await svc.hostPoll(HOST, parseHostState({ ...MAC })!);
    expect(await svc.macStatus()).toMatchObject({ available: true, hosts: 1, free: 1 });
    const r = await svc.create(buyer, { kind: "mac", days: 9, accept_apple_sla: true });
    // The order carries the renter's own name; this host is from before own names, so it is dropped when the host takes it.
    expect(r.user).toMatch(/^c0[a-z0-9]{6}$/);
    expect(r).toMatchObject({ kind: "mac", status: "pending", price_usd_per_day: 12 });
    // The one free Mac is spoken for by the pending order: the next buyer waits.
    expect(await err(svc.create({ id: "u2", coinpay_sub: "cp2" }, { kind: "mac", days: 1, accept_apple_sla: true }))).toEqual([409, "no_mac_available"]);
    // A host without mac, or a Mac host that is leased, does not get it.
    expect((await svc.hostPoll(HOST, parseHostState({ ready: true, kinds: ["shell", "desktop"], free: 4, rentals: [] })!)).rentals).toHaveLength(0);
    expect((await svc.hostPoll(HOST, parseHostState({ ...MAC, mac_free: 0 })!)).rentals).toHaveLength(0);
    const got = await svc.hostPoll(HOST, parseHostState(MAC)!);
    expect(got.rentals).toEqual([expect.objectContaining({ id: r.id, kind: "mac", action: "run", password: r.password })]);
    expect(charges).toHaveLength(0);
    // Up: 9 days at $12, in chunks under Infernet's $50 cap, kind rent.mac.
    await svc.hostPoll(HOST, parseHostState({ ...MAC, mac_free: 0, rentals: [{ id: r.id, status: "running" }] })!);
    expect(charges.map((c) => [c.kind, c.cost_usd, c.idem_key])).toEqual([
      ["rent.mac", 48, `rent:${r.id}:start:0`],
      ["rent.mac", 48, `rent:${r.id}:start:1`],
      ["rent.mac", 12, `rent:${r.id}:start:2`],
    ]);
    const up = await svc.get(buyer, r.id);
    expect(up).toMatchObject({ status: "running", days_paid: 9, charged_usd: 108, user: "c0", desktop: { host: HOST, user: "c0" } });
    const payload = JSON.parse(Buffer.from(up.connect!.split("#d=")[1]!, "base64url").toString());
    expect(payload).toMatchObject({ id: r.id, w: HOST, u: "c0", p: r.password, a: accessToken(r.id, r.password!) });
    expect(Date.parse(up.expires_at!)).toBe(now() + 9 * DAY);
    // Extending is charged at the price it was sold at.
    await svc.extend(buyer, r.id, { days: 1 });
    expect(charges.at(-1)).toMatchObject({ kind: "rent.mac", cost_usd: 12, idem_key: `rent:${r.id}:x9:0` });
    // A second Mac host poll while this one is leased hands out nothing more.
    expect((await svc.hostPoll(HOST, parseHostState({ ...MAC, rentals: [{ id: r.id, status: "running" }] })!)).rentals).toHaveLength(1);
  });

  test("a peer's Mac: linked nodes host Macs only, and the Mac's owner is credited", async () => {
    const err = async (p: Promise<unknown>) => p.then(() => null, (e: RentalError) => [e.status, e.code]);
    const MAC = { ready: true, kinds: ["mac"], free: 1, mac_free: 1, rentals: [] };
    // Not linked to an account: refused.
    const lone = setup({ macLeasing: true });
    expect(await err(lone.svc.hostPoll(PEER, parseHostState(MAC)!))).toEqual([403, "not_a_host"]);
    const { svc, charges } = setup({ macLeasing: true, linked: { [PEER]: "u_owner" } });
    // Linked but offering Linux boxes: refused (a peer hosts Macs only).
    expect(await err(svc.hostPoll(PEER, parseHostState({ ready: true, kinds: ["shell"], free: 4, mac_free: 0, rentals: [] })!))).toEqual([403, "not_a_host"]);
    // Linked, offering a Mac: it counts toward availability.
    await svc.hostPoll(PEER, parseHostState(MAC)!);
    expect(await svc.macStatus()).toMatchObject({ available: true, hosts: 1, free: 1 });
    const shell = await svc.create(buyer, { kind: "shell", ssh_key: KEY });
    const r = await svc.create(buyer, { kind: "mac", days: 5, accept_apple_sla: true });
    const got = await svc.hostPoll(PEER, parseHostState({ ...MAC, kinds: ["mac", "shell"] })!);
    expect(got.rentals.map((x) => x.id)).toEqual([r.id]);
    expect((await svc.get(buyer, shell.id)).status).toBe("pending");
    await svc.hostPoll(PEER, parseHostState({ ...MAC, mac_free: 0, rentals: [{ id: r.id, status: "running" }] })!);
    // $12/day in chunks, as a node charge: the Mac's owner earns it minus the house fee.
    expect(charges.map((c) => [c.kind, c.provider, c.cost_usd])).toEqual([
      ["rent.mac.peer", `c0mpute:${PEER}`, 48],
      ["rent.mac.peer", `c0mpute:${PEER}`, 12],
    ]);
    // (Read the split before toMatchObject: bun's asymmetric matchers can write into the received object.)
    const m0 = { ...(charges[0]!.meta as { host: string; peer_mac: boolean; operator_usd: number; house_fee_usd: number }) };
    expect(typeof m0.operator_usd).toBe("number");
    expect(m0.house_fee_usd).toBeGreaterThan(0);
    expect(Math.round((m0.operator_usd + m0.house_fee_usd) * 1e6)).toBe(48_000_000);
    expect([m0.host, m0.peer_mac]).toEqual([PEER, true]);
    // A house Mac keeps the house kind.
    const house = setup({ macLeasing: true });
    await house.svc.hostPoll(HOST, parseHostState(MAC)!);
    const h = await house.svc.create(buyer, { kind: "mac", days: 1, accept_apple_sla: true });
    await house.svc.hostPoll(HOST, parseHostState(MAC)!);
    await house.svc.hostPoll(HOST, parseHostState({ ...MAC, mac_free: 0, rentals: [{ id: h.id, status: "running" }] })!);
    expect(house.charges.map((c) => [c.kind, c.provider ?? "house"])).toEqual([["rent.mac", "house"]]);
  });

  test("MCP tools need confirm_charge before spending", async () => {
    const { svc } = setup();
    expect(RENTAL_TOOLS.map((t) => t.name)).toEqual(["rent_box", "list_rentals", "rental_status", "extend_rental", "stop_rental", "start_browser", "browser_plugins", "browser_navigate", "browser_snapshot", "browser_run", "browser_screenshot", "browser_click", "browser_type", "browser_text"]);
    const no = await rentalTool("rent_box", { kind: "shell", ssh_key: KEY }, buyer, svc);
    expect(no.isError).toBe(true);
    expect((await svc.list(buyer)).length).toBe(0);
    const yes = await rentalTool("rent_box", { kind: "shell", ssh_key: KEY, confirm_charge: true }, buyer, svc);
    expect(JSON.parse(yes.text).status).toBe("pending");
  });

  test("the MCP rent_box tool takes the address for the login email", async () => {
    const { svc, mails } = setup();
    expect(JSON.stringify(RENTAL_TOOLS[0]!.inputSchema)).toContain('"email"');
    const bad = await rentalTool("rent_box", { kind: "shell", ssh_key: KEY, confirm_charge: true, email: "nope" }, buyer, svc);
    expect(bad.isError).toBe(true);
    const r = JSON.parse((await rentalTool("rent_box", { kind: "shell", ssh_key: KEY, confirm_charge: true, email: "Agent@Example.com" }, buyer, svc)).text);
    const host = { ready: true, kinds: ["shell"], free: 4, users: true, rentals: [] as { id: string; status: string; address?: string }[] };
    await svc.hostPoll(HOST, parseHostState(host)!);
    await svc.hostPoll(HOST, parseHostState({ ...host, rentals: [{ id: r.id, status: "running", address: "203.0.113.9:28000" }] })!);
    expect(mails.map((m) => [m.id, m.to])).toEqual([[r.id, "agent@example.com"]]);
  });
});

describe("browser plugins (TronBrowser store)", () => {
  test("parsePrefs keeps store slugs, only built-ins can be off", () => {
    expect(parsePrefs({ on: ["defpromo", "marksyncr", "defpromo"], off: ["coinpay-wallet"] })).toEqual({ on: ["defpromo"], off: ["coinpay-wallet"] });
    expect(typeof parsePrefs({ on: ["../etc"] })).toBe("string");
    expect(typeof parsePrefs({ off: ["defpromo"] })).toBe("string");
    expect(typeof parsePrefs({ on: Array.from({ length: 13 }, (_, i) => `x${i}`) })).toBe("string");
    expect(enabledSlugs(readPrefs(null))).toEqual(["marksyncr", "coinpay-wallet"]);
  });

  test("a session starts with the saved plugins and the host is told which", async () => {
    const { svc } = setup();
    expect((await svc.extensionPrefs(buyer)).enabled).toEqual(["marksyncr", "coinpay-wallet"]);
    await expect(svc.saveExtensionPrefs(buyer, { on: ["bad slug"] })).rejects.toThrow("not a TronBrowser store slug");
    const saved = await svc.saveExtensionPrefs(buyer, { on: ["defpromo"], off: ["marksyncr"] });
    expect(saved.enabled).toEqual(["coinpay-wallet", "defpromo"]);

    const r = await svc.create(buyer, { kind: "browser", minutes: 30 });
    expect((r as { extensions?: string[] }).extensions).toEqual(["coinpay-wallet", "defpromo"]);
    const once = await svc.create(buyer, { kind: "browser", minutes: 30, extensions: { on: [] } });
    expect((once as { extensions?: string[] }).extensions).toEqual(["marksyncr", "coinpay-wallet"]);
    await expect(svc.create(buyer, { kind: "browser", minutes: 30, extensions: { on: ["UPPER"] } })).rejects.toThrow("store slug");

    const { rentals } = await svc.hostPoll(HOST, parseHostState({ ready: true, kinds: ["browser"], free: 4, rentals: [] })!);
    const mine = rentals.find((x) => x.id === r.id)!;
    expect(mine.extensions).toEqual(["defpromo"]);
    expect(mine.extensions_off).toEqual(["marksyncr"]);
    const plain = rentals.find((x) => x.id === once.id)!;
    expect(plain.extensions).toBeUndefined();
    expect(plain.extensions_off).toBeUndefined();
  });
});
