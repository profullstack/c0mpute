import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { Sql } from "../chat/store";
import { DEFAULT_HOUSE_FEE_RATE, feeLabel, houseFeeRate, keepLabel, splitHouseFee } from "../billing/house-fee";
import { browseLink, controlToken, viewToken } from "./browser";
import { bridgeUrl, navigableUrl, withPage } from "./cdp";
import { rentalTool } from "./mcp";
import { capMinutes, createRentalsService, parseHostState, RentalError, SCALLION_EGRESS_READY, type Charger } from "./service";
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

const HOST = "12D3KooWRBhwfeP2Y7TCx1SM6s8rWoXGvYUiYqfGNs6S1ujzBn7m";
const MIN = 60_000;
const buyer = { id: "u1", coinpay_sub: "cp_sub_1" };

function setup(opts: { balance?: number | null; fundsFor?: number; admin?: boolean } = {}) {
  let t = Date.parse("2026-12-01T00:00:00Z");
  const charges: { idem_key: string; kind: string; cost_usd: number; meta: Record<string, unknown> }[] = [];
  const seen = new Set<string>();
  let funds = opts.fundsFor ?? 1_000;
  const charge: Charger = async (_subject, body) => {
    if (seen.has(body.idem_key)) return { charged: true, balance_usd: funds };
    if (funds < body.cost_usd - 1e-9) return { charged: false, reason: "insufficient_balance", balance_usd: funds };
    seen.add(body.idem_key);
    funds -= body.cost_usd;
    charges.push(body);
    return { charged: true, balance_usd: funds };
  };
  const svc = createRentalsService({
    store: createRentalsStore(memSql()),
    charge,
    balance: async () => (opts.balance === undefined ? 100 : opts.balance),
    hosts: () => [HOST],
    isAdmin: async () => opts.admin === true,
    topUpUrl: "https://c0mpute.com/checkout",
    now: () => new Date(t),
  });
  const poll = (rentals: { id: string; status: string }[] = []) => svc.hostPoll(HOST, parseHostState({ ready: true, kinds: ["shell", "desktop", "browser"], free: 4, rentals })!);
  return { svc, charges, poll, advance: (ms: number) => (t += ms), now: () => t };
}

