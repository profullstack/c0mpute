// Long-running sandbox processes on rent hosts (DIP 0055): the host backend
// over the signed rentals poll, and the process and storage prices.

import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { Sql } from "../chat/store";
import type { ChargeResult } from "../rentals/service";
import { createHostBackend, HOST_LOST_MS, NO_SANDBOX_HOST, peerKeyHex } from "./host";
import { appIdFor, createProcessService, PROCESS_BLOCK_MINUTES, PROCESS_USD_PER_MINUTE_DEFAULT, previewAppName } from "./processes";
import type { Sandbox } from "./service";
import { createStorageBilling, GIB, SNAPSHOT_FREE_BYTES, SNAPSHOT_USD_PER_GIB_MONTH, snapshotDailyUsd, snapshotMonthlyUsd } from "./storage-billing";

function memSql(): Sql & { db: Database } {
  const db = new Database(":memory:");
  return {
    db,
    async all(q: string, args: unknown[] = []) {
      return db.query(q).all(...(args as never[])) as Record<string, unknown>[];
    },
    async run(q: string, args: unknown[] = []) {
      db.query(q).run(...(args as never[]));
    },
  } as Sql & { db: Database };
}

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function b58encode(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  let s = "";
  while (n > 0n) {
    s = B58[Number(n % 58n)] + s;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    s = "1" + s;
  }
  return s;
}
/** A libp2p ed25519 peer id for a 32-byte key. */
const peerFor = (key: Buffer) => b58encode(Uint8Array.from([0x00, 0x24, 0x08, 0x01, 0x12, 0x20, ...key]));

const KEY_A = Buffer.alloc(32, 0xa1);
const KEY_B = Buffer.alloc(32, 0xb2);
const PEER_A = peerFor(KEY_A);
const PEER_B = peerFor(KEY_B);
const GW = "https://gateway.c0mpute.com";
const buyer = { id: "u1", coinpay_sub: "cp_sub_1" };

const sbx = (over: Partial<Sandbox> = {}) => ({ id: "sbx_test000001", user_id: "u1", image: "node", env: { NODE_ENV: "development" }, network: true, pending_exec: null, ...over }) as unknown as Sandbox;

/** What a rent host's signed poll says. */
const poll = (rentals: unknown[] = [], over: Record<string, unknown> = {}) => ({ v: 1, ready: true, kinds: ["shell", "sandbox"], free: 4, sandbox_free: 8, rentals, ...over });

function setup(opts: { balance?: number } = {}) {
  let t = Date.parse("2026-12-07T00:00:00Z");
  const sql = memSql();
  const now = () => t;
  const backend = createHostBackend({ sql, previewGateway: GW, now });
  let balance = opts.balance ?? 1;
  const charges: { idem_key: string; cost_usd: number; kind: string }[] = [];
  const procs = createProcessService({
    sql,
    backend,
    charge: async (_sub, body): Promise<ChargeResult> => {
      if (charges.some((c) => c.idem_key === body.idem_key)) return { charged: true, balance_usd: balance };
      if (balance < body.cost_usd) return { charged: false, reason: "insufficient_balance", balance_usd: balance };
      balance -= body.cost_usd;
      charges.push(body);
      return { charged: true, balance_usd: balance };
    },
    usdPerMinute: PROCESS_USD_PER_MINUTE_DEFAULT,
    previewGateway: GW,
    previewOwner: "0757886f2033d8037a8ff7d99641727c0f0bd9f4ef5da174f59039dbc4f4346c",
    snapshotUrl: async () => "https://c0mpute.com/api/v1/sandboxes/sbx_test000001/snapshot?x=ro_1&op=get",
    now,
  });
  return { sql, backend, procs, charges, advance: (ms: number) => (t += ms), now };
}

describe("peer ids", () => {
  test("the ed25519 key inside a peer id", () => {
    expect(PEER_A.startsWith("12D3KooW")).toBe(true);
    expect(peerKeyHex(PEER_A)).toBe(KEY_A.toString("hex"));
    expect(peerKeyHex(PEER_B)).toBe(KEY_B.toString("hex"));
    expect(peerKeyHex("QmYyQSo1c1Ym7orWxLYvCrM2EmxFTANf8wXmmE7DWjhx5N")).toBeNull(); // RSA/sha256 ids carry no key
    expect(peerKeyHex("not-a-peer")).toBeNull();
  });
});

