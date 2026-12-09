// The read-only MCP server behind c0mpute's ChatGPT / Codex plugin
// (/api/plugin/mcp, issue #841). Separate from /api/mcp on purpose: that one
// rents machines, runs commands and spends balances. This one only looks.
//
// Two rules hold it to that:
//   1. Its OAuth keys carry the "account:read" scope alone, which no other
//      route accepts.
//   2. Every result is built from fields named here. Nothing is passed through:
//      a rental's own view carries its login password and connection token.
//
// Pure: the route hands in the data sources, so the tests need no database.

export const PLUGIN_SCOPE = "account:read";
export const PLUGIN_PROTOCOL = "2025-06-18";
export const PLUGIN_VERSION = "1.0.0";
const MAX_ROWS = 100;

type Row = Record<string, unknown>;

export type PluginDeps = {
  fleet: () => Promise<{ nodes: Row[] }>;
  rentals: () => Promise<Row[]>;
  gpuRentals: () => Promise<Row[]>;
  training: () => Promise<Row[]>;
  sites: () => Promise<Row[]>;
  offers: (q: Row) => Promise<{ offers: Row[] }>;
  /** The balance record, or null when the account has none yet. */
  balance: () => Promise<Row | null>;
};

const security = [{ type: "oauth2", scopes: [PLUGIN_SCOPE] }];
const tool = (name: string, title: string, description: string, properties: Row, openWorldHint = false) => ({
  name,
  title,
  description,
  inputSchema: { type: "object", properties, additionalProperties: false },
  annotations: { title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint },
  securitySchemes: security,
  _meta: { securitySchemes: security },
});

export const PLUGIN_TOOLS = [
  tool("get_fleet", "Your nodes", "The machines the signed-in person runs on the c0mpute network: which are online, their hardware, recent jobs and earnings. Read only: it cannot pause, restart or change a node.", {
    tag: { type: "string", maxLength: 40, description: "only nodes with this tag" },
    online_only: { type: "boolean", description: "leave out nodes that are offline" },
  }),
  tool("get_workloads", "Your workloads", "The signed-in person's rented boxes, cloud GPUs and fine-tuning jobs, with status, cost so far and end time. Never returns passwords or connection details. Read only: it cannot start, extend or stop anything.", {
    active_only: { type: "boolean", description: "leave out workloads that have ended" },
  }),
  tool("get_hosted_sites", "Your hosted sites", "Websites the signed-in person published on c0mpute from their account: status, public address and how many copies the network holds. Read only.", {}),
  tool("find_gpus", "GPU availability", "Cloud GPUs that can be rented through c0mpute right now, with hourly prices, from the GPU marketplaces c0mpute resells. Looks only: it cannot rent one.", {
    gpu: { type: "string", maxLength: 40, description: 'part of a GPU name, e.g. "RTX 4090"' },
    num_gpus: { type: "integer", minimum: 1, maximum: 8 },
    min_gpu_ram_gb: { type: "number", minimum: 0 },
    max_usd_per_hour: { type: "number", exclusiveMinimum: 0 },
    limit: { type: "integer", minimum: 1, maximum: 20 },
  }, true),
  tool("get_balance", "Your balance", "The signed-in person's spendable c0mpute balance in US dollars. Read only: it cannot add, move or spend money.", {}),
];

const pick = (r: Row, keys: string[]): Row => Object.fromEntries(keys.map((k) => [k, r[k] ?? null]));
/** Only what the caller set: a null filter would read as "0" downstream. */
const given = (r: Row, keys: string[]): Row => Object.fromEntries(keys.filter((k) => r[k] != null).map((k) => [k, r[k]]));
const ENDED = new Set(["stopped", "expired", "failed", "ended", "cancelled", "canceled", "done", "error", "refunded"]);

const NODE = ["node", "label", "online", "version", "class", "cores", "jobs_24h", "tags"];
const RENTAL = ["id", "kind", "status", "charged_usd", "started_at", "expires_at", "ended_at"];
const GPU = ["id", "status", "gpu_name", "num_gpus", "location", "price_usd_per_hour", "charged_usd", "started_at", "paid_until", "ended_at"];
const TRAIN = ["id", "status", "name", "base_model", "max_cost_usd", "cost_usd", "created_at", "finished_at"];
const SITE = ["name", "status", "url", "copies", "bytes", "updated_at"];
const OFFER = ["gpu_name", "num_gpus", "gpu_ram_gb", "cpu_cores", "location", "price_usd_per_hour", "rentable"];

