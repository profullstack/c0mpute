// MCP (JSON-RPC 2.0, Streamable HTTP with plain JSON responses) for c0mpute chat.
// Tools: chat, list_models, whoami, promo_video, promo_status. Auth is the same
// c0k_ API key as the REST API.
import { StatsTracker, statsSummary } from "./live-stats";
import { chatText, listModels, parseChatRequest, type ChatMessage, type ChatRequest, type Upstream } from "./completions";
import { commandRows } from "./command-registry";
import { describePromoProgress, sanitizePromoProgress, PROMO_STYLES } from "./promo";
import { parsePublicPromoRequest } from "./promo-guard";
import { HOSTING_TOOL_NAMES, HOSTING_TOOLS, hostingTool } from "./push-mcp";
import { CONVO_ID, type ConvoStore } from "./convo-store";
import type { PushStore } from "./push";
import { describeSteps, PLUGIN_TOOL_NAMES, PLUGIN_TOOLS, pluginTool, type PluginMcpDeps } from "./plugin-mcp";
import type { PluginEvent } from "./plugin-shared";
import { moshChatText, type MoshDeps } from "../mosh/chat";
import { GALLERY_TOOL_NAMES, GALLERY_TOOLS, galleryTool } from "../gallery/mcp";
import type { GalleryService } from "../gallery/service";
import { REFERRAL_TOOL_NAMES, REFERRAL_TOOLS, referralTool } from "../referrals-mcp";
import { LIVE_TOOL_NAMES, LIVE_TOOLS, liveTool, type LiveMcpDeps } from "../live/mcp";
import { FLEET_TOOL_NAMES, FLEET_TOOLS, fleetTool, type FleetMcpDeps } from "../accounts/mcp";
import { NETWORK_TOOL_NAMES, NETWORK_TOOLS, networkTool, type NetworkMcpDeps } from "../network/mcp";
import { WORKSPACE_TOOL_NAMES, WORKSPACE_TOOLS, workspaceTool, type WorkspaceMcpDeps } from "../workspace/mcp";
import { SANDBOX_TOOL_NAMES, SANDBOX_TOOLS, sandboxTool } from "../sandbox/mcp";
import type { SandboxExtras } from "../sandbox/mcp";
import { GRID_TOOL_NAMES, GRID_TOOLS, gridTool } from "../grid/mcp";
import { ROOM_TOOL_NAMES, ROOM_TOOLS, roomTool } from "../rooms/mcp";
import type { RoomService } from "../rooms/service";
import type { GridService } from "../grid/service";
import type { SandboxService } from "../sandbox/service";
import { EXPERTS_TOOL_NAMES, EXPERTS_TOOLS, expertsTool, type ExpertsMcpDeps } from "../experts/mcp";
import { DECIDE_TOOL_NAMES, DECIDE_TOOLS, decideTool, type DecideDeps } from "../ai/decide";
import { RENTAL_TOOL_NAMES, RENTAL_TOOLS, rentalTool } from "../rentals/mcp";
import { GPU_TOOL_NAMES, GPU_TOOLS, gpuTool } from "../gpu-cloud/mcp";
import type { GpuService } from "../gpu-cloud/service";
import { TRAIN_TOOL_NAMES, TRAIN_TOOLS, trainTool } from "../train/mcp";
import type { TrainService } from "../train/service";
import type { RentalsService } from "../rentals/service";
import { MARKETER_TOOL_NAMES, MARKETER_TOOLS, marketerTool } from "../marketer/mcp";
import { BUILDER_TOOL_NAMES, BUILDER_TOOLS, builderTool } from "../builder/mcp";
import type { BuilderService } from "../builder/service";
import { DOOFBOX_TOOL_NAMES, DOOFBOX_TOOLS, doofboxTool } from "../doofbox/mcp";
import type { DoofboxService } from "../doofbox/service";
import { DBADMIN_TOOL_NAMES, DBADMIN_TOOLS, dbadminTool } from "../dbadmin/mcp";
import type { DbadminService } from "../dbadmin/service";
import { DBML_TOOL_NAMES, DBML_TOOLS, dbmlTool, type DbmlMcpDeps } from "../dbml/mcp";
import type { MarketerService } from "../marketer/service";
import { TOOLS_ADMIN_MCP, TOOLS_ADMIN_NAMES, toolsAdminMcp } from "../tools/mcp";
import type { Caller, ServiceDeps } from "../tools/service";
import { STORE_TOOL_NAMES, STORE_TOOLS, storeTool } from "../store/mcp";
import type { ServiceCtx as StoreCtx } from "../store/service";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const site = () => (process.env.C0MPUTE_SITE_URL || "https://c0mpute.com").replace(/\/$/, "");

