import { handleRpc } from "@/lib/chat/mcp";
import { serviceCtx } from "@/lib/store/server";
import { CORS } from "@/lib/chat/oauth";
import { addPlugin, catalogFor, connectLink, hasEnabledPlugins, readPatch, runPluginChat, updatePlugin } from "@/lib/chat/plugins";
import { randomBytes } from "node:crypto";
import { gallery } from "@/lib/gallery/server";
import { aiTextDeps } from "@/lib/ai/server";
import { aiText } from "@/lib/ai/text";
import { experts } from "@/lib/experts/catalog";
import { expertPriceUsd, expertsConfig } from "@/lib/experts/config";
import { expertAnswer, expertsService } from "@/lib/experts/server";
import { rentalsService } from "@/lib/rentals/server";
import { gpuService } from "@/lib/gpu-cloud/server";
import { trainService } from "@/lib/train/server";
import { marketerService } from "@/lib/marketer/server";
import { builderService } from "@/lib/builder/server";
import { doofboxService } from "@/lib/doofbox/server";
import { dbadminService } from "@/lib/dbadmin/server";
import { dbmlService, staticAnswer } from "@/lib/dbml/server";
import { accountStore, fleetFor, fleetService } from "@/lib/accounts/server";
import { isFleetAction, runAction, selectNodes } from "@/lib/accounts/fleet";
import { alertsView, saveAlerts, testAlert } from "@/lib/accounts/alerts-api";
import { earningsStore } from "@/lib/earnings/server";
import { isNetworkOperator, opBan, opBans, opKick, opUnban } from "@/lib/network/server";
import { connectList, startRun, workspaceService } from "@/lib/workspace/server";
import { sandboxProcesses, sandboxService, sandboxTokens } from "@/lib/sandbox/server";
import { gridService } from "@/lib/grid/server";
import { roomService } from "@/lib/rooms/server";
import { recordUsage } from "@/lib/leaderboard/server";
import { clientIp, convoStore, env, infernetFor, json, liveStore, manualRateLimit, ownsJob, pluginStore, pushStore, recordJob, siteUrl } from "@/lib/chat/server";
import { billingSubject } from "@/lib/chat/billed-subject";
import { callerFor, toolDeps } from "@/lib/tools/server";
import { moshEnabled } from "@/lib/mosh/chat";
import { chatMosh } from "@/lib/mosh/server";

import type { currentUser } from "@/lib/chat/server";
import { withMcpOAuthMetadata } from "@/lib/plugin/full-mcp";
import { earningsService } from "@/lib/earnings/pnl-server";
import { parseWindow, summarize } from "@/lib/earnings/pnl";

type AuthorizedUser = NonNullable<Awaited<ReturnType<typeof currentUser>>>;

