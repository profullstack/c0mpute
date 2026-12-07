import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { Sql } from "../chat/store";
import { BanError, cleanReason, createBanStore, parseDuration, parseNode } from "./bans";
import { NETWORK_TOOLS, networkTool } from "./mcp";

function memSql(db = new Database(":memory:")): Sql {
  return {
    all: async (q, p = []) => db.query(q).all(...(p as never[])) as Record<string, unknown>[],
    run: async (q, p = []) => {
      db.query(q).run(...(p as never[]));
    },
  };
}

const PEER = "12D3KooWK9tFibPXoRih5r66qatAQL59vj5SWD53PJTLAmaKBdpB";
const OP = { id: "u1", name: "anthony" };

describe("network bans", () => {
  test("node ids: board id or full peer id", () => {
    expect(parseNode("Ceu2zLno")).toEqual({ node: "Ceu2zLno", peer_id: null });
    expect(parseNode(PEER)).toEqual({ node: "AmaKBdpB", peer_id: PEER });
    expect(parseNode("zLno")).toBeNull();
    expect(parseNode("Ceu2zLn0")).toBeNull(); // 0 is not base58
    expect(parseNode(42)).toBeNull();
  });

  test("durations", () => {
    expect(parseDuration(undefined)).toBeNull();
    expect(parseDuration("forever")).toBeNull();
    expect(parseDuration("30m")).toBe(30 * 60_000);
    expect(parseDuration("7d")).toBe(7 * 86_400_000);
    expect(parseDuration("2w")).toBe(14 * 86_400_000);
    expect(parseDuration("soon")).toBe("invalid");
    expect(parseDuration("400d")).toBe("invalid");
  });

  test("reasons are one short line", () => {
    expect(cleanReason("  spam\nbids ")).toBe("spam bids");
    expect(cleanReason("")).toBeNull();
    expect(cleanReason("x".repeat(500))!.length).toBe(200);
  });

  test("ban, list, active, unban", async () => {
    let now = Date.parse("2026-12-07T10:00:00Z");
    const s = createBanStore(memSql(), () => now);
    const b = await s.ban("Ceu2zLno", "spam", null, OP);
    expect(b).toMatchObject({ node: "Ceu2zLno", kind: "ban", reason: "spam", by: "anthony", expires_at: null, state: "active" });
    expect(await s.active()).toEqual([{ node: "Ceu2zLno", peer_id: null, kind: "ban", expires_s: null, reason: "spam" }]);
    // A second ban replaces the first.
    await s.ban("Ceu2zLno", "still spam", 3_600_000, OP);
    expect((await s.list()).length).toBe(1);
    expect((await s.list({ all: true })).length).toBe(2);
    const r = await s.unban("Ceu2zLno", "u1");
    expect(r).toEqual({ node: "Ceu2zLno", lifted: 1 });
    expect(await s.active()).toEqual([]);
    expect((await s.list({ all: true })).every((x) => x.state === "lifted")).toBe(true);
    expect(await s.unban("Ceu2zLno", "u1")).toEqual({ node: "Ceu2zLno", lifted: 0 });
    now += 1;
  });

  test("a kick lapses after its cooldown and never shows its reason publicly", async () => {
    let now = Date.parse("2026-12-07T10:00:00Z");
    const s = createBanStore(memSql(), () => now);
    const k = await s.kick(PEER, "republish", 60, OP);
    expect(k).toMatchObject({ node: "AmaKBdpB", peer_id: PEER, kind: "kick", expires_at: "2026-12-07T10:01:00.000Z" });
    const [e] = await s.active();
    expect(e).toEqual({ node: "AmaKBdpB", peer_id: PEER, kind: "kick", expires_s: Math.floor(now / 1000) + 60, reason: null });
    now += 61_000;
    expect(await s.active()).toEqual([]);
    expect((await s.list({ all: true }))[0]!.state).toBe("expired");
  });

  test("bad input is refused", async () => {
    const s = createBanStore(memSql());
    await expect(s.ban("nope", null, null, OP)).rejects.toBeInstanceOf(BanError);
    await expect(s.kick("Ceu2zLno", null, 0, OP)).rejects.toBeInstanceOf(BanError);
    await expect(s.kick("Ceu2zLno", null, 99_999, OP)).rejects.toBeInstanceOf(BanError);
  });
});

describe("network MCP tools", () => {
  const deps = (operator: boolean) => ({
    isOperator: async () => operator,
    kick: async (b: { node?: unknown }) => ({ ok: true, ban: { node: b.node } }),
    ban: async () => ({ ok: false, error: "node: bad" }),
    unban: async () => ({ ok: true, lifted: 1 }),
    bans: async () => ({ ok: true, bans: [] }),
  });

  test("listed with the operator gate in every description", () => {
    expect(NETWORK_TOOLS.map((t) => t.name)).toEqual(["network_kick", "network_ban", "network_unban", "network_bans"]);
    for (const t of NETWORK_TOOLS) expect(t.description).toContain("operators only");
  });

  test("non-operators are refused, operators act", async () => {
    expect(await networkTool("network_kick", { node: "Ceu2zLno" }, deps(false))).toEqual({ text: "network operators only (c0mpute.com admin accounts)", isError: true });
    expect(await networkTool("network_kick", { node: "Ceu2zLno" }, deps(true))).toEqual({ text: JSON.stringify({ ban: { node: "Ceu2zLno" } }) });
    expect(await networkTool("network_ban", { node: "x" }, deps(true))).toEqual({ text: "node: bad", isError: true });
  });
});
