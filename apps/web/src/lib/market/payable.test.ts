import { describe, expect, test } from "bun:test";
import { isPeerId, payableFor, type PayableDeps } from "./payable";

const BUYER = "12D3KooWRBhwfeP2Y7TCx1SM6s8rWoXGvYUiYqfGNs6S1ujzBn7m";
const WORKER = "12D3KooWSFxwveBjrGy4n1Djg3vpQD5aHPCXYCQHZWruffig7P4J";
const deps = (o: Partial<PayableDeps> & { owners?: Record<string, { user_id: string; coinpay_sub: string | null }> } = {}): PayableDeps => ({
  ownerOf: async (p) => o.owners?.[p] ?? null,
  isHouse: o.isHouse ?? (async () => false),
  spendable: o.spendable ?? (async () => 0),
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
    const house = { [BUYER]: { user_id: "u2", coinpay_sub: "admin" } };
    expect(await payableFor(BUYER, WORKER, deps({ owners: house, isHouse: async (s) => s === "admin" }))).toEqual({ payable: true, reason: "house" });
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