describe("the rent host backend", () => {
  test("no host offering sandbox: a clear 501, nothing recorded or charged", async () => {
    const a = setup();
    await expect(a.procs.start(buyer, sbx(), { cmd: "npm run dev", port: 3000 })).rejects.toMatchObject({ status: 501, code: "not_implemented", message: NO_SANDBOX_HOST });
    expect(await a.procs.list(sbx())).toEqual([]);
    expect(a.charges.length).toBe(0);
    // A host that is not ours, or ours without the kind, does not count.
    await a.backend.hostPoll(PEER_A, poll(), false);
    await a.backend.hostPoll(PEER_B, poll([], { kinds: ["shell"] }), true);
    expect(await a.backend.available()).toBe(false);
  });

  test("a process goes to a host in its poll, runs, is billed, logs, extends and stops", async () => {
    const a = setup();
    expect(await a.backend.hostPoll(PEER_A, poll(), true)).toEqual([]);
    expect(await a.backend.available()).toBe(true);
    const p = await a.procs.start(buyer, sbx(), { cmd: "npm run dev", port: 3000, max_minutes: 30 });
    expect(p).toMatchObject({ state: "starting", port: 3000, usd_per_minute: 0.002, vcpus: 1, memory_mb: 1024 });
    // The preview is bound to the host's own key.
    const name = previewAppName("sbx_test000001", 3000);
    expect(p.preview_url).toBe(`${GW}/a/${appIdFor(KEY_A.toString("hex"), name)}/`);

    // The host's next poll answer carries it next to its rentals.
    const [d] = await a.backend.hostPoll(PEER_A, poll(), true);
    expect(d).toMatchObject({ id: p.id, kind: "sandbox", action: "run", sandbox: { image: "node", env: { NODE_ENV: "development" }, network: true, cmd: "npm run dev", port: 3000, app_name: name } });
    expect(d!.sandbox.snapshot_url).toContain("op=get");
    expect(d!.expires).toBe(Math.floor((a.now() + 10 * 60_000) / 1000)); // the start timeout until the first block is paid
    expect(await a.backend.hostPoll(PEER_B, poll(), true)).toEqual([]); // not another host's
    expect(a.charges.length).toBe(0);

    // The host reports it running with its output: the first block is charged ($0.002 x 5).
    await a.backend.hostPoll(PEER_A, poll([{ id: p.id, status: "running", expires: d!.expires, sandbox: { stdout: "line 1\nline 2\nready on :3000\n", stderr: "warn x\n" } }]), true);
    const running = await a.procs.get(sbx(), p.id);
    expect(running).toMatchObject({ state: "running", paid_minutes: PROCESS_BLOCK_MINUTES, cost_usd: 0.01 });
    expect(a.charges[0]).toMatchObject({ idem_key: `sbxproc:${p.id}:b1`, kind: "sandbox.process", cost_usd: 0.01 });
    // The paid time went out in the next answer.
    const [d2] = await a.backend.hostPoll(PEER_A, poll([{ id: p.id, status: "running" }]), true);
    expect(d2!.expires).toBe(Math.floor(Date.parse(running.paid_until!) / 1000));
    expect(await a.backend.resolvePreview(appIdFor(KEY_A.toString("hex"), name))).toEqual({ peer: PEER_A, name });

    const logs = await a.procs.logs(sbx(), p.id, 2);
    expect(logs).toMatchObject({ stdout: "line 2\nready on :3000\n", stderr: "warn x\n", state: "running" });

    // Stop: the next answer says stop, the host's report ends it, then it is not listed.
    await a.procs.stop(sbx(), p.id);
    const [d3] = await a.backend.hostPoll(PEER_A, poll([{ id: p.id, status: "running" }]), true);
    expect(d3).toMatchObject({ id: p.id, action: "stop" });
    expect(await a.backend.resolvePreview(appIdFor(KEY_A.toString("hex"), name))).toBeNull();
    expect(await a.backend.hostPoll(PEER_A, poll([{ id: p.id, status: "stopped", error: "stopped by the renter" }]), true)).toEqual([]);
    expect(await a.backend.status(p.id)).toMatchObject({ state: "stopped" });
  });

  test("a process that exits reports its code; a refused one fails at no charge", async () => {
    const a = setup();
    await a.backend.hostPoll(PEER_A, poll(), true);
    const p = await a.procs.start(buyer, sbx(), { cmd: "node build.js" });
    await a.backend.hostPoll(PEER_A, poll([{ id: p.id, status: "exited", sandbox: { exit_code: 2, stdout: "", stderr: "boom\n" } }]), true);
    expect(await a.procs.get(sbx(), p.id)).toMatchObject({ state: "exited", exit_code: 2, cost_usd: 0 });
    expect((await a.procs.logs(sbx(), p.id, 10)).stderr).toBe("boom\n");
    const q = await a.procs.start(buyer, sbx(), { cmd: "x" });
    await a.backend.hostPoll(PEER_A, poll([{ id: q.id, status: "failed", error: "this node is full" }]), true);
    const f = await a.procs.get(sbx(), q.id);
    expect(f).toMatchObject({ state: "failed", cost_usd: 0 });
    expect(f.error).toContain("this node is full");
    expect(a.charges.length).toBe(0);
  });

  test("room: the host with the most, minus what it was just handed; full is a 503", async () => {
    const a = setup();
    await a.backend.hostPoll(PEER_A, poll([], { sandbox_free: 1 }), true);
    await a.backend.hostPoll(PEER_B, poll([], { sandbox_free: 2 }), true);
    const s1 = sbx({ id: "sbx_one0000001" });
    const s2 = sbx({ id: "sbx_two0000002" });
    const s3 = sbx({ id: "sbx_thr0000003" });
    const s4 = sbx({ id: "sbx_fou0000004" });
    await a.procs.start(buyer, s1, { cmd: "a" }); // B (2 free)
    await a.procs.start(buyer, s2, { cmd: "b" }); // A or B (1 each)
    await a.procs.start(buyer, s3, { cmd: "c" });
    expect((await a.backend.hostPoll(PEER_A, poll([], { sandbox_free: 1 }), true)).length + (await a.backend.hostPoll(PEER_B, poll([], { sandbox_free: 2 }), true)).length).toBe(3);
    await expect(a.procs.start(buyer, s4, { cmd: "d" })).rejects.toMatchObject({ status: 503, code: "hosts_full" });
    // A host that is not ready has no room.
    const b = setup();
    await b.backend.hostPoll(PEER_A, poll([], { ready: false }), true);
    await expect(b.procs.start(buyer, sbx(), { cmd: "x" })).rejects.toMatchObject({ status: 503 });
  });

  test("a host that goes quiet, loses a process or stops offering the kind ends it", async () => {
    const a = setup();
    await a.backend.hostPoll(PEER_A, poll(), true);
    const p = await a.procs.start(buyer, sbx(), { cmd: "sleep 1d" });
    await a.backend.hostPoll(PEER_A, poll([{ id: p.id, status: "running" }]), true);
    expect((await a.procs.get(sbx(), p.id)).state).toBe("running");
    a.advance(HOST_LOST_MS + 1000);
    const lost = await a.procs.get(sbx(), p.id);
    expect(lost.state).toBe("failed");
    expect(lost.error).toMatch(/stopped reporting/);
    const charged = a.charges.length;
    await a.procs.tick();
    expect(a.charges.length).toBe(charged); // never billed again

    await a.backend.hostPoll(PEER_A, poll(), true);
    const q = await a.procs.start(buyer, sbx({ id: "sbx_q000000001" }), { cmd: "sleep 1d" });
    await a.backend.hostPoll(PEER_A, poll([{ id: q.id, status: "running" }]), true);
    await a.backend.hostPoll(PEER_A, poll([]), true); // ran, then gone from its reports
    expect(await a.backend.status(q.id)).toMatchObject({ state: "failed", error: "its host lost the process" });

    const r = await a.procs.start(buyer, sbx({ id: "sbx_r000000001" }), { cmd: "sleep 1d" });
    expect(await a.backend.hostPoll(PEER_A, poll([], { kinds: ["shell"] }), true)).toEqual([]); // never sent to a host without the kind
    expect(await a.backend.status(r.id)).toMatchObject({ state: "failed" });
  });

  test("a port needs a sandbox with network", async () => {
    const a = setup();
    await a.backend.hostPoll(PEER_A, poll(), true);
    await expect(a.procs.start(buyer, sbx({ network: false }), { cmd: "x", port: 3000 })).rejects.toMatchObject({ status: 400 });
    const ok = await a.procs.start(buyer, sbx({ network: false }), { cmd: "x" });
    expect(ok.preview_url).toBeNull();
  });

  test("logs from a host are kept bounded", async () => {
    const a = setup();
    await a.backend.hostPoll(PEER_A, poll(), true);
    const p = await a.procs.start(buyer, sbx(), { cmd: "yes" });
    await a.backend.hostPoll(PEER_A, poll([{ id: p.id, status: "running", sandbox: { stdout: "y\n".repeat(100_000), stderr: "" } }]), true);
    const l = await a.procs.logs(sbx(), p.id, 10_000);
    expect(Buffer.byteLength(l.stdout)).toBeLessThanOrEqual(16 * 1024);
  });
});