async function call(name: string, args: Row, d: PluginDeps): Promise<Row> {
  switch (name) {
    case "get_fleet": {
      const tag = typeof args.tag === "string" ? args.tag.trim().toLowerCase() : "";
      const all = (await d.fleet()).nodes
        .filter((n) => !n.archived)
        .filter((n) => !tag || (Array.isArray(n.tags) && n.tags.includes(tag)))
        .filter((n) => args.online_only !== true || n.online === true);
      const nodes = all.slice(0, MAX_ROWS).map((n) => {
        const e = (n.earned_usd ?? {}) as Row;
        return {
          ...pick(n, NODE),
          ram_gb: typeof n.ram_bytes === "number" ? Math.round(n.ram_bytes / 1e9) : null,
          earned_usd: { last_24h: e.h24 ?? 0, last_30d: e.d30 ?? 0, all_time: e.all ?? 0 },
        };
      });
      return { count: all.length, online: all.filter((n) => n.online === true).length, nodes };
    }
    case "get_workloads": {
      const keep = (r: Row) => args.active_only !== true || !ENDED.has(String(r.status));
      const rows = (list: Row[], keys: string[]) => list.filter(keep).slice(0, MAX_ROWS).map((r) => pick(r, keys));
      const [boxes, gpus, jobs] = await Promise.all([d.rentals(), d.gpuRentals(), d.training()]);
      return { boxes: rows(boxes, RENTAL), gpus: rows(gpus, GPU), training: rows(jobs, TRAIN) };
    }
    case "get_hosted_sites":
      return { sites: (await d.sites()).slice(0, MAX_ROWS).map((s) => pick(s, SITE)) };
    case "find_gpus": {
      const limit = Math.min(20, Math.max(1, Math.trunc(Number(args.limit) || 10)));
      const r = await d.offers({ ...given(args, ["gpu", "num_gpus", "min_gpu_ram_gb", "max_usd_per_hour"]), limit });
      return { offers: r.offers.slice(0, limit).map((o) => pick(o, OFFER)) };
    }
    case "get_balance": {
      const n = Number((await d.balance())?.total_spendable_usd ?? Number.NaN);
      if (Number.isFinite(n)) return { spendable_usd: n };
      return { spendable_usd: null, note: "No compute balance on this account yet, or it could not be read just now." };
    }
    default:
      throw new Error(`unhandled tool ${name}`);
  }
}

type Rpc = { id?: unknown; method?: unknown; params?: unknown };

/** One JSON-RPC message; null for a notification, which gets no answer. */
export async function handlePluginRpc(m: Rpc, deps: PluginDeps): Promise<Row | null> {
  const id = m.id;
  if (id === undefined) return null;
  const ok = (result: Row) => ({ jsonrpc: "2.0", id, result });
  const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });
  const params = (m.params && typeof m.params === "object" ? m.params : {}) as Row;
  switch (m.method) {
    case "initialize":
      return ok({
        protocolVersion: PLUGIN_PROTOCOL,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "c0mpute-plugin", title: "c0mpute", version: PLUGIN_VERSION },
        instructions:
          "Read-only view of the signed-in person's c0mpute account: their nodes, workloads, hosted sites and balance, plus GPUs available to rent. Nothing here changes anything or spends money. If asked to rent, stop, delete, pay or change something, say this plugin cannot and point them to https://c0mpute.com/account.",
      });
    case "ping":
      return ok({});
    case "tools/list":
      return ok({ tools: PLUGIN_TOOLS });
    case "tools/call": {
      const name = String(params.name ?? "");
      if (!PLUGIN_TOOLS.some((t) => t.name === name)) return fail(-32602, `unknown tool: ${name}`);
      const args = (params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments) ? params.arguments : {}) as Row;
      try {
        const data = await call(name, args, deps);
        return ok({ content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data, isError: false });
      } catch (e) {
        // The reason goes to our log; the caller is not shown internals.
        console.error(`plugin tool ${name} failed`, e);
        return ok({ content: [{ type: "text", text: "c0mpute could not read that just now. Try again in a minute." }], isError: true });
      }
    }
    default:
      return fail(-32601, "method not found");
  }
}
