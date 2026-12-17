import { fleetFor } from "@/lib/accounts/server";
import { CORS } from "@/lib/chat/oauth";
import { handleFullMcp } from "@/lib/chat/mcp-http";
import { hasFullPluginGrant } from "@/lib/plugin/full-mcp";
import { publicPush } from "@/lib/chat/push";
import { balanceFor, currentUser, json, pushStore, rateLimit, siteUrl } from "@/lib/chat/server";
import { gpuService } from "@/lib/gpu-cloud/server";
import { handlePluginRpc, PLUGIN_SCOPE, type PluginDeps } from "@/lib/plugin/mcp";
import { rentalsService } from "@/lib/rentals/server";
import { trainService } from "@/lib/train/server";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

const CALLS_PER_HOUR = 300;
const MAX_BATCH = 10;
type Row = Record<string, unknown>;

/** Official plugin endpoint: full OAuth grants use the canonical MCP; older read-only grants remain isolated. */
export async function POST(req: Request) {
  const bearer = /^Bearer\s/i.test(req.headers.get("authorization") ?? "");
  const fullUser = bearer ? await currentUser(req, { oauth: true }) : null;
  if (fullUser && hasFullPluginGrant(fullUser)) return handleFullMcp(req, fullUser, true);
  const user = bearer ? await currentUser(req, { scope: PLUGIN_SCOPE }) : null;
  if (!user) {
    return json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "Sign in to c0mpute" } }, 401, {
      ...CORS,
      "www-authenticate": `Bearer realm="c0mpute", resource_metadata="${siteUrl()}/.well-known/oauth-protected-resource/api/plugin/mcp", scope="mcp"`,
      "access-control-expose-headers": "www-authenticate",
    });
  }
  const body: unknown = await req.json().catch(() => null);
  const batch: unknown[] = Array.isArray(body) ? body : [body];
  if (!batch.length || batch.length > MAX_BATCH || batch.some((m) => !m || typeof m !== "object" || Array.isArray(m))) {
    return json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request" } }, 400, CORS);
  }
  for (const m of batch as Row[]) {
    // Its own hourly window, so looking does not use up the person's chats.
    if (m.method === "tools/call" && !rateLimit(`plugin:${user.id}`, CALLS_PER_HOUR).ok) {
      return json({ jsonrpc: "2.0", id: m.id ?? null, error: { code: -32000, message: "Too many requests this hour. Try again later." } }, 429, CORS);
    }
  }
  const buyer = { id: user.id, coinpay_sub: user.coinpay_sub ?? null };
  const rows = (v: unknown) => v as Row[];
  const deps: PluginDeps = {
    fleet: async () => ({ nodes: rows((await fleetFor(user.id)).nodes) }),
    rentals: async () => rows(await rentalsService().list(buyer)),
    gpuRentals: async () => rows(await gpuService().list(buyer)),
    training: async () => rows(await trainService().list(buyer)),
    sites: async () => rows((await pushStore().pushes(user.id, "hosting")).map((p) => publicPush(p))),
    offers: async (q) => ({ offers: rows((await gpuService().offers(q)).offers) }),
    balance: async () => (await balanceFor(user.coinpay_sub)) as Row | null,
  };
  const out = (await Promise.all((batch as Row[]).map((m) => handlePluginRpc(m, deps)))).filter(Boolean);
  if (!out.length) return new Response(null, { status: 202, headers: CORS });
  return json(Array.isArray(body) ? out : out[0], 200, { ...CORS, "cache-control": "no-store" });
}

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}

export async function GET() {
  return new Response(null, { status: 405, headers: { allow: "POST", ...CORS } });
}
