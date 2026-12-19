import { describe, expect, test } from "bun:test";
import { cleanNodeState, MAX_MODELS, ONLINE_S, type FleetNode } from "./fleet";
import { fleetPlan } from "./fleet-plan";
import { fleetTool, FLEET_TOOLS, type FleetMcpDeps } from "./mcp";

const NOW = Date.now();
const a = "AAAA1111", b = "BBBB2222", c = "CCCC3333", d = "DDDD4444";
function node(id: string, served: string[], overrides: Partial<FleetNode> = {}): FleetNode {
  return {
    node: id, peer_id: "peer" + id, label: null, tags: [], verified: true, via: "link",
    online: true, last_seen_s: 5, version: null, class: null, cores: null, ram_bytes: null,
    storage: null, info: null, jobs_24h: 0, earned_usd: { h24: 0, d30: 0, all: 0 },
    cost_usd_per_hour: null, paused: false, pending_commands: 0, linked_at: "", last_active_at: "",
    node_state: cleanNodeState({ paused: false, settings: { models: ["configured-only"] }, effective: { served_models: served } }),
    state_at: new Date(NOW).toISOString(), archived: false, ...overrides,
  };
}
function plan(nodes: FleetNode[], sel: Parameters<typeof fleetPlan>[1] = { all: true }) {
  const result = fleetPlan(nodes, sel, NOW);
  if ("error" in result) throw Error(result.error);
  return result;
}

describe("model coverage during maintenance", () => {
  test("counts distinct providers across the whole account, including outside a selected tag", () => {
    const rows = [node(a, ["shared", "shared", "only"], { tags: ["rack"] }), node(b, ["shared"]), node(c, ["unrelated"])];
    const p = plan(rows, { tag: "RACK" });
    expect(p.selected).toEqual([a]);
    expect(p.models).toEqual([{ model: "only", before: 1, after: 0 }, { model: "shared", before: 2, after: 1 }]);
    expect(p.gaps).toEqual(["only"]);
    expect(p.held).toEqual([{ node: a, reason: "only provider", models: ["only"] }]);
    expect(p.batches).toEqual([]);
    expect(plan(rows, { nodes: [a, "peer" + a] })).toEqual(p);
    expect(JSON.stringify(p)).not.toContain("configured-only");
  });

  test("distinguishes simultaneous loss from staggered restarts, independent of input order", () => {
    const rows = [node(a, ["x", "z"]), node(b, ["x", "y"]), node(c, ["y", "z"]), node(d, ["x"])];
    const p = plan(rows);
    expect(p.gaps).toEqual(["x", "y", "z"]);
    expect(p.held).toEqual([]);
    expect(p.batches).toEqual([[a, b], [c, d]]);
    expect(plan(rows.toReversed())).toEqual(p);
  });

  test("checks the signed report age even if the board says online", () => {
    const time = (age: number) => new Date(NOW - age).toISOString();
    const rows = [node(a, ["x"]), node(b, ["x"], { state_at: time(ONLINE_S * 1000) })];
    expect(plan(rows, { nodes: [a] }).gaps).toEqual([]);
    for (const state_at of [time(ONLINE_S * 1000 + 1), time(-1), null, "invalid"]) {
      const p = plan([rows[0], { ...rows[1], state_at }]);
      expect(p.gaps).toEqual(["x"]);
      expect(p.excluded).toEqual([{ node: b, reason: "missing or stale report" }]);
      expect(p.batches).toEqual([]);
    }
  });

  test("never treats an uncertain or unavailable peer as a fallback", () => {
    for (const overrides of [
      { verified: false }, { online: false }, { pending_commands: 1 }, { paused: true }, { paused: null },
      { node_state: null }, { node_state: cleanNodeState({ effective: { served_models: ["x"] } }) },
    ]) {
      const p = plan([node(a, ["x"]), node(b, ["x"], overrides)]);
      expect(p.held.map((h) => h.node)).toEqual([a, b]);
      expect(p.gaps).toEqual(["x"]);
      expect(p.batches).toEqual([]);
    }
    const empty = plan([node(a, [])]);
    expect(empty.batches).toEqual([]);
    expect(empty.summary).toContain("No eligible models");
  });

  test("holds potentially truncated inventories instead of recommending a restart", () => {
    const models = Array.from({ length: MAX_MODELS }, (_, i) => `id:${i}`);
    const p = plan([node(a, models), node(b, models.slice(0, 32)), node(c, models.slice(32))]);
    expect(p.held).toEqual([{ node: a, reason: "model list may be truncated" }]);
    expect(p.batches).toEqual([[b, c]]);
  });

  test("rejects unknown, empty and mixed selectors and respects archiving", () => {
    const rows = [node(a, ["x"]), node(b, ["x"], { archived: true, online: false, tags: ["rack"] })];
    for (const sel of [{}, { all: true, nodes: [a] }, { nodes: [] }, { nodes: [a, c] }, { tag: "rack" }]) {
      expect(fleetPlan(rows, sel)).toHaveProperty("error");
    }
    expect(plan(rows).selected).toEqual([a]);
    expect(plan(rows, { nodes: [b] }).held).toEqual([{ node: b, reason: "offline" }]);
  });

  test("every batch leaves an independent provider for every reported model across all three-node placements", () => {
    const ids = [a, b, c];
    const models = ["x", "y", "z"];
    for (let mask = 0; mask < 512; mask++) {
      const served = ids.map((_, i) => models.filter((_, j) => mask & (1 << (3 * i + j))));
      const p = plan(ids.map((id, i) => node(id, served[i])));
      expect([...p.batches.flat(), ...p.held.map((h) => h.node)].sort()).toEqual(ids);
      for (const batch of p.batches) {
        const remaining = new Set(served.flatMap((ms, i) => batch.includes(ids[i]) ? [] : ms));
        expect(remaining).toEqual(new Set(served.flat()));
      }
    }
  });

  test("MCP plans only within the caller's account and cannot send commands", async () => {
    const nodes = [node(a, ["x"]), node(b, ["x"])];
    const deps: FleetMcpDeps = {
      site: "https://example.test",
      fleet: async (userId) => {
        expect(userId).toBe("operator");
        return { nodes, totals: { nodes: 2, online: 2, verified: 2, archived: 0, jobs_24h: 0, earned_usd: { h24: 0, d30: 0, all: 0 } } };
      },
      action: async () => { throw Error("unexpected action"); },
      account: async () => { throw Error("unexpected account read"); },
    };
    expect(FLEET_TOOLS.find((t) => t.name === "fleet_plan")?.annotations.readOnlyHint).toBe(true);
    const answer = await fleetTool("fleet_plan", { all: true }, "operator", deps);
    expect(JSON.parse(answer.text).batches).toEqual([[a], [b]]);
    expect((await fleetTool("fleet_plan", { nodes: [c] }, "operator", deps)).isError).toBe(true);
  });
});