describe("browser sessions (DIP 0041)", () => {
  test("checks the cap and refuses Scallion egress while it cannot carry traffic", async () => {
    const { svc } = setup();
    const err = async (p: Promise<unknown>) => p.then(() => null, (e: RentalError) => [e.status, e.code]);
    expect(capMinutes(undefined)).toBe(30);
    expect(capMinutes(7)).toBe(10);
    expect(capMinutes(4)).toBeNull();
    expect(capMinutes(721)).toBeNull();
    expect(capMinutes(2.5)).toBeNull();
    expect(await err(svc.create(buyer, { kind: "browser", minutes: 1 }))).toEqual([400, "bad_request"]);
    expect(SCALLION_EGRESS_READY).toBe(false);
    expect(await err(svc.create(buyer, { kind: "browser", egress: "scallion" }))).toEqual([409, "scallion_unavailable"]);
    expect(await err(svc.create(buyer, { kind: "browser", egress: "tor" }))).toEqual([400, "bad_request"]);
    expect((await svc.list(buyer)).length).toBe(0);
    const poor = setup({ balance: 0.01 });
    expect(await err(poor.svc.create(buyer, { kind: "browser" }))).toEqual([402, "insufficient_balance"]);
  });

  test("nothing is charged until it runs; then 5-minute blocks, idempotent, up to the cap", async () => {
    const { svc, charges, poll, advance, now } = setup();
    const r = await svc.create(buyer, { kind: "browser", minutes: 12 });
    expect(r).toMatchObject({ kind: "browser", status: "pending", minutes: 15, minutes_paid: 0, price_usd_per_minute: 0.005, max_cost_usd: 0.075, egress: "direct" });
    expect(r.connect).toBeNull();
    expect((r as { password?: unknown }).password).toBeUndefined();
    const first = await poll();
    expect(first.rentals[0]).toMatchObject({ id: r.id, kind: "browser", action: "run" });
    const secret = first.rentals[0]!.password!;
    expect(secret.length).toBeGreaterThanOrEqual(12);
    expect(first.rentals[0]!.expires).toBe(Math.floor((now() + 15 * MIN) / 1000));
    expect(charges).toHaveLength(0);
    advance(30_000);
    await poll([{ id: r.id, status: "running" }]);
    expect(charges.map((c) => [c.kind, c.cost_usd, c.idem_key])).toEqual([["rent.browser", 0.025, `browse:${r.id}:b0`]]);
    expect(charges[0]!.meta).toMatchObject({ rental: r.id, block: 0, house_fee_rate: DEFAULT_HOUSE_FEE_RATE, house_fee_usd: 0.000013, operator_usd: 0.024987 });
    const started = now();
    const up = await svc.get(buyer, r.id);
    expect(up).toMatchObject({ status: "running", minutes_paid: 5, charged_usd: 0.025 });
    expect(Date.parse(up.expires_at!)).toBe(started + 5 * MIN);
    // The links carry the derived tokens; the view link only the view token.
    expect(up.browser).toMatchObject({ host: HOST, token: controlToken(r.id, secret), view_token: viewToken(r.id, secret) });
    expect(up.connect).toBe(up.browser!.link);
    const ctl = JSON.parse(Buffer.from(up.browser!.link.split("#b=")[1]!, "base64url").toString());
    expect(ctl).toMatchObject({ v: 1, id: r.id, w: HOST, m: "control", a: controlToken(r.id, secret), vt: viewToken(r.id, secret) });
    const vw = JSON.parse(Buffer.from(up.browser!.view_link.split("#b=")[1]!, "base64url").toString());
    expect(vw).toMatchObject({ m: "view", a: viewToken(r.id, secret) });
    expect(vw.vt).toBeUndefined();
    // Same derivation as the node (c0mpute-core browse.rs).
    expect(controlToken("rent_abc12345", "s")).toBe(createHash("sha256").update("c0mpute-browse-control:rent_abc12345:s").digest("hex"));
    // Polls well before the end charge nothing; within 2 minutes of it, the next block.
    advance(MIN);
    await poll([{ id: r.id, status: "running" }]);
    expect(charges).toHaveLength(1);
    advance(2.5 * MIN);
    const p2 = await poll([{ id: r.id, status: "running" }]);
    await poll([{ id: r.id, status: "running" }]);
    expect(charges.map((c) => c.idem_key)).toEqual([`browse:${r.id}:b0`, `browse:${r.id}:b1`]);
    expect(p2.rentals[0]!.expires).toBe(Math.floor((started + 10 * MIN) / 1000));
    advance(5 * MIN);
    await poll([{ id: r.id, status: "running" }]);
    advance(5 * MIN);
    await poll([{ id: r.id, status: "running" }]);
    // Cap reached (15 minutes = 3 blocks): no fourth block, and it expires.
    expect(charges).toHaveLength(3);
    expect(await svc.get(buyer, r.id)).toMatchObject({ minutes_paid: 15, charged_usd: 0.075 });
    advance(5 * MIN);
    const end = await poll([{ id: r.id, status: "running" }]);
    expect((await svc.get(buyer, r.id)).status).toBe("expired");
    expect(end.rentals.find((x) => x.id === r.id)).toBeUndefined();
    expect(charges).toHaveLength(3);
  });

  test("a balance that runs out stops the session; a failed start costs nothing", async () => {
    const a = setup({ fundsFor: 0.03 });
    const r = await a.svc.create(buyer, { kind: "browser", minutes: 60 });
    await a.poll();
    await a.poll([{ id: r.id, status: "running" }]);
    a.advance(4 * MIN);
    const p = await a.poll([{ id: r.id, status: "running" }]);
    expect(await a.svc.get(buyer, r.id)).toMatchObject({ status: "stopping", minutes_paid: 5, charged_usd: 0.025 });
    expect(p.rentals[0]).toMatchObject({ id: r.id, action: "stop" });
    const b = setup();
    const r2 = await b.svc.create(buyer, { kind: "browser" });
    await b.poll();
    await b.poll([{ id: r2.id, status: "failed" }]);
    expect(await b.svc.get(buyer, r2.id)).toMatchObject({ status: "failed", charged_usd: 0 });
    expect(b.charges).toHaveLength(0);
  });

  test("three at once for a customer, no limit for our own accounts", async () => {
    const fill = async (admin: boolean) => {
      const { svc } = setup({ admin });
      for (let i = 0; i < 6; i++) await svc.create(buyer, { kind: "browser", minutes: 30 });
    };
    await expect(fill(false)).rejects.toThrow("at most 3 rentals at once");
    await fill(true);
  });

  test("extend raises the cap; our own accounts are not charged", async () => {
    const { svc, poll, charges } = setup({ admin: true, balance: 0, fundsFor: 0 });
    const r = await svc.create(buyer, { kind: "browser", minutes: 10 });
    await poll();
    await poll([{ id: r.id, status: "running" }]);
    expect(await svc.get(buyer, r.id)).toMatchObject({ status: "running", minutes_paid: 10, charged_usd: 0 });
    expect((await svc.extend(buyer, r.id, { minutes: 20 })).minutes).toBe(30);
    await expect(svc.extend(buyer, r.id, { minutes: 1000 })).rejects.toThrow("at most 720");
    expect(charges).toHaveLength(0);
  });

  test("browser sessions go only to browser hosts", async () => {
    const OTHER = "12D3KooWNotABrowserHostNotABrowserHostNotABrowse1";
    const store = createRentalsStore(memSql());
    const svc = createRentalsService({
      store,
      charge: async () => ({ charged: true, balance_usd: 10 }),
      balance: async () => 10,
      hosts: () => [HOST, OTHER],
      browserHosts: () => [HOST],
      topUpUrl: "https://c0mpute.com/checkout",
    });
    const r = await svc.create(buyer, { kind: "browser" });
    const state = parseHostState({ ready: true, kinds: ["shell", "desktop", "browser"], free: 4, rentals: [] })!;
    expect((await svc.hostPoll(OTHER, state)).rentals).toHaveLength(0);
    expect((await svc.hostPoll(HOST, state)).rentals.map((x) => x.id)).toEqual([r.id]);
  });

  test("a host with a public address takes browsers without being listed; one behind NAT does not", async () => {
    const PUBLIC = "12D3KooWPublicHostPublicHostPublicHostPublicHo1";
    const HOME = "12D3KooWHomeHostHomeHostHomeHostHomeHostHomeHo1";
    const store = createRentalsStore(memSql());
    const svc = createRentalsService({
      store,
      charge: async () => ({ charged: true, balance_usd: 10 }),
      balance: async () => 10,
      hosts: () => [HOST, PUBLIC, HOME],
      browserHosts: () => [HOST],
      topUpUrl: "https://c0mpute.com/checkout",
    });
    const r = await svc.create(buyer, { kind: "browser" });
    const home = parseHostState({ ready: true, kinds: ["browser"], free: 4, rentals: [], ssh_net: true })!;
    const pub = parseHostState({ ready: true, kinds: ["browser"], free: 4, rentals: [], host: "203.0.113.7" })!;
    expect((await svc.hostPoll(HOME, home)).rentals).toHaveLength(0);
    expect((await svc.hostPoll(PUBLIC, pub)).rentals.map((x) => x.id)).toEqual([r.id]);
  });

  test("MCP: start_browser needs confirm_charge; driving needs a running browser", async () => {
    const { svc } = setup();
    expect((await rentalTool("start_browser", {}, buyer, svc)).isError).toBe(true);
    const yes = JSON.parse((await rentalTool("start_browser", { minutes: 10, confirm_charge: true }, buyer, svc)).text);
    expect(yes).toMatchObject({ kind: "browser", status: "pending", minutes: 10 });
    const nav = await rentalTool("browser_navigate", { id: yes.id, url: "https://example.com" }, buyer, svc);
    expect(nav.isError).toBe(true);
    expect(nav.text).toContain("not_running");
    for (const [tool, args] of [["browser_snapshot", {}], ["browser_run", { commands: ["snapshot -i"] }], ["browser_click", { target: "@e1" }]] as const) {
      const r = await rentalTool(tool, { id: yes.id, ...args }, buyer, svc);
      expect(r.isError).toBe(true);
      expect(r.text).toContain("not_running");
    }
    const other = await rentalTool("browser_run", { id: yes.id, commands: ["get url"] }, { ...buyer, id: "someone-else" }, svc);
    expect(other.isError).toBe(true);
    expect(other.text).not.toContain("not_running");
    expect((await rentalTool("browser_run", { id: yes.id, commands: ["rm -rf /"] }, buyer, svc)).text).toContain("unknown command");
    expect((await rentalTool("browser_run", { id: yes.id, commands: ["help"] }, buyer, svc)).text).toContain("snapshot");
    expect((await rentalTool("browser_navigate", { id: yes.id, url: "javascript:alert(1)" }, buyer, svc)).isError).toBe(true);
  });
});