export const PROTOCOL_VERSION = "2025-06-18";

export const TOOLS = [
  {
    name: "chat",
    description:
      "Ask a model running on the c0mpute network (Infernet provider nodes). Returns the answer text. Pass `messages` for a multi-turn conversation, or just `prompt`. " +
      `A prompt may start with a slash command, which the server expands: ${commandRows().map(([u]) => u).join(", ")} ` +
      "(the Agentic Advisor: Finance pack works from the account's chat plugins such as Mercury, CoinPay and QuickBooks, or from pasted CSV; the Agentic Advisor: Marketing pack drafts positioning, campaigns, posts, search advice, emails, funnel analysis and competitor comparisons from what you give it; the Agentic Advisor: Creator pack picks vertical shorts from a timestamped transcript, writes photo carousels and scored SEO articles, audits a site for search and AI answers, checks copy for AI tells and drafts replies in your voice, never posting anything; list: GET https://c0mpute.com/api/v1/chat/commands).",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "The user message. May start with a slash command such as `/analyze <question>` or `/runway`." },
        system: { type: "string", description: "Optional system prompt." },
        messages: {
          type: "array",
          description: "Full conversation instead of prompt: [{role, content}].",
          items: {
            type: "object",
            properties: { role: { type: "string", enum: ["system", "user", "assistant"] }, content: { type: "string" } },
            required: ["role", "content"],
          },
        },
        model: { type: "string", description: "Model id from list_models; omit for any live model." },
        max_tokens: { type: "number" },
        temperature: { type: "number" },
        plugins: { type: "boolean", description: "Use this account's chat plugins (default true when any is on; see chat_plugins_list)." },
        mosh: {
          type: "boolean",
          description:
            "moshscript (moshscript.com), default true: each `$(cmd)` in the prompt runs on the c0mpute network first and its output takes its place, a ```mosh block or a `#!/usr/bin/env moshscript` prompt runs as a script, and the model may run ```mosh blocks itself and continue from their output. Runs are billed to this account ($0.001 + $0.0001/s each). false: plain chat.",
        },
        conversation: {
          type: "string",
          description:
            "Optional: continue a conversation synced to this account (the same history the c0mpute.com chat, TUI and CLI see; ids from chat_conversations). Its messages come first and this turn is saved to it. A new id starts one.",
        },
      },
    },
    annotations: { title: "Ask a network model", readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "list_models",
    description: "Models live on the c0mpute network right now.",
    inputSchema: { type: "object", properties: {} },
    annotations: { title: "List models", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "promo_video",
    description:
      "Start a 20-40 second cartoon promo video (MP4 with narration, background music and captions) for a website, made on the c0mpute network: it reads the site's branding, writes a storyboard, draws keyframes and cuts them together. Takes 5 to 15 minutes; returns a job id. Call promo_status with it until it is done.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "The website to promote (public http/https)." },
        style: { type: "string", enum: PROMO_STYLES, description: "Visual style; default pixar." },
        vertical: { type: "boolean", description: "9:16 for phones instead of 16:9." },
        brief: { type: "string", description: "Optional direction: audience, message, tone." },
      },
      required: ["url"],
    },
    annotations: { title: "Make a promo video", readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: "promo_status",
    description: "Progress of a promo_video job (brand, script, frames, motion, voice, music, render), and the MP4 and SRT links when it is done (fetch them with the same Bearer key).",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    annotations: { title: "Promo video status", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "whoami",
    description: "The signed-in c0mpute account: id, name, CoinPay DID (when CoinPay is connected), and how many nodes it has.",
    inputSchema: { type: "object", properties: {} },
    annotations: { title: "Who am I", readOnlyHint: true, openWorldHint: false },
  },
] as const;

