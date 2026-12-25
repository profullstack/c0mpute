import { describe, expect, test } from "bun:test";
import { isPeerId, payableFor, type PayableDeps } from "./payable";

const BUYER = "12D3KooWRBhwfeP2Y7TCx1SM6s8rWoXGvYUiYqfGNs6S1ujzBn7m";
const WORKER = "12D3KooWSFxwveBjrGy4n1Djg3vpQD5aHPCXYCQHZWruffig7P4J";
const deps = (o: Partial<PayableDeps> & { owners?: Record<string, { user_id: string; coinpay_sub: string | null }> } = {}): PayableDeps => ({
  ownerOf: async (p) => o.owners?.[p] ?? null,
  isHouse: o.isHouse ?? (async () => false),
  spendable: o.spendable ?? (async () => 0),
  houseBudgetLeft: o.houseBudgetLeft ?? (async () => 0),
});

describe("can this buyer pay before a node works for it", () => {
  test("a buyer linked to no account cannot (the $740 loophole)", async () => {
    expect(await payableFor(BUYER, WORKER, deps())).toEqual({ payable: false, reason: "not_linked" });
  });
  test("an account with money can; without money it cannot", async () => {
    const owners = { [BUYER]: { user_id: "u1", coinpay_sub: "s1" } };
    expect(await payableFor(BUYER, WORKER, deps({ owners, spendable: async () => 5 }))).toEqual({ payable: true, reason: "balance" });
    expect(await payableFor(BUYER, WORKER, deps({ owners }))).toEqual({ payable: false, reason: "no_balance" });
    expect(await payableFor(BUYER, null, deps({ owners: { [BUYER]: { user_id: "u1", coinpay_sub: null } } }))).toEqual({ payable: false, reason: "no_coinpay" });
  });
  test("your own nodes and house traffic are served", async () => {
    const own = { [BUYER]: { user_id: "u1", coinpay_sub: null }, [WORKER]: { user_id: "u1", coinpay_sub: null } };
    expect(await payableFor(BUYER, WORKER, deps({ owners: own }))).toEqual({ payable: true, reason: "own" });
    const house = { [BUYER]: { user_id: "u2", coinpay_sub: "admin" }, [WORKER]: { user_id: "u3", coinpay_sub: "admin" } };
    expect(await payableFor(BUYER, WORKER, deps({ owners: house, isHouse: async (s) => s === "admin" }))).toEqual({ payable: true, reason: "house" });
  });
  test("somebody else's node works for the house only while the house can pay it", async () => {
    const owners = { [BUYER]: { user_id: "u2", coinpay_sub: "admin" }, [WORKER]: { user_id: "op", coinpay_sub: "op" } };
    const d = (money: number, left: number) => deps({ owners, isHouse: async (s) => s === "admin", spendable: async () => money, houseBudgetLeft: async () => left });
    expect(await payableFor(BUYER, WORKER, d(5, 2))).toEqual({ payable: true, reason: "balance" });
    expect(await payableFor(BUYER, WORKER, d(0, 2))).toEqual({ payable: false, reason: "house_budget" });
    expect(await payableFor(BUYER, WORKER, d(5, 0))).toEqual({ payable: false, reason: "house_budget" });
  });
  test("when billing cannot be asked, the network keeps working", async () => {
    const owners = { [BUYER]: { user_id: "u1", coinpay_sub: "s1" } };
    const down = async () => { throw new Error("infernet down"); };
    expect(await payableFor(BUYER, WORKER, deps({ owners, spendable: down }))).toEqual({ payable: true, reason: "unknown" });
    expect(await payableFor(BUYER, WORKER, { ...deps(), ownerOf: down })).toEqual({ payable: true, reason: "unknown" });
  });
  test("peer ids are checked", () => {
    expect(isPeerId(BUYER)).toBe(true);
    expect(isPeerId("12D3KooW'; drop table")).toBe(false);
    expect(isPeerId(null)).toBe(false);
  });
});

describe("stats start fresh", () => {
  test("windows never reach back before the stats start", async () => {
    const { statsSince } = await import("../earnings/stats-from");
    const prev = process.env.C0MPUTE_STATS_FROM;
    process.env.C0MPUTE_STATS_FROM = "2026-12-24T18:30:00Z";
    try {
      const start = Date.parse("2026-12-24T18:30:00Z");
      expect(statsSince(0)).toBe(start);
      expect(statsSince(start + 1000)).toBe(start + 1000);
    } finally {
      if (prev === undefined) delete process.env.C0MPUTE_STATS_FROM;
      else process.env.C0MPUTE_STATS_FROM = prev;
    }
  });
});

describe("house buyers", () => {
  test("a node key file gives the peer id nodes print", async () => {
    const { peerIdOfKey } = await import("./house-buyers");
    // Built from a public peer id: the file's last 32 bytes are the public key; no secret is needed.
    const PEER = "12D3KooWRwgYFbz7R8XVR6yM529NqpxThS6L87rc9VFs6jYg3eS8";
    const A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
    let n = 0n;
    for (const c of PEER) n = n * 58n + BigInt(A.indexOf(c));
    const id = Buffer.from(n.toString(16).padStart(76, "0"), "hex");
    const raw = Buffer.concat([Buffer.from([0x08, 0x01, 0x12, 0x40]), Buffer.alloc(32), id.subarray(6)]);
    expect(peerIdOfKey(raw)).toBe(PEER);
    expect(peerIdOfKey(new Uint8Array(10))).toBeNull();
  });
  test("listed gateways are house", async () => {
    const { isHouseBuyer } = await import("./house-buyers");
    process.env.C0MPUTE_HOUSE_BUYERS = "12D3KooWRwgYFbz7R8XVR6yM529NqpxThS6L87rc9VFs6jYg3eS8";
    try {
      expect(isHouseBuyer("12D3KooWRwgYFbz7R8XVR6yM529NqpxThS6L87rc9VFs6jYg3eS8")).toBe(true);
      expect(isHouseBuyer("12D3KooWRBhwfeP2Y7TCx1SM6s8rWoXGvYUiYqfGNs6S1ujzBn7m")).toBe(false);
    } finally { delete process.env.C0MPUTE_HOUSE_BUYERS; }
  });
});
