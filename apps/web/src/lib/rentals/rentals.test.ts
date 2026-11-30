import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { Sql } from "../chat/store";
import { accessToken } from "./desktop";
import { RENTAL_TOOLS, rentalTool } from "./mcp";
import { chunks, createRentalsService, parseHosts, parseHostState, RentalError, validSshKey, type Charger } from "./service";
import { createRentalsStore } from "./store";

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
const MAC = "12D3KooWMacMacMacMacMacMacMacMacMacMacMacMacMacMacMac1";
const DAY = 86_400_000;
const buyer = { id: "u1", coinpay_sub: "cp_sub_1" };

function setup(opts: { balance?: number | null; fundsFor?: number; admin?: boolean } = {}) {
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
    macHosts: () => [MAC],
    isAdmin: async () => opts.admin === true,
    topUpUrl: "https://c0mpute.com/checkout",
    now: () => new Date(t),
  });
  return { svc, charges, advance: (ms: number) => (t += ms), now: () => t };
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
    expect(await err(poor.svc.create(buyer, { kind: "desktop" }))).toEqual([402, "insufficient_balance"]);
    expect(validSshKey(KEY)).toBe(true);
    expect(validSshKey(`${KEY}\nssh-rsa AAAA`)).toBe(false);
    expect(chunks(25)).toEqual([10, 10, 5]);
    expect(chunks(1)).toEqual([1]);
    expect(parseHosts(`${HOST}, junk, ,`)).toEqual([HOST]);
  });

  test("nothing is charged until the host reports the box running; then $5/day in chunks", async () => {
    const { svc, charges, advance, now } = setup();
    const r = await svc.create(buyer, { kind: "desktop", days: 12 });
    expect(r.status).toBe("pending");
    expect(r.password).toMatch(/^[A-Za-z0-9_-]{16}$/);
    // A non-host is refused.
    await expect(svc.hostPoll("12D3KooWNotAHostNotAHostNotAHostNotAHostNotAHost1", parseHostState({ ready: true, kinds: ["desktop"], free: 4, rentals: [] })!)).rejects.toThrow();
    // The host takes it.
    const first = await svc.hostPoll(HOST, parseHostState({ ready: true, kinds: ["shell", "desktop"], free: 4, rentals: [] })!);
    expect(first.rentals).toHaveLength(1);
    expect(first.rentals[0]).toMatchObject({ id: r.id, kind: "desktop", action: "run", password: r.password });
    expect(charges).toHaveLength(0);
    expect((await svc.get(buyer, r.id)).status).toBe("starting");
    // It reports running: charged 10 + 2 days, clock starts now.
    advance(60_000);
    // A desktop reports no address: it is reached over the c0mpute network.
    const report = { ready: true, kinds: ["shell", "desktop"], free: 3, rentals: [{ id: r.id, status: "running" }] };
    const second = await svc.hostPoll(HOST, parseHostState(report)!);
    expect(charges.map((c) => [c.kind, c.cost_usd, c.idem_key])).toEqual([
      ["rent.desktop", 50, `rent:${r.id}:start:0`],
      ["rent.desktop", 10, `rent:${r.id}:start:1`],
    ]);
    const up = await svc.get(buyer, r.id);
    expect(up).toMatchObject({ status: "running", days_paid: 12, charged_usd: 60, user: "c0" });
    // The renter gets the c0mpute.com/desktop link and what `rent connect` needs.
    expect(up.connect).toMatch(/^https:\/\/c0mpute\.com\/desktop#d=[A-Za-z0-9_-]+$/);
    expect(up.desktop).toMatchObject({ host: HOST, token: accessToken(r.id, r.password!) });
    const payload = JSON.parse(Buffer.from(up.connect!.split("#d=")[1]!, "base64url").toString());
    expect(payload).toMatchObject({ v: 1, id: r.id, w: HOST, p: r.password, a: accessToken(r.id, r.password!), e: Math.floor((now() + 12 * DAY) / 1000) });
    // Same derivation as the node (c0mpute-core desktop.rs access_token).
    expect(accessToken("rent_abc12345", "pw")).toBe(createHash("sha256").update("c0mpute-desktop-access:rent_abc12345:pw").digest("hex"));
    expect(Date.parse(up.expires_at!)).toBe(now() + 12 * DAY);
    expect(second.rentals[0]!.expires).toBe(Math.floor((now() + 12 * DAY) / 1000));
    // The same report again charges nothing more.
    await svc.hostPoll(HOST, parseHostState(report)!);
    expect(charges).toHaveLength(2);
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

  test("our own (admin) accounts run house boxes without a balance or a charge", async () => {
    const { svc, charges } = setup({ admin: true, balance: 0, fundsFor: 0 });
    const r = await svc.create(buyer, { kind: "shell", days: 2, ssh_key: KEY });
    await svc.hostPoll(HOST, parseHostState({ ready: true, kinds: ["shell"], free: 4, rentals: [] })!);
    await svc.hostPoll(HOST, parseHostState({ ready: true, kinds: ["shell"], free: 4, rentals: [{ id: r.id, status: "running", address: "203.0.113.9:28000" }] })!);
    expect(await svc.get(buyer, r.id)).toMatchObject({ status: "running", days_paid: 2, charged_usd: 0 });
    expect(charges).toHaveLength(0);
  });

  test("MCP tools need confirm_charge before spending", async () => {
    const { svc } = setup();
    expect(RENTAL_TOOLS.map((t) => t.name)).toEqual(["rent_box", "list_rentals", "rental_status", "extend_rental", "stop_rental", "start_browser", "browser_navigate", "browser_screenshot", "browser_click", "browser_type", "browser_text"]);
    const no = await rentalTool("rent_box", { kind: "desktop" }, buyer, svc);
    expect(no.isError).toBe(true);
    expect((await svc.list(buyer)).length).toBe(0);
    const yes = await rentalTool("rent_box", { kind: "desktop", confirm_charge: true }, buyer, svc);
    expect(JSON.parse(yes.text).status).toBe("pending");
  });
});

describe("rent-a-mac", () => {
  const poll = (svc: ReturnType<typeof setup>["svc"], peer: string, kinds: string[], rentals: { id: string; status: string; address?: string }[] = [], free = 2) =>
    svc.hostPoll(peer, parseHostState({ ready: true, kinds, free, rentals })!);

  test("a Mac rental needs a key, goes only to a listed Mac, and pays the Mac's operator $12/day", async () => {
    const { svc, charges } = setup();
    await expect(svc.create(buyer, { kind: "mac" })).rejects.toThrow("ssh_key");
    const r = await svc.create(buyer, { kind: "mac", days: 5, ssh_key: KEY });
    expect(r.password).toMatch(/^[A-Za-z0-9_-]{16}$/);
    expect(r.price_usd_per_day).toBe(12);
    // A house host never gets it, even claiming the kind.
    expect((await poll(svc, HOST, ["shell", "desktop", "mac"])).rentals).toHaveLength(0);
    const took = await poll(svc, MAC, ["mac"]);
    expect(took.rentals[0]).toMatchObject({ id: r.id, kind: "mac", action: "run", ssh_key: KEY, password: r.password });
    expect(charges).toHaveLength(0);
    await poll(svc, MAC, ["mac"], [{ id: r.id, status: "running" }]);
    // 5 days at $12 in chunks of at most $50 (4 days), credited to the Mac's node.
    expect(charges.map((c) => [c.kind, c.cost_usd, c.provider, c.idem_key])).toEqual([
      ["rent.mac", 48, `c0mpute:${MAC}`, `rent:${r.id}:start:0`],
      ["rent.mac", 12, `c0mpute:${MAC}`, `rent:${r.id}:start:1`],
    ]);
    expect(charges[0]!.meta).toMatchObject({ host: MAC, operator_usd: expect.any(Number), house_fee_usd: expect.any(Number) });
    const up = await svc.get(buyer, r.id);
    expect(up).toMatchObject({ status: "running", days_paid: 5, charged_usd: 60, user: "admin", ssh: `c0mpute rent ssh ${r.id}` });
    expect(up.connect).toStartWith("https://c0mpute.com/desktop#d=");
  });

  test("a Mac supplier never gets Linux boxes", async () => {
    const { svc } = setup();
    await svc.create(buyer, { kind: "shell", ssh_key: KEY });
    expect((await poll(svc, MAC, ["shell", "mac"])).rentals).toHaveLength(0);
    expect((await poll(svc, HOST, ["shell"])).rentals).toHaveLength(1);
  });

  test("$12 is the floor for a Mac; shells and desktops keep their own price", async () => {
    const poor = setup({ balance: 8 });
    await expect(poor.svc.create(buyer, { kind: "mac", ssh_key: KEY })).rejects.toThrow("at least $12");
    expect((await poor.svc.create(buyer, { kind: "shell", ssh_key: KEY })).price_usd_per_day).toBe(5);
  });
});