type Rpc = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };
export type McpCtx = {
  user: { id: string; did: string | null; name: string | null; coinpay_sub?: string | null };
  upstream: Upstream;
  push?: PushStore;
  /** c0mpute Live: the live_stream_* tools. */
  live?: LiveMcpDeps;
  /** Chat plugins: the store plus the add/run functions (plugins.ts), when wired. */
  plugins?: PluginMcpDeps & {
    hasEnabled: (userId: string) => Promise<boolean>;
    run: (o: { userId: string; upstream: Upstream; req: ChatRequest; emit: (e: PluginEvent) => void; signal?: AbortSignal; mosh?: MoshDeps | null }) => Promise<{ text: string }>;
  };
  /** moshscript for this person (lib/mosh), when wired: runners and whether the model may run code. */
  mosh?: { deps: MoshDeps; modelRuns: boolean } | null;
  /** The HTTP request's signal: the client hanging up stops the call. */
  signal?: AbortSignal;
  /** The account's synced conversations (convo-store.ts), when wired. */
  convos?: ConvoStore;
  /** Who started which generation job (media-owners.ts), when wired. */
  jobs?: { record: (userId: string, kind: "promo", jobId: unknown) => Promise<void>; owns: (userId: string, jobId: string) => Promise<boolean> };
  /** The gallery ("Get listed"), when wired: gallery_submit, gallery_status, gallery_list. */
  gallery?: GalleryService;
  /** Fleet management (list_my_nodes, my_earnings, fleet_*), when wired. */
  fleet?: FleetMcpDeps;
  /** Network operator tools (network_kick, network_ban, network_unban, network_bans), when wired. */
  network?: NetworkMcpDeps;
  /** Workspaces (connect_list, workspace_files, workspace_run), when wired. */
  workspace?: WorkspaceMcpDeps;
  /** Agent sandboxes (sandbox_create, sandbox_exec, sandbox_files, ...), when wired. */
  sandboxes?: SandboxService;
  /** Sandbox processes and tokens (sandbox_process_*, sandbox_token_create, DIP 0055), when wired. */
  sandboxExtras?: SandboxExtras;
  /** Grid gateway: capped API keys, teams, usage (grid_*), when wired. */
  grid?: GridService;
  /** Group chat rooms (rooms_list, room_create, room_read, room_post, room_invite, room_call), when wired. */
  rooms?: RoomService;
  /** The Experts store (list_experts, ask_expert, experts_status), when wired. */
  experts?: ExpertsMcpDeps;
  /** Typed decisions (decide), when wired: the text call and an idempotency-key maker. */
  decide?: DecideDeps & { newIdem: () => string };
  /** Rent-a-shell / rent-a-desktop (DIP 0038). */
  rentals?: RentalsService;
  /** The caller's IP bucket (chat/server clientIp): the second key a desktop's free minutes count against. */
  ip?: string;
  /** Rent-a-GPU on cloud providers (gpu_offers, rent_gpu, ...). */
  gpus?: GpuService;
  /** Managed fine-tuning (DIP 0056): train_create, train_status, train_list, train_cancel. */
  train?: Pick<TrainService, "create" | "get" | "list" | "cancel">;
  /** Rent-a-marketer (DIP 0039). */
  marketers?: MarketerService;
  /** Rent-a-builder (DIP 0042). */
  builders?: BuilderService;
  /** Doofbox: refurbished compute boxes at 2x parts, deployed as the buyer's node (DIP 0043). */
  doofbox?: DoofboxService;
  /** Rent-a-dbadmin (DIP 0045). */
  dbadmins?: DbadminService;
  /** dbml on the network (DIP 0046): schema tools served by nodes, paid per call. */
  dbml?: DbmlMcpDeps;
  /** c0mpute tools (lib/tools): tools_catalog, tools_run, connections_*. */
  tools?: { caller: Caller; deps: ServiceDeps };
  /** The plugin store (lib/store): store_search, store_install, store_list_installed. */
  store?: StoreCtx;
};

