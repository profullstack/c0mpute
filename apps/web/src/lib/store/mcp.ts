// The plugin store as MCP tools on c0mpute's MCP server (/api/mcp):
// store_search, store_install, store_list_installed. Same answers as the
// `/plugin …` chat commands.

import { runStoreCommand, type ServiceCtx } from "./service";

export const STORE_TOOLS = [
  {
    name: "store_search",
    description: "Search the c0mpute plugin store (c0mpute.com/store): agent skills, slash commands and MCP servers from vetted plugin marketplaces, each pinned to a commit and security scanned (ThreatCrush). Returns name@marketplace, stars, scan verdict and description.",
    inputSchema: { type: "object", properties: { query: { type: "string", description: "Words to match (empty: the top of the store)." } } },
    annotations: { title: "Search the plugin store", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "store_install",
    description: "Install a store plugin on this c0mpute account so its skills and commands work in c0mpute chat, the TUI and `c0mpute chat`. A plugin whose scan raised warnings needs force: true (show the findings to the person first); a blocked one cannot be installed.",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string", description: "Plugin name, optionally name@marketplace." }, force: { type: "boolean", description: "Install despite scan warnings (after the person saw them)." } },
      required: ["name"],
    },
    annotations: { title: "Install a store plugin", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "store_list_installed",
    description: "This account's installed store plugins: version, pinned commit, scan verdict, the slash commands they add and which env vars are set.",
    inputSchema: { type: "object", properties: {} },
    annotations: { title: "Installed store plugins", readOnlyHint: true, openWorldHint: false },
  },
];
export const STORE_TOOL_NAMES = new Set(STORE_TOOLS.map((t) => t.name));

export async function storeTool(name: string, args: Record<string, unknown>, ctx: ServiceCtx): Promise<{ text: string; isError?: boolean }> {
  if (name === "store_search") return { text: await runStoreCommand({ verb: "search", q: String(args.query ?? "").slice(0, 200) }, ctx) };
  if (name === "store_list_installed") return { text: await runStoreCommand({ verb: "list" }, ctx) };
  if (name === "store_install") {
    const [n, m] = String(args.name ?? "").toLowerCase().trim().split("@");
    if (!/^[a-z0-9][a-z0-9._:-]{0,63}$/.test(n ?? "")) return { text: "name: a plugin name (store_search lists them)", isError: true };
    return { text: await runStoreCommand({ verb: "install", name: n, marketplace: m || null, force: args.force === true }, ctx) };
  }
  return { text: `unknown tool ${name}`, isError: true };
}
