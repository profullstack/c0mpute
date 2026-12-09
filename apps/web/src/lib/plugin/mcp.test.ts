import { describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseScope, pluginResourceMetadata } from "../chat/oauth";
import { handlePluginRpc, PLUGIN_SCOPE, PLUGIN_TOOLS, PLUGIN_VERSION, type PluginDeps } from "./mcp";

const SECRET = "hunter2-do-not-leak";
const deps = (over: Partial<PluginDeps> = {}): PluginDeps => ({
  fleet: async () => ({
    nodes: [
      { node: "AAAA1111", label: "box", online: true, tags: ["home"], ram_bytes: 32e9, earned_usd: { h24: 1, d30: 2, all: 3 }, peer_id: SECRET, node_state: { hostname: SECRET } },
      { node: "BBBB2222", online: false, tags: [] },
      { node: "CCCC3333", online: false, tags: [], archived: true },
    ],
  }),
  rentals: async () => [
    { id: "rent_1", kind: "desktop", status: "running", charged_usd: 1, password: SECRET, connect: SECRET, desktop: { token: SECRET, link: SECRET }, ssh: { token: SECRET } },
    { id: "rent_2", kind: "shell", status: "stopped" },
  ],
  gpuRentals: async () => [{ id: "gpu_1", status: "running", gpu_name: "RTX 4090", connect: SECRET, ssh: { host: SECRET } }],
  training: async () => [{ id: "ft_1", status: "done", logs: [SECRET], adapter_ref: SECRET, artifacts: [SECRET] }],
  sites: async () => [{ name: "blog", status: "live", url: "https://gateway.c0mpute.com/s/x/", copies: 3, node: SECRET }],
  offers: async () => ({ offers: [{ id: SECRET, gpu_name: "RTX 4090", price_usd_per_hour: 0.5, provider_offer_id: SECRET }] }),
  balance: async () => ({ total_spendable_usd: "2.500000", account: SECRET }),
  ...over,
});
const rpc = (method: string, params?: unknown, d = deps()) => handlePluginRpc({ id: 1, method, params }, d) as Promise<any>;
const run = async (name: string, args: unknown = {}, d = deps()) => (await rpc("tools/call", { name, arguments: args }, d)).result;

describe("the plugin only looks", () => {
  test("every tool says so, and needs the read scope alone", () => {
    for (const t of PLUGIN_TOOLS) {
      expect(t.annotations.readOnlyHint).toBe(true);
      expect(t.annotations.destructiveHint).toBe(false);
      expect(t.securitySchemes).toEqual([{ type: "oauth2", scopes: [PLUGIN_SCOPE] }]);
    }
    expect(pluginResourceMetadata("https://c0mpute.com")).toMatchObject({ resource: "https://c0mpute.com/api/plugin/mcp", scopes_supported: [PLUGIN_SCOPE] });
    expect(parseScope(PLUGIN_SCOPE)).toBe(PLUGIN_SCOPE);
  });

  test("no tool ever returns a password, token, key, address or log line", async () => {
    for (const t of PLUGIN_TOOLS) expect(JSON.stringify(await run(t.name))).not.toContain(SECRET);
  });

  test("tools of the full server are unknown here", async () => {
    for (const name of ["rent_box", "fleet_action", "workspace_run", "network_ban", "rental_status", "__proto__"]) {
      expect((await rpc("tools/call", { name, arguments: {} })).error.code).toBe(-32602);
    }
  });

  test("a failure does not show its reason to the caller", async () => {
    const quiet = spyOn(console, "error").mockImplementation(() => {});
    const r = await run("get_balance", {}, deps({ balance: async () => { throw new Error(SECRET); } }));
    quiet.mockRestore();
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r)).not.toContain(SECRET);
  });
});

describe("what the tools answer", () => {
  test("get_fleet counts, filters and leaves out archived nodes", async () => {
    const r = (await run("get_fleet")).structuredContent;
    expect([r.count, r.online]).toEqual([2, 1]);
    expect(r.nodes[0]).toMatchObject({ node: "AAAA1111", ram_gb: 32, earned_usd: { last_24h: 1, all_time: 3 } });
    expect((await run("get_fleet", { tag: "HOME" })).structuredContent.count).toBe(1);
    expect((await run("get_fleet", { online_only: true })).structuredContent.count).toBe(1);
  });

  test("get_workloads can leave out what has ended", async () => {
    expect((await run("get_workloads")).structuredContent.boxes).toHaveLength(2);
    const r = (await run("get_workloads", { active_only: true })).structuredContent;
    expect([r.boxes.length, r.gpus.length, r.training.length]).toEqual([1, 1, 0]);
  });

  test("find_gpus passes on only the filters given, and caps the limit", async () => {
    let asked: unknown;
    await run("find_gpus", { gpu: "4090", limit: 999 }, deps({ offers: async (q) => ((asked = q), { offers: [] }) }));
    expect(asked).toEqual({ gpu: "4090", limit: 20 });
  });

  test("get_balance: an unknown balance is not reported as zero dollars", async () => {
    expect((await run("get_balance")).structuredContent).toEqual({ spendable_usd: 2.5 });
    expect((await run("get_balance", {}, deps({ balance: async () => null }))).structuredContent.spendable_usd).toBeNull();
  });
});

describe("MCP", () => {
  test("initialize, ping, notifications, unknown methods", async () => {
    expect((await rpc("initialize")).result.serverInfo.version).toBe(PLUGIN_VERSION);
    expect((await rpc("ping")).result).toEqual({});
    expect(await handlePluginRpc({ method: "notifications/initialized" }, deps())).toBeNull();
    expect((await rpc("resources/list")).error.code).toBe(-32601);
  });
});

describe("the package we submit to OpenAI", () => {
  const dir = join(import.meta.dir, "../../../../../integrations/openai-plugin");
  const read = (f: string) => JSON.parse(readFileSync(join(dir, f), "utf8"));
  const manifest = read("plugin.json");
  const names = new Set(PLUGIN_TOOLS.map((t) => t.name));

  test("its review cases name only tools that exist, and cover all of them", () => {
    const used = manifest.extensions["com.openai"].review.test_cases.positive.flatMap((c: { tools_triggered: string }) => c.tools_triggered.split(/,\s*/));
    for (const n of used) expect(names.has(n)).toBe(true);
    expect(new Set(used).size).toBe(names.size);
  });

  test("it points at this server, and at this version", () => {
    expect(read("mcp.json").mcpServers.c0mpute.url).toBe("https://c0mpute.com/api/plugin/mcp");
    expect(manifest.version).toBe(PLUGIN_VERSION);
  });
});