export const CONVO_TOOLS = [
  {
    name: "chat_conversations",
    description: "This account's chat conversations (synced across the c0mpute.com chat, the TUI and the CLI), newest first: id, title, model, last change. Pass an id to chat's `conversation` to continue one.",
    inputSchema: { type: "object", properties: { limit: { type: "number", description: "At most this many (default 20, max 100)." } } },
    annotations: { title: "List conversations", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "chat_conversation",
    description: "One synced conversation's transcript (to recover context after a disconnect, or to read what was said on another device).",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    annotations: { title: "Read a conversation", readOnlyHint: true, openWorldHint: false },
  },
];
const CONVO_TOOL_NAMES = new Set(CONVO_TOOLS.map((t) => t.name));

/**
 * tools/call requests still running, by user and JSON-RPC id, so a client's
 * `notifications/cancelled` (Esc in Claude Code, Stop in a chat app) can
 * interrupt a chat and its plugin tool loop instead of letting it run on.
 */
const inflight = new Map<string, AbortController>();
const inflightKey = (userId: string, id: unknown) => `${userId}\u0000${JSON.stringify(id)}`;

/** Tests: how many calls are running. */
export function inflightCalls(): number {
  return inflight.size;
}

const ok = (id: Rpc["id"], result: unknown) => ({ jsonrpc: "2.0", id: id ?? null, result });
const fail = (id: Rpc["id"], code: number, message: string) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
const text = (t: string, isError = false) => ({ content: [{ type: "text", text: t }], ...(isError ? { isError } : {}) });

/** One JSON-RPC message in, one response out (null for notifications). */
export async function handleRpc(msg: Rpc, ctx: McpCtx): Promise<object | null> {
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) return fail(null, -32600, "invalid request");
  const { id, method, params = {} } = msg;
  const isNotification = id === undefined;
  switch (method) {
    case "initialize":
      return ok(id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "c0mpute", title: "c0mpute", version: "1.1.0" },
        instructions:
          "c0mpute is a peer-to-peer network of everyday computers. hosting_push publishes a website (inline HTML/CSS/JS files) on the network with at least three self-healing copies, free through the shared cloud node when the person has no node of their own; poll hosting_push_status until it is live and give them the url (https://gateway.c0mpute.com/s/<site_id>/). hosting_pushes lists their sites, hosting_push_rm takes one down. chat asks open models on the network (list_models first); with chat plugins on (chat_plugins_list / chat_plugins_add / chat_plugins_update / chat_plugins_remove: any remote MCP server, sign-in by link or an API key) those models can use the plugins' tools. promo_video makes a promo video of a website; poll promo_status. gallery_submit lists something built on c0mpute in the c0mpute gallery (free with the badge or after a 30-day queue, or priority via a CoinPay checkout link); gallery_status follows it. live_stream_create makes a live stream (RTMP server + key for OBS or PairUX, and a watch link); live_streams lists them; live_stream_end deletes one. decide answers typed questions (choice, score, bool) about a state with vote-share confidence instead of text. list_experts / ask_expert reach the c0mpute Experts (security analyst, sales coach, automation engineer, legal info, tax info): the first question starts a 90-day free trial per CoinPay account.",
      });
    case "ping":
      return ok(id, {});
    case "notifications/cancelled": {
      const requestId = (params as { requestId?: unknown }).requestId;
      if (requestId !== undefined) inflight.get(inflightKey(ctx.user.id, requestId))?.abort();
      return null;
    }
    case "tools/list":
      return ok(id, { tools: [...TOOLS, ...REFERRAL_TOOLS, ...(ctx.convos ? CONVO_TOOLS : []), ...(ctx.push ? HOSTING_TOOLS : []), ...(ctx.plugins ? PLUGIN_TOOLS : []), ...(ctx.gallery ? GALLERY_TOOLS : []), ...(ctx.fleet ? FLEET_TOOLS : []), ...(ctx.network ? NETWORK_TOOLS : []), ...(ctx.workspace ? WORKSPACE_TOOLS : []), ...(ctx.sandboxes ? SANDBOX_TOOLS : []), ...(ctx.grid ? GRID_TOOLS : []), ...(ctx.rooms ? ROOM_TOOLS : []), ...(ctx.live ? LIVE_TOOLS : []), ...(ctx.experts ? EXPERTS_TOOLS : []), ...(ctx.decide ? DECIDE_TOOLS : []), ...(ctx.rentals ? RENTAL_TOOLS : []), ...(ctx.gpus ? GPU_TOOLS : []), ...(ctx.train ? TRAIN_TOOLS : []), ...(ctx.marketers ? MARKETER_TOOLS : []), ...(ctx.builders ? BUILDER_TOOLS : []), ...(ctx.doofbox ? DOOFBOX_TOOLS : []), ...(ctx.dbadmins ? DBADMIN_TOOLS : []), ...(ctx.dbml ? DBML_TOOLS : []), ...(ctx.tools ? TOOLS_ADMIN_MCP : []), ...(ctx.store ? STORE_TOOLS : [])] });
    case "tools/call": {
      const name = params.name as string;
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      const stop = new AbortController();
      const key = isNotification ? null : inflightKey(ctx.user.id, id);
      if (key) inflight.set(key, stop);
      const signal = ctx.signal ? AbortSignal.any([ctx.signal, stop.signal]) : stop.signal;
      try {
        if (CONVO_TOOL_NAMES.has(name)) {
          if (!ctx.convos) return fail(id, -32602, `unknown tool: ${name}`);
          if (name === "chat_conversations") {
            const limit = Math.min(100, Math.max(1, Number(args.limit) || 20));
            const list = (await ctx.convos.list(ctx.user.id)).slice(0, limit);
            if (!list.length) return ok(id, text("no conversations on this account yet"));
            return ok(id, text(list.map((c) => `${c.id}  ${new Date(c.updated).toISOString().slice(0, 16)}Z  ${c.model}  ${c.title}`).join("\n")));
          }
          const cid = typeof args.id === "string" ? args.id : "";
          const c = CONVO_ID.test(cid) ? await ctx.convos.get(ctx.user.id, cid) : null;
          if (!c) return ok(id, text(`no conversation ${cid} on this account`, true));
          const lines = c.messages.map((m) => `${m.role === "user" ? "user" : m.role === "assistant" ? "assistant" : m.role}: ${m.content}`);
          return ok(id, text(`# ${c.title} (${c.id}, model ${c.model})\n\n${lines.join("\n\n")}`));
        }
        if (STORE_TOOL_NAMES.has(name)) {
          if (!ctx.store) return fail(id, -32602, `unknown tool: ${name}`);
          const r = await storeTool(name, args, ctx.store);
          return ok(id, text(r.text, r.isError));
        }
        if (TOOLS_ADMIN_NAMES.has(name)) {
          if (!ctx.tools) return fail(id, -32602, `unknown tool: ${name}`);
          const r = await toolsAdminMcp(name, args, ctx.tools.caller, ctx.tools.deps, signal);
          return ok(id, text(r.text, r.isError));
        }
        if (HOSTING_TOOL_NAMES.has(name)) {
          if (!ctx.push) return fail(id, -32602, `unknown tool: ${name}`);
          const r = await hostingTool(name, args, ctx.user.id, ctx.push);
          return ok(id, text(r.text, r.isError));
        }
        if (GALLERY_TOOL_NAMES.has(name)) {
          if (!ctx.gallery) return fail(id, -32602, `unknown tool: ${name}`);
          const r = await galleryTool(name, args, ctx.gallery);
          return ok(id, text(r.text, r.isError));
        }
        if (PLUGIN_TOOL_NAMES.has(name)) {
          if (!ctx.plugins) return fail(id, -32602, `unknown tool: ${name}`);
          const r = await pluginTool(name, args, ctx.user.id, ctx.plugins);
          return ok(id, text(r.text, r.isError));
        }
        if (LIVE_TOOL_NAMES.has(name)) {
          if (!ctx.live) return fail(id, -32602, `unknown tool: ${name}`);
          const r = await liveTool(name, args, { id: ctx.user.id, coinpay_sub: ctx.user.coinpay_sub ?? null }, ctx.live);
          return ok(id, text(r.text, r.isError));
        }
        if (DECIDE_TOOL_NAMES.has(name)) {
          if (!ctx.decide) return fail(id, -32602, `unknown tool: ${name}`);
          const r = await decideTool(args, ctx.decide, ctx.decide.newIdem);
          return ok(id, text(r.text, r.isError));
        }
        if (EXPERTS_TOOL_NAMES.has(name)) {
          if (!ctx.experts) return fail(id, -32602, `unknown tool: ${name}`);
          const r = await expertsTool(name, args, { id: ctx.user.id, coinpay_sub: ctx.user.coinpay_sub ?? null }, ctx.experts, signal);
          return ok(id, text(r.text, r.isError));
        }
        if (RENTAL_TOOL_NAMES.has(name)) {
          if (!ctx.rentals) return fail(id, -32602, `unknown tool: ${name}`);
          const r = await rentalTool(name, args, { id: ctx.user.id, coinpay_sub: ctx.user.coinpay_sub ?? null, ip_bucket: ctx.ip ?? null }, ctx.rentals);
          if (r.image) return ok(id, { content: [{ type: "image", data: r.image.data, mimeType: r.image.mimeType }, { type: "text", text: r.text }], isError: false });
          return ok(id, text(r.text, r.isError));
        }
        if (GPU_TOOL_NAMES.has(name)) {
          if (!ctx.gpus) return fail(id, -32602, `unknown tool: ${name}`);
          const r = await gpuTool(name, args, { id: ctx.user.id, coinpay_sub: ctx.user.coinpay_sub ?? null }, ctx.gpus);
          return ok(id, text(r.text, r.isError));
        }
        if (TRAIN_TOOL_NAMES.has(name)) {
          if (!ctx.train) return fail(id, -32602, `unknown tool: ${name}`);
          const r = await trainTool(name, args, { id: ctx.user.id, coinpay_sub: ctx.user.coinpay_sub ?? null }, ctx.train);
          return ok(id, text(r.text, r.isError));
        }
        if (MARKETER_TOOL_NAMES.has(name)) {
          if (!ctx.marketers) return fail(id, -32602, `unknown tool: ${name}`);
          const r = await marketerTool(name, args, { id: ctx.user.id, coinpay_sub: ctx.user.coinpay_sub ?? null }, ctx.marketers);
          return ok(id, text(r.text, r.isError));
        }
        if (DBADMIN_TOOL_NAMES.has(name)) {
          if (!ctx.dbadmins) return fail(id, -32602, `unknown tool: ${name}`);
          const r = await dbadminTool(name, args, { id: ctx.user.id, coinpay_sub: ctx.user.coinpay_sub ?? null }, ctx.dbadmins);
          return ok(id, text(r.text, r.isError));
        }
        if (DBML_TOOL_NAMES.has(name)) {
          if (!ctx.dbml) return fail(id, -32602, `unknown tool: ${name}`);
          const r = await dbmlTool(name, args, { id: ctx.user.id, coinpay_sub: ctx.user.coinpay_sub ?? null }, ctx.dbml);
          return ok(id, text(r.text, r.isError));
        }
        if (DOOFBOX_TOOL_NAMES.has(name)) {
          if (!ctx.doofbox) return fail(id, -32602, `unknown tool: ${name}`);
          const r = await doofboxTool(name, args, { id: ctx.user.id, coinpay_sub: ctx.user.coinpay_sub ?? null }, ctx.doofbox);
          return ok(id, text(r.text, r.isError));
        }
        if (BUILDER_TOOL_NAMES.has(name)) {
          if (!ctx.builders) return fail(id, -32602, `unknown tool: ${name}`);
          const r = await builderTool(name, args, { id: ctx.user.id, coinpay_sub: ctx.user.coinpay_sub ?? null }, ctx.builders);
          return ok(id, text(r.text, r.isError));
        }
        if (REFERRAL_TOOL_NAMES.has(name)) {
          // ctx.upstream is already bound to this person (their CoinPay sub).
          const r = await referralTool(name, ctx.upstream);
          return ok(id, text(r.text, r.isError));
        }
        if (GRID_TOOL_NAMES.has(name)) {
          if (!ctx.grid) return fail(id, -32602, `unknown tool: ${name}`);
          const r = await gridTool(name, args, ctx.user.id, ctx.grid);
          return ok(id, text(r.text, r.isError));
        }
        if (ROOM_TOOL_NAMES.has(name)) {
          if (!ctx.rooms) return fail(id, -32602, `unknown tool: ${name}`);
          const r = await roomTool(name, args, { id: ctx.user.id, name: ctx.user.name, coinpay_sub: ctx.user.coinpay_sub ?? null }, ctx.rooms, { signal: ctx.signal });
          return ok(id, text(r.text, r.isError));
        }
        if (SANDBOX_TOOL_NAMES.has(name)) {
          if (!ctx.sandboxes) return fail(id, -32602, `unknown tool: ${name}`);
          const r = await sandboxTool(name, args, { id: ctx.user.id, coinpay_sub: ctx.user.coinpay_sub ?? null }, ctx.sandboxes, ctx.sandboxExtras);
          return ok(id, text(r.text, r.isError));
        }
        if (WORKSPACE_TOOL_NAMES.has(name)) {
          if (!ctx.workspace) return fail(id, -32602, `unknown tool: ${name}`);
          const r = await workspaceTool(name, args, ctx.user.id, ctx.workspace);
          return ok(id, text(r.text, r.isError));
        }
        if (NETWORK_TOOL_NAMES.has(name)) {
          if (!ctx.network) return fail(id, -32602, `unknown tool: ${name}`);
          const r = await networkTool(name, args, ctx.network);
          return ok(id, text(r.text, r.isError));
        }
        if (FLEET_TOOL_NAMES.has(name)) {
          if (!ctx.fleet) return fail(id, -32602, `unknown tool: ${name}`);
          const r = await fleetTool(name, args, ctx.user.id, ctx.fleet);
          return ok(id, text(r.text, r.isError));
        }
        if (name === "whoami") {
          const nodes = ctx.fleet ? await ctx.fleet.fleet(ctx.user.id).then((f) => f.totals).catch(() => null) : null;
          return ok(id, text(JSON.stringify({ id: ctx.user.id, did: ctx.user.did, name: ctx.user.name, coinpay: !!ctx.user.coinpay_sub, ...(nodes ? { nodes } : {}) })));
        }
        if (name === "list_models") return ok(id, text((await listModels(ctx.upstream)).join("\n") || "(no models online)"));
        if (name === "promo_video") {
          const req = parsePublicPromoRequest(args);
          if (typeof req === "string") return ok(id, text(req, true));
          const res = await ctx.upstream("/api/chat/promo", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(req),
            signal: AbortSignal.timeout(20_000),
          });
          const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
          if (res.status !== 202 || typeof body.id !== "string") return ok(id, text(typeof body.error === "string" ? body.error : `promo could not start (HTTP ${res.status})`, true));
          await ctx.jobs?.record(ctx.user.id, "promo", body.id);
          return ok(id, text(JSON.stringify({ id: body.id, status: "pending", poll: `${site()}/api/v1/promo/${body.id}`, next: "call promo_status with this id every 30-60 s" })));
        }
        if (name === "promo_status") {
          const jobId = typeof args.id === "string" ? args.id : "";
          if (!UUID.test(jobId)) return ok(id, text("promo_status needs the id promo_video returned", true));
          if (ctx.jobs && !(await ctx.jobs.owns(ctx.user.id, jobId))) return ok(id, text("unknown promo job", true));
          const res = await ctx.upstream(`/api/chat/promo/${jobId}`, { signal: AbortSignal.timeout(20_000) });
          const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
          if (res.status === 404) return ok(id, text(typeof body.error === "string" ? body.error : "unknown promo job", true));
          const p = sanitizePromoProgress(jobId, body);
          if (p.status === "failed") return ok(id, text(`promo failed: ${p.error}`, true));
          const base = `${site()}/api/v1/promo/${jobId}`;
          return ok(id, text(JSON.stringify({
            id: jobId,
            status: p.status,
            seconds: p.seconds,
            progress: describePromoProgress(p),
            ...(p.status === "done" ? { video: `${base}/video`, captions: `${base}/captions`, duration: p.duration, motion: p.motion, title: p.title } : {}),
          })));
        }
        if (name === "chat") {
          let messages: ChatMessage[] = [];
          if (Array.isArray(args.messages) && args.messages.length) messages = args.messages as ChatMessage[];
          else if (typeof args.prompt === "string" && args.prompt) messages = [{ role: "user", content: args.prompt }];
          else return ok(id, text("chat needs `prompt` or `messages`", true));
          // A synced conversation: its history goes first, and the turn is saved to it.
          const convoId = typeof args.conversation === "string" && args.conversation ? args.conversation : null;
          if (convoId && !ctx.convos) return ok(id, text("conversations are not available on this server", true));
          if (convoId && !CONVO_ID.test(convoId)) return ok(id, text("conversation ids are 4-64 of A-Z a-z 0-9 _ -", true));
          const stored = convoId && ctx.convos ? await ctx.convos.get(ctx.user.id, convoId) : null;
          const fresh = messages.slice();
          if (stored) {
            const prior = stored.messages
              .filter((m) => (m.role === "user" || m.role === "assistant" || m.role === "system") && !m.error && m.content)
              .map((m) => ({ role: m.role as ChatMessage["role"], content: m.content }));
            messages = [...prior, ...messages];
          }
          if (typeof args.system === "string" && args.system) messages = [{ role: "system", content: args.system }, ...messages];
          const req = parseChatRequest({ ...args, messages, stream: false });
          if (typeof req === "string") return ok(id, text(req, true));
          let answer: string;
          let shown: string;
          const stats = new StatsTracker(Date.now());
          if (ctx.plugins && args.plugins !== false && (await ctx.plugins.hasEnabled(ctx.user.id))) {
            const events: PluginEvent[] = [];
            const mosh = ctx.mosh?.modelRuns && args.mosh !== false ? ctx.mosh.deps : null;
            const r = await ctx.plugins.run({ userId: ctx.user.id, upstream: ctx.upstream, req, emit: (e) => events.push(e), signal, mosh });
            answer = r.text;
            shown = r.text + describeSteps(events);
          } else if (ctx.mosh && args.mosh !== false) {
            const events: PluginEvent[] = [];
            const r = await moshChatText({
              messages: req.messages,
              deps: ctx.mosh.deps,
              modelRuns: ctx.mosh.modelRuns,
              signal,
              emit: (e) => events.push(e),
              complete: (msgs) => chatText(ctx.upstream, { ...req, messages: msgs }, signal),
            });
            answer = r.text;
            shown = r.text + describeSteps(events);
            stats.model = r.model;
          } else {
            const r = await chatText(ctx.upstream, req, signal);
            answer = r.text;
            shown = r.text;
            stats.model = r.model;
          }
          stats.text(answer);
          // How long it took and how much it wrote (tokens ~ chars/4 unless
          // reported), as a second content item so the answer stays item 0.
          const done = stats.snapshot(true);
          if (convoId && ctx.convos) {
            const now = Date.now();
            const firstUser = fresh.find((m) => m.role === "user")?.content ?? "";
            await ctx.convos
              .put(ctx.user.id, {
                id: convoId,
                title: stored?.title ?? (firstUser.slice(0, 60) || "new chat"),
                model: typeof args.model === "string" && args.model ? args.model : (stored?.model ?? "auto"),
                messages: [...(stored?.messages ?? []), ...fresh.filter((m) => m.role !== "system"), { role: "assistant", content: answer }],
                updated: Math.max(now, (stored?.updated ?? 0) + 1),
              })
              .catch(() => {});
          }
          return ok(id, { content: [{ type: "text", text: shown }, { type: "text", text: `— ${statsSummary(done)}` }], _meta: { c0mpute_stats: done } });
        }
        return fail(id, -32602, `unknown tool: ${name}`);
      } catch (e) {
        if (stop.signal.aborted) return ok(id, text("cancelled", true));
        return ok(id, text(e instanceof Error ? e.message : String(e), true));
      } finally {
        if (key && inflight.get(key) === stop) inflight.delete(key);
      }
    }
    default:
      if (isNotification) return null;
      return fail(id, -32601, `method not found: ${method}`);
  }
}
