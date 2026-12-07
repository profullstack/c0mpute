// MCP tools for the Grid gateway (DIP 0054): API keys with spend caps,
// allowed models, teams and per-model usage. Same rules as the REST API.

import { MARKUP } from "../ai/text";
import type { GridService } from "./service";

const keyId = { type: "string", description: "The key id (16 hex characters) from grid_keys" };
const policyProps = {
  monthly_cap_usd: { type: ["number", "null", "string"], description: 'USD per calendar month (UTC); null or "none" for no cap. A new key given none is capped at $25.' },
  allowed_models: { type: "array", items: { type: "string" }, description: 'Model ids or patterns ("auto:*", "qwen3*"); [] for every model' },
  org_id: { type: ["string", "null"], description: "Attach the key to a team (org_...) so it also counts against the team cap; null to detach" },
  fallback: { type: "string", enum: ["off", "paid"], description: `"paid": c0mpute first, then OpenAI or Claude (plain chats and tool calls), billed to you at ${MARKUP}x list price` },
};

export const GRID_TOOLS = [
  {
    name: "grid_keys",
    description: "Your c0mpute API keys with their Grid spend policy (monthly cap, allowed models, team, paid fallback) and what each spent this month.",
    inputSchema: { type: "object", properties: {} },
    annotations: { title: "My API keys and caps", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "grid_key_create",
    description: "Create an API key for /v1/chat/completions and /v1/messages with a spend policy in one step. The key is shown once. With no monthly_cap_usd it is capped at $25 a month; pass null (or \"none\") for no cap.",
    inputSchema: { type: "object", properties: { label: { type: "string" }, ...policyProps } },
    annotations: { title: "Create a capped API key", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "grid_key_policy",
    description: "Set (merge) a key's spend policy: monthly_cap_usd, allowed_models, org_id, fallback. Calls over the cap get HTTP 429, other models HTTP 403. clear: true removes the policy.",
    inputSchema: { type: "object", properties: { id: keyId, clear: { type: "boolean" }, ...policyProps }, required: ["id"] },
    annotations: { title: "Set a key's spend policy", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "grid_usage",
    description: 'Per-model usage and cost for a month: scope "account" (every key), "key:<id>" or "org:<id>"; month YYYY-MM (default this month).',
    inputSchema: { type: "object", properties: { scope: { type: "string" }, month: { type: "string" } } },
    annotations: { title: "Usage by model", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "grid_orgs",
    description: "Your teams (orgs): id, name, your role, monthly cap.",
    inputSchema: { type: "object", properties: {} },
    annotations: { title: "My teams", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "grid_org_create",
    description: "Create a team with an optional monthly cap; keys attached to it (grid_key_policy org_id) count against it. You become its owner.",
    inputSchema: { type: "object", properties: { name: { type: "string" }, monthly_cap_usd: { type: ["number", "null"] } }, required: ["name"] },
    annotations: { title: "Create a team", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "grid_org_member_add",
    description: "Add a member to a team by c0mpute account id or DID (owner/admin only; only the owner adds admins).",
    inputSchema: { type: "object", properties: { org_id: { type: "string" }, user_id: { type: "string" }, did: { type: "string" }, role: { type: "string", enum: ["member", "admin"] } }, required: ["org_id"] },
    annotations: { title: "Add a team member", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
] as const;

export const GRID_TOOL_NAMES = new Set<string>(GRID_TOOLS.map((t) => t.name));

const usd = (n: number | null | undefined) => (n == null ? "no cap" : `$${Number(n).toFixed(n < 1 ? 4 : 2)}`);

export async function gridTool(name: string, args: Record<string, unknown>, userId: string, svc: GridService): Promise<{ text: string; isError?: boolean }> {
  try {
    if (name === "grid_keys") {
      const keys = await svc.keys(userId);
      if (!keys.length) return { text: "no API keys yet (grid_key_create)" };
      return {
        text: keys
          .map((k) => {
            const p = k.policy;
            const rules = p ? [`cap ${usd(p.monthly_cap_usd)}`, p.allowed_models.length ? `models ${p.allowed_models.join(",")}` : "all models", p.org_id ? `team ${p.org_id}` : null, p.fallback === "paid" ? "paid fallback" : null].filter(Boolean).join(" · ") : "no policy (unlimited)";
            return `${k.id} ${k.label} (${k.prefix}…) · ${rules} · spent ${usd(k.spent_usd)} in ${k.month}`;
          })
          .join("\n"),
      };
    }
    if (name === "grid_key_create") {
      const r = await svc.createKey(userId, args);
      return { text: `key ${r.id}: ${r.key}\n(shown once)${r.policy ? `\npolicy: ${JSON.stringify(r.policy)}` : ""}\nClaude Code: ANTHROPIC_BASE_URL=https://c0mpute.com ANTHROPIC_AUTH_TOKEN=${r.key}` };
    }
    if (name === "grid_key_policy") {
      const id = String(args.id ?? "");
      if (args.clear === true) {
        const r = await svc.clearPolicy(userId, id);
        return { text: r.ok ? `policy removed from ${id} (unlimited)` : `${id} had no policy` };
      }
      const { id: _i, clear: _c, ...patch } = args;
      const r = await svc.setPolicy(userId, id, patch);
      return { text: `${id}: ${JSON.stringify(r.policy)}; spent ${usd(r.spent_usd)} this month, ${r.remaining_usd == null ? "no cap" : `${usd(r.remaining_usd)} left`}, resets ${r.resets_at}` };
    }
    if (name === "grid_usage") {
      const r = await svc.usage(userId, typeof args.scope === "string" && args.scope ? args.scope : "account", typeof args.month === "string" && args.month ? args.month : undefined);
      const lines = r.models.map((m) => `${m.model} via ${m.provider}: ${m.requests} calls, ${m.prompt_tokens}+${m.completion_tokens} tokens, ${usd(m.cost_usd)}`);
      return { text: [`${r.scope} ${r.month}: ${r.totals.requests} calls, ${usd(r.totals.cost_usd)}${r.cap_usd != null ? ` of ${usd(r.cap_usd)}` : ""}`, ...lines].join("\n") };
    }
    if (name === "grid_orgs") {
      const orgs = await svc.orgs(userId);
      return { text: orgs.length ? orgs.map((o) => `${o.id} ${o.name} · ${o.role} · cap ${usd(o.monthly_cap_usd)}`).join("\n") : "no teams yet (grid_org_create)" };
    }
    if (name === "grid_org_create") {
      const o = await svc.createOrg(userId, args);
      return { text: `team ${o.id} "${o.name}", cap ${usd(o.monthly_cap_usd)}. Attach keys with grid_key_policy {"id": "<key id>", "org_id": "${o.id}"}.` };
    }
    if (name === "grid_org_member_add") {
      const r = await svc.addMember(userId, String(args.org_id ?? ""), args);
      return { text: `${r.user_id} is now ${r.role} of ${String(args.org_id)}` };
    }
    return { text: `unknown tool: ${name}`, isError: true };
  } catch (e) {
    return { text: e instanceof Error ? e.message : String(e), isError: true };
  }
}
