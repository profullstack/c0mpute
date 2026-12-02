// Shared pieces of the c0mpute tools HTTP API: the catalog document, the
// connection create/validate step, and error shaping.

import { env, siteUrl } from "../chat/server";
import { CONNECTION_PRICE_USD, FREE_CALLS_PER_DAY, filterTools, INSTANT_COST_USD, listParam, publicTool, TOOLS, type ToolSpec } from "./catalog";
import { ToolNetError } from "./net";
import { PROVIDERS, providerStatus, PROVIDER_IDS } from "./providers";
import { ToolStoreError } from "./store";
import { ConnectionsKeyError } from "./crypto";
import { TOOLKITS } from "./toolkits/specs";

export const apiError = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) =>
  new Response(JSON.stringify({ error: { code, message, status, ...extra } }), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

export function errorResponse(e: unknown): Response {
  if (e instanceof ToolStoreError || e instanceof ToolNetError) return apiError(e.status, "bad_request", e.message);
  if (e instanceof ConnectionsKeyError) return apiError(503, "not_configured", e.message);
  console.error("tools api:", e);
  return apiError(500, "internal", e instanceof Error ? e.message : String(e));
}

export function toolFilterFrom(url: URL) {
  return {
    patterns: listParam(url.searchParams.getAll("tool").concat(url.searchParams.getAll("tools"))),
    providers: listParam(url.searchParams.getAll("provider").concat(url.searchParams.getAll("providers"))),
    tags: listParam(url.searchParams.getAll("tag").concat(url.searchParams.getAll("tags"))),
  };
}

/** The public catalog (GET /v1/tools). `available` marks what the signed-in caller can run now. */
export function catalogDoc(tools: ToolSpec[], available?: Set<string>) {
  const site = siteUrl();
  return {
    object: "list",
    data: tools.map((t) => ({ ...publicTool(t, env), ...(available ? { available: available.has(t.name) } : {}) })),
    toolkits: TOOLKITS,
    providers: PROVIDER_IDS.map((id) => providerStatus(PROVIDERS[id], env)),
    pricing: {
      currency: "USD",
      free_calls_per_day: FREE_CALLS_PER_DAY,
      linked_account_call: CONNECTION_PRICE_USD,
      instant_tools: "our cost plus 20%",
      network_tools: "free: c0mpute.models, c0mpute.rent_menu, c0mpute.status and every profullstack.* tool cost nothing, need no key and never use the daily free calls; c0mpute.ask is billed like a chat turn",
      instant_cost_basis: INSTANT_COST_USD,
      charged_when: "the call succeeds; failed and firewall-blocked-before-run calls are free",
      billing: "your c0mpute compute balance (Infernet usage-charge tools.call), or x402 per call for instant tools without an account",
    },
    endpoints: {
      catalog: `${site}/v1/tools`,
      execute: `${site}/v1/tools/execute`,
      chat: `${site}/v1/chat/completions (c0mpute_tools: ["github.*"])`,
      connections: `${site}/api/v1/connections`,
      mcp: `${site}/api/mcp/tools`,
      docs: `${site}/tools`,
    },
  };
}

export const filteredCatalog = (url: URL) => filterTools(TOOLS, toolFilterFrom(url));

export { createTokenConnection, verifyToken } from "./connections";