describe("house fee", () => {
  test("0.05% by default: operators keep 99.95%", () => {
    expect(DEFAULT_HOUSE_FEE_RATE).toBe(0.0005);
    expect(feeLabel()).toBe("0.05%");
    expect(keepLabel()).toBe("99.95%");
    expect(keepLabel(0.00001)).toBe("99.999%");
    expect(splitHouseFee(100)).toEqual({ house_fee_usd: 0.05, operator_usd: 99.95, house_fee_rate: 0.0005 });
    expect(houseFeeRate(undefined)).toBe(0.0005);
    expect(houseFeeRate("0.01")).toBe(0.01);
    expect(houseFeeRate("5")).toBe(0.0005);
    expect(houseFeeRate("nope")).toBe(0.0005);
  });
});

describe("CDP over the gateway bridge", () => {
  test("bridge URL and URL checks", () => {
    expect(bridgeUrl("https://gateway.c0mpute.com")).toBe("wss://gateway.c0mpute.com/browse/v1/ws");
    expect(bridgeUrl("http://127.0.0.1:7777/x?y")).toBe("ws://127.0.0.1:7777/browse/v1/ws");
    expect(navigableUrl("example.com")).toBe("https://example.com/");
    expect(navigableUrl("file:///etc/passwd")).toBeNull();
    expect(navigableUrl(7)).toBeNull();
  });

  test("hello, attach to the page, send with the session id", async () => {
    const sent: Record<string, unknown>[] = [];
    let hello: unknown = null;
    class FakeWs {
      onopen: (() => void) | null = null;
      onmessage: ((e: { data: string }) => void) | null = null;
      onclose: ((e: { reason: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(public url: string) {
        setTimeout(() => this.onopen?.(), 0);
      }
      send(d: string) {
        const m = JSON.parse(d);
        if (!hello) {
          hello = m;
          setTimeout(() => this.onmessage?.({ data: "ok control" }), 0);
          return;
        }
        sent.push(m);
        const reply = (result: unknown) => setTimeout(() => this.onmessage?.({ data: JSON.stringify({ id: m.id, result }) }), 0);
        if (m.method === "Target.getTargets") reply({ targetInfos: [{ targetId: "T1", type: "page" }] });
        else if (m.method === "Target.attachToTarget") reply({ sessionId: "S1" });
        else reply({ data: "AAAA" });
      }
      close() {}
    }
    const out = await withPage({ gateway: "https://gw.example", host: HOST, id: "rent_abc12345", token: "a".repeat(64) }, (p) => p.send("Page.captureScreenshot", { format: "jpeg" }), 5_000, FakeWs as unknown as typeof WebSocket);
    expect(out).toEqual({ data: "AAAA" });
    expect(hello).toEqual({ v: 1, w: HOST, id: "rent_abc12345", token: "a".repeat(64) });
    expect(sent.map((m) => [m.method, m.sessionId])).toEqual([
      ["Target.getTargets", undefined],
      ["Target.attachToTarget", undefined],
      ["Page.captureScreenshot", "S1"],
    ]);
    expect(browseLink({ id: "rent_abc12345", host: HOST, secret: "s", expiresAt: "2026-12-01T00:00:00Z", mode: "view" })).toMatch(/^https:\/\/c0mpute\.com\/browse#b=/);
  });
});
