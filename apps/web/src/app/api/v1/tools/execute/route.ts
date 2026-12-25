import { bearer, currentUser, env, json, rateLimit, clientIp, sameOrigin, siteUrl } from "@/lib/chat/server";
import { CAPTCHA_KEY_SCOPE, captchaKeyMayRun, resolveTool, toolByName } from "@/lib/tools/catalog";
import { apiError } from "@/lib/tools/api";
import { executeTool } from "@/lib/tools/service";
import { callerFor, toolDeps } from "@/lib/tools/server";
import { paymentHeader, paymentRequired, settle, x402Config } from "@/lib/tools/x402";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, content-type, x-payment, payment-signature", "access-control-expose-headers": "payment-required, payment-response, x-payment-response" };

/**
 * POST /api/v1/tools/execute (alias /v1/tools/execute): run one tool, no model.
 *   Authorization: Bearer c0k_...   { tool, args, connection_id? }
 *   200 { ok: true, call_id, tool, result, cost_usd, free, free_left, connection_id, verdict, duration_ms }
 *   4xx/5xx { ok: false, call_id, tool, code, error, ... }   (402: free calls used and no balance)
 * The first 25 successful calls per c0mpute account per UTC day are free,
 * shared across API keys and MCP sessions; later successes are metered.
 *
 * Free tools (`free: true` in the catalog: c0mpute.models/rent_menu/status and
 * profullstack.*) run with or without a key, cost nothing and never use the
 * daily free calls; keyless callers are rate-limited per IP.
 *
 * Without an account: instant tools can be paid per call with x402 (USDC via
 * CoinPay). No Authorization -> 402 with the offer; retry with X-PAYMENT.
 */
export async function POST(req: Request) {
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body.tool !== "string") return apiError(400, "bad_request", 'body: { "tool": "nichedb.search", "args": { ... }, "connection_id"?: "conn_..." }');
  const args = body.args === undefined ? {} : body.args;
  if (!args || typeof args !== "object" || Array.isArray(args)) return apiError(400, "bad_request", "args must be an object");
  const connectionId = typeof body.connection_id === "string" ? body.connection_id : null;

  let user = await currentUser(req, { scope: "inference" });
  // A captcha-only key: the account's owner made it, so it reaches their linked solver keys, but only through captcha-buster.
  let captchaOnly = false;
  if (!user && bearer(req)) {
    user = await currentUser(req, { scope: CAPTCHA_KEY_SCOPE });
    captchaOnly = !!user;
    if (captchaOnly && !captchaKeyMayRun(body.tool)) return apiError(403, "forbidden", "this key only runs captcha-buster.solve");
  }
  if (!user && !bearer(req)) {
    // Free network tools (c0mpute.models, profullstack.*): no account, no payment; rate-limited per IP.
    const ft = toolByName(body.tool);
    if (ft?.free) {
      const rl = rateLimit(`tools-free:${clientIp(req)}`, Number(env("C0MPUTE_FREE_TOOLS_RPH")) > 0 ? Number(env("C0MPUTE_FREE_TOOLS_RPH")) : 120);
      if (!rl.ok) return json({ error: { code: "slow_down", message: "too many free tool calls this hour from this address; send a c0k_ key for more" } }, 429, { "retry-after": String(rl.retryAfter), ...CORS });
      const r = await executeTool(toolDeps(), { owner: "anon:free", subject: null, connections: false }, { tool: ft.name, args: args as Record<string, unknown>, via: "free", signal: req.signal });
      return json(r, r.ok ? 200 : r.status, CORS);
    }
  }
  if (!user) {
    const t = resolveTool(body.tool, args);
    const cfg = x402Config(env);
    if (bearer(req) || !t || t.needs_connection || !cfg) {
      return json({ error: { code: "unauthorized", message: "send Authorization: Bearer c0k_... (https://c0mpute.com/account)" + (t && !t.needs_connection && cfg ? ", or pay this call with x402 (X-PAYMENT)" : "") } }, 401, { "www-authenticate": 'Bearer realm="c0mpute"', ...CORS });
    }
    const rl = rateLimit(`tools-x402:${clientIp(req)}`, 600);
    if (!rl.ok) return json({ error: { code: "slow_down", message: "too many calls this hour" } }, 429, { "retry-after": String(rl.retryAfter), ...CORS });
    if (!paymentHeader(req)) return withCors(paymentRequired(t, cfg, siteUrl()));
    const paid = await settle(req, t, cfg, siteUrl());
    if (!paid.ok) return withCors(paymentRequired(t, cfg, siteUrl(), `payment refused: ${paid.reason}`));
    const r = await executeTool(toolDeps(), { owner: `x402:${paid.payer ?? "anonymous"}`, subject: null, connections: false, prepaid: true }, { tool: body.tool, args: args as Record<string, unknown>, via: "x402" });
    return json(r, r.ok ? 200 : r.status, { "payment-response": paid.header, "x-payment-response": paid.header, ...CORS });
  }
  if (!sameOrigin(req)) return apiError(403, "forbidden", "cross-site request refused");
  const rl = rateLimit(`tools:${user.id}`, Number(env("C0MPUTE_TOOLS_RPH")) > 0 ? Number(env("C0MPUTE_TOOLS_RPH")) : 600);
  if (!rl.ok) return json({ error: { code: "slow_down", message: "too many tool calls this hour" } }, 429, { "retry-after": String(rl.retryAfter) });
  const r = await executeTool(toolDeps(), callerFor(user, { mcp: captchaOnly }), { tool: body.tool, args: args as Record<string, unknown>, connection_id: connectionId, via: "api", signal: req.signal });
  return json(r, r.ok ? 200 : r.status, !r.ok && r.retry_after ? { "retry-after": String(r.retry_after) } : {});
}

function withCors(res: Response) {
  for (const [k, v] of Object.entries(CORS)) res.headers.set(k, v);
  return res;
}

export function OPTIONS() {
  return new Response(null, { status: 204, headers: { ...CORS, "access-control-allow-methods": "POST, OPTIONS" } });
}
