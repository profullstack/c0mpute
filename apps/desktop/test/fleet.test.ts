import { describe, expect, test } from "bun:test";
import { cleanProfile, collapseEvents, describeProfile, fleetEvents, fleetSummary, localNode, parseDiskInput, profileActions, type Fleet, type FleetNode } from "../src/main/fleet";

const node = (o: Partial<FleetNode> & { node: string }): FleetNode => ({
  peer_id: `12D3KooW${o.node}`,
  label: null,
  tags: [],
  verified: true,
  online: true,
  last_seen_s: 5,
  version: "0.3.216",
  class: "cpu",
  cores: 8,
  ram_bytes: 16 * 2 ** 30,
  storage: null,
  jobs_24h: 0,
  earned_usd: { h24: 0, d30: 0, all: 0 },
  cost_usd_per_hour: null,
  paused: false,
  pending_commands: 0,
  node_state: null,
  ...o,
});
const fleet = (nodes: FleetNode[]): Fleet => ({
  nodes,
  totals: { nodes: nodes.length, online: nodes.filter((n) => n.online).length, verified: nodes.length, archived: 0, jobs_24h: 0, earned_usd: { h24: 0, d30: 0, all: 0 } },
});

describe("fleetEvents", () => {
  test("the first read raises nothing", () => {
    expect(fleetEvents(null, fleet([node({ node: "aaaaaaaa", online: false })]))).toEqual([]);
  });

  test("offline and back online, named by label", () => {
    const up = fleet([node({ node: "aaaaaaaa", label: "rack-a" }), node({ node: "bbbbbbbb", online: false })]);
    const down = fleet([node({ node: "aaaaaaaa", label: "rack-a", online: false }), node({ node: "bbbbbbbb", online: true })]);
    const ev = fleetEvents(up, down);
    expect(ev.map((e) => [e.kind, e.node])).toEqual([["offline", "aaaaaaaa"], ["online", "bbbbbbbb"]]);
    expect(ev[0].title).toBe("rack-a went offline");
    expect(ev[1].title).toBe("bbbbbbbb is back online");
    expect(fleetEvents(down, down)).toEqual([]);
  });

  test("a newly linked node raises nothing", () => {
    expect(fleetEvents(fleet([]), fleet([node({ node: "aaaaaaaa", online: false })]))).toEqual([]);
  });

  test("a failed update is reported once per failure", () => {
    const err = { version: "0.3.217", error: "checksum mismatch", at: 100 };
    const a = fleet([node({ node: "aaaaaaaa" })]);
    const b = fleet([node({ node: "aaaaaaaa", node_state: { update_error: err } })]);
    const c = fleet([node({ node: "aaaaaaaa", node_state: { update_error: { ...err, at: 200 } } })]);
    expect(fleetEvents(a, b).map((e) => e.kind)).toEqual(["update-failed"]);
    expect(fleetEvents(a, b)[0].title).toBe("aaaaaaaa: update to 0.3.217 failed");
    expect(fleetEvents(b, b)).toEqual([]);
    expect(fleetEvents(b, c).map((e) => e.kind)).toEqual(["update-failed"]);
  });
});

describe("collapseEvents", () => {
  test("a few are shown one by one, many as one summary", () => {
    const up = fleet(["a", "b", "c", "d", "e"].map((n) => node({ node: n })));
    const down = fleet(["a", "b", "c", "d", "e"].map((n) => node({ node: n, online: n === "e" })));
    const ev = fleetEvents(up, down);
    expect(ev).toHaveLength(4);
    expect(collapseEvents(ev.slice(0, 2))).toHaveLength(2);
    expect(collapseEvents(ev)).toEqual([{ title: "Fleet: 4 changes", body: "4 went offline" }]);
  });
});

describe("summary and local node", () => {
  test("tray line", () => {
    expect(fleetSummary(null)).toBe("no machines linked");
    expect(fleetSummary(fleet([]))).toBe("no machines linked");
    expect(fleetSummary(fleet([node({ node: "a" }), node({ node: "b", online: false }), node({ node: "c", paused: true })]))).toBe("2 of 3 online, 1 paused");
  });

  test("this machine is found by peer id", () => {
    const f = fleet([node({ node: "a" }), node({ node: "b" })]);
    expect(localNode(f, "12D3KooWb")?.node).toBe("b");
    expect(localNode(f, "12D3KooWzzz")).toBeNull();
    expect(localNode(f, null)).toBeNull();
    expect(localNode(null, "12D3KooWb")).toBeNull();
  });
});

describe("profiles", () => {
  test("only the fields set become actions, pause last", () => {
    expect(profileActions({ name: "x" })).toEqual([]);
    expect(profileActions({ name: "night", hosting: false, storage: null, diskShare: "all", models: [], paused: false })).toEqual([
      { action: "models", args: { models: [] } },
      { action: "hosting", args: { on: false } },
      { action: "storage", args: { on: null } },
      { action: "disk", args: { share_bytes: "all" } },
      { action: "resume", args: {} },
    ]);
    expect(profileActions({ name: "p", paused: true, houseModels: true, uncensored: false, diskShare: 5 * 2 ** 30 })).toEqual([
      { action: "house-models", args: { on: true } },
      { action: "uncensored", args: { on: false } },
      { action: "disk", args: { share_bytes: 5 * 2 ** 30 } },
      { action: "pause", args: {} },
    ]);
  });

  test("cleanProfile keeps valid fields and needs a name", () => {
    expect(cleanProfile({})).toBeNull();
    expect(cleanProfile({ name: "  " })).toBeNull();
    expect(cleanProfile(null)).toBeNull();
    expect(cleanProfile({ name: " gpu ", hosting: "yes", storage: false, diskShare: 12, models: ["qwen2.5:7b", "bad id", "qwen2.5:7b", 4], paused: "no", extra: 1 })).toEqual({ name: "gpu", storage: false, models: ["qwen2.5:7b"] });
    expect(cleanProfile({ name: "d", diskShare: null })).toEqual({ name: "d", diskShare: null });
    expect(cleanProfile({ name: "d", diskShare: 2 ** 31 })).toEqual({ name: "d", diskShare: 2 ** 31 });
  });

  test("describes what it will do", () => {
    expect(describeProfile({ name: "x" })).toBe("changes nothing");
    expect(describeProfile({ name: "x", hosting: false, storage: null, diskShare: 500 * 2 ** 30, models: [], paused: true })).toBe("models: all; hosting off; storage node default; disk 500 GiB; pause");
  });
});

describe("parseDiskInput", () => {
  test("sizes, all, default", () => {
    expect(parseDiskInput("500")).toBe(500 * 2 ** 30);
    expect(parseDiskInput("500GiB")).toBe(500 * 2 ** 30);
    expect(parseDiskInput("2 tib")).toBe(2 * 2 ** 40);
    expect(parseDiskInput("1.5t")).toBe(Math.floor(1.5 * 2 ** 40));
    expect(parseDiskInput("all")).toBe("all");
    expect(parseDiskInput("")).toBeNull();
    expect(parseDiskInput("default")).toBeNull();
    expect(parseDiskInput("0.5")).toBeUndefined();
    expect(parseDiskInput("lots")).toBeUndefined();
  });
});