describe("prices", () => {
  test("processes: $0.002 a minute ($0.12 an hour), $0.01 a 5-minute block", () => {
    expect(PROCESS_USD_PER_MINUTE_DEFAULT).toBe(0.002);
    expect(Math.round(PROCESS_USD_PER_MINUTE_DEFAULT * 60 * 100) / 100).toBe(0.12);
    expect(setup().procs.blockUsd()).toBe(0.01);
  });

  test("snapshots: the first GiB per account is free, then $0.10 per GiB-month", () => {
    expect(SNAPSHOT_FREE_BYTES).toBe(GIB);
    expect(SNAPSHOT_USD_PER_GIB_MONTH).toBe(0.1);
    expect(snapshotDailyUsd(0)).toBe(0);
    expect(snapshotDailyUsd(GIB)).toBe(0);
    expect(snapshotMonthlyUsd(2 * GIB)).toBeCloseTo(0.1, 5);
    expect(snapshotMonthlyUsd(11 * GIB)).toBeCloseTo(1, 5);
    expect(snapshotDailyUsd(2 * GIB)).toBeCloseTo(0.1 / 30, 6);
  });

  test("storage is charged once a day per account over the free GiB", async () => {
    const sql = memSql();
    await sql.run(`CREATE TABLE sandboxes (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, snapshot TEXT NOT NULL DEFAULT '', snapshot_bytes INTEGER)`);
    await sql.run(`INSERT INTO sandboxes (id, user_id, snapshot_bytes) VALUES ('s1', 'big', ?), ('s2', 'big', ?), ('s3', 'small', 1000), ('s4', 'nosub', ?)`, [GIB, 2 * GIB, 5 * GIB]);
    let t = Date.parse("2026-12-07T05:00:00Z");
    const charges: { idem_key: string; cost_usd: number; kind: string }[] = [];
    const billing = createStorageBilling({
      sql,
      charge: async (_s, body) => {
        if (!charges.some((c) => c.idem_key === body.idem_key)) charges.push(body);
        return { charged: true, balance_usd: 1 };
      },
      subFor: async (u) => (u === "nosub" ? null : `sub_${u}`),
      now: () => t,
    });
    const r = await billing.run();
    expect(r).toMatchObject({ day: "2026-12-07", accounts: 2, charged: 1 });
    expect(charges).toEqual([expect.objectContaining({ idem_key: "sbxstore:big:2026-12-07", kind: "sandbox.storage", cost_usd: snapshotDailyUsd(3 * GIB) })]);
    await billing.run(); // same day: nothing more
    t += 86_400_000;
    await billing.run();
    expect(charges.map((c) => c.idem_key)).toEqual(["sbxstore:big:2026-12-07", "sbxstore:big:2026-12-08"]);
    expect(await billing.usage("big")).toMatchObject({ bytes: 3 * GIB, usd_per_month: snapshotMonthlyUsd(3 * GIB), free_bytes: GIB });
  });
});