/** Single authenticated dispatcher for both remote MCP entry points. */
export async function handleFullMcp(req: Request, user: AuthorizedUser, plugin = false) {
  const body = await req.json().catch(() => null);
  if (!body) return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }, 400, CORS);
  const batch = Array.isArray(body) ? body : [body];
  // A message must be an object; anything else is an invalid request, not a crash.
  if (batch.length === 0 || (plugin && batch.length > 10) || batch.some((m) => !m || typeof m !== "object" || Array.isArray(m))) {
    return json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request" } }, 400, CORS);
  }
  const calls = batch.filter((m) => m?.method === "tools/call").length;
  for (let i = 0; i < calls; i++) {
    // No automatic cap; a manual restriction only (lib/chat/server.ts manualRateLimit).
    if (!manualRateLimit("mcp", user.id).ok) {
      return json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "rate limit: too many tool calls this hour" } }, 429, CORS);
    }
  }
  // One count per tool call for the public leaderboard: the tool name, never its arguments.
  for (const m of batch) if (m?.method === "tools/call") recordUsage(user.id, "mcp", (m.params as { name?: unknown } | undefined)?.name);
  // Billed to this person's compute balance, same as the HTTP chat API.
  const upstream = infernetFor(billingSubject(user));
  const plugins = {
    store: pluginStore(),
    site: siteUrl(),
    catalog: () => catalogFor(siteUrl()),
    add: (userId: string, target: string, opts?: { apiKey?: string | null; title?: string | null }) => addPlugin(userId, target, undefined, opts),
    update: (userId: string, slug: string, body: Record<string, unknown>) => updatePlugin(userId, slug, readPatch(body)),
    connectLink,
    hasEnabled: (userId: string) => hasEnabledPlugins(userId),
    run: runPluginChat,
  };
  const out = (await Promise.all(batch.map(async (m) => {
    const result = await handleRpc(m, { user, upstream, push: pushStore(), plugins, signal: req.signal, convos: convoStore(), jobs: { record: (u, k, j) => recordJob(u, k, j), owns: ownsJob }, gallery: gallery(), decide: { ask: (b) => aiText(aiTextDeps(), { id: user.id, coinpay_sub: user.coinpay_sub ?? null }, b), newIdem: () => randomBytes(12).toString("base64url") }, experts: { list: () => experts(), price: (m) => expertPriceUsd(m.pricing.monthly_usd, expertsConfig()), ask: expertAnswer, status: (u) => expertsService().status(u), startTrial: (u) => expertsService().startTrial(u) }, fleet: fleetDeps(user), network: networkDeps(user), workspace: { connectList, start: startRun, view: (u, i, a) => workspaceService().view(u, i, a) }, sandboxes: sandboxService(), sandboxExtras: { processes: sandboxProcesses(), tokens: sandboxTokens() }, grid: gridService(), rooms: roomService(), live: { store: liveStore(), site: siteUrl() }, rentals: rentalsService(), ip: clientIp(req), gpus: gpuService(), train: trainService(), marketers: marketerService(), builders: builderService(), doofbox: doofboxService(), dbadmins: dbadminService(), dbml: { service: dbmlService(), rules: () => staticAnswer("rules"), syntax: () => String(staticAnswer("syntax")) }, tools: { caller: callerFor(user, { mcp: true }), deps: toolDeps() }, store: serviceCtx(user), mosh: moshEnabled(env) ? chatMosh({ id: user.id, coinpay_sub: user.coinpay_sub ?? null }) : null });
    return plugin && m.method === "tools/list" ? withMcpOAuthMetadata(result) : result;
  }))).filter(Boolean);
  if (out.length === 0) return new Response(null, { status: 202, headers: CORS });
  return json(Array.isArray(body) ? out : out[0], 200, CORS);
}

/** Network operator tools for this caller, audit-logged as "mcp"; refused unless they are a network operator. */
function networkDeps(user: { id: string; name: string | null; did: string | null; coinpay_sub: string | null }) {
  let op: Promise<boolean> | null = null;
  const u = { id: user.id, name: user.name, did: user.did, coinpay_sub: user.coinpay_sub };
  return {
    isOperator: () => (op ??= isNetworkOperator(user)),
    kick: (body: { node?: unknown; reason?: unknown; cooldown_s?: unknown }) => opKick(u, "mcp", body),
    ban: (body: { node?: unknown; reason?: unknown; duration?: unknown }) => opBan(u, "mcp", body),
    unban: (body: { node?: unknown }) => opUnban(u, "mcp", body),
    bans: (all: boolean) => opBans(all),
  };
}

/** Fleet tools for this caller: the same actions as POST /api/v1/fleet/actions, audit-logged as "mcp". */
function fleetDeps(user: { id: string; coinpay_sub: string | null; did: string | null; name: string | null }) {
  return {
    site: siteUrl(),
    fleet: (userId: string) => fleetFor(userId),
    account: async () => ({ coinpay: !!user.coinpay_sub, did: user.did, name: user.name, sign_in: null }),
    earnings: async (window: unknown, detail: boolean) => {
      const doc = await earningsService().doc({ id: user.id, coinpay_sub: user.coinpay_sub ?? null }, parseWindow(typeof window === "string" ? window : null));
      return detail ? doc : summarize(doc);
    },
    action: async (userId: string, body: { action: string; nodes?: unknown; tag?: unknown; all?: unknown; args?: Record<string, unknown> }) => {
      if (!isFleetAction(body.action)) return { error: "action: pause, resume, update, restart, models, house-models, uncensored, hosting, storage, name, rename, tag, untag, set-tags, cost or unlink" };
      const f = await fleetFor(userId);
      const targets = selectNodes(f.nodes, body);
      if (typeof targets === "string") return { error: targets };
      if (!targets.length) return { error: "no nodes matched" };
      return runAction({ userId, actor: "mcp", action: body.action, args: body.args ?? {}, targets, fleet: fleetService(), accounts: accountStore(), earnings: earningsStore() });
    },
    alerts: {
      get: (userId: string) => alertsView(userId),
      set: (userId: string, patch: Record<string, unknown>) => saveAlerts(userId, patch),
      test: (userId: string) => testAlert(userId),
    },
  };
}

