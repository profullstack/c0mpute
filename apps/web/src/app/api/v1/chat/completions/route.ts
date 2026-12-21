import { withLiveStats } from "@/lib/chat/live-stats";
import { apiPreflight, withApiCors } from "@/lib/chat/api-cors";
import { chatText, forwardChat, infernetRouteHeaders, parseChatRequest } from "@/lib/chat/completions";
import { hasEnabledPlugins } from "@/lib/chat/plugins";
import { pluginChatResponse } from "@/lib/chat/plugin-http";
import { runManager } from "@/lib/chat/run-manager";
import { RunLimitError, SSE_HEADERS } from "@/lib/chat/runs";
import { pinRoutedChain, routeRequest, routedChat, routerEnabled } from "@/lib/chat/routed";
import { toolChatResponse } from "@/lib/chat/tools-http";
import { houseLaneChat, wantsHouseLane } from "@/lib/chat/house-lane";
import { balanceFor, bearer, currentUser, env, infernetFor, json, manualRateLimit, modelRouter, sameOrigin, siteUrl, unauthorized } from "@/lib/chat/server";
import { recordUsage } from "@/lib/leaderboard/server";
import { expertSlugOf } from "@/lib/experts/chat";
import { expertChatResponse } from "@/lib/experts/server";
import { billingSubject } from "@/lib/chat/billed-subject";
import { parseServerTools, serverToolsChatResponse } from "@/lib/tools/http";
import { callerFor } from "@/lib/tools/server";
import { networkToolsChat } from "@/lib/tools/toolkits/chat";
import { commandOnlyTurn, moshChatText, moshEnabled, moshStream } from "@/lib/mosh/chat";
import { chatMosh } from "@/lib/mosh/server";
import { shellNodeOf } from "@/lib/chat/shell-connect";
import { storeChatTurn } from "@/lib/store/server";
import { gatedChat, gridGate, gridMeter, paidFallbackChat, wantsPaidFallback, type GridCtx } from "@/lib/grid/gateway";
import { gridDeps, gridToolFallbackDeps } from "@/lib/grid/server";
import { toolChatWithPaidFallback } from "@/lib/grid/tool-fallback";
import { aiTextDeps } from "@/lib/ai/server";
import { fineTunedChatResponse } from "@/lib/train/server";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

const err = (status: number, message: string, headers: Record<string, string> = {}) =>
  json({ error: { message, type: "c0mpute_error", code: status } }, status, headers);

/**
 * OpenAI-compatible chat completions on the c0mpute network.
 *   Authorization: Bearer c0k_...   (or the c0mpute.com session cookie)
 *   POST { model?, messages, stream?, temperature?, max_tokens?, tools?, tool_choice?, parallel_tool_calls?,
 *          response_format?, stream_options?, plugins?: false, approvals?: string[], plugin_events?: true }
 *
 * `c0mpute_tools`: ["github.*", "nichedb.search"] (or true): the server runs
 * the tool loop with the person's linked accounts and the instant tools
 * (lib/tools/http.ts); `c0mpute_tool_options: { max_steps, connections }`.
 * The reply adds `x_c0mpute_tools` { steps, stopped, cost_usd, trace }.
 *
 * `tools`: OpenAI function calling. Replies carry message.tool_calls and
 * finish_reason "tool_calls" (streamed as delta.tool_calls); role "tool"
 * results and assistant tool_calls are accepted in history. Only
 * tool-capable models take them (lib/chat/tools.ts); others get a 400.
 *
 * `model`: "expert:<slug>" asks a c0mpute Expert (GET /api/v1/experts; trial,
 * then subscription). A model id goes straight to that model. "auto" (or absent),
 * "auto:fast" | "auto:standard" | "auto:high" | "auto:max" goes through the
 * model router; `router: { effort?, max_cost_usd?, max_latency_ms? }` refines
 * it. Routed answers carry `x-c0mpute-route` and (JSON / last SSE chunk) the
 * full `x_c0mpute_route` receipt. POST /api/v1/route explains a plan for free.
 * With chat plugins on, the stream also carries `{"object":"c0mpute.plugin_event","event":{...}}`
 * chunks (tool calls, results, approvals) when the request sets plugin_events: true.
 *
 * `resumable: true` (with stream): the turn runs to the end even if the
 * connection drops; the response carries `x-c0mpute-run: <id>` and a first
 * `{"object":"c0mpute.run","id"}` chunk, GET /api/v1/chat/runs/<id> replays it
 * and DELETE stops it (closing the connection no longer does).
 */
export async function POST(req: Request) {
  // Every path below (house lane, experts, tools, runs, plugins, router,
  // direct) gets live stats: `: stats` SSE comments or `x_c0mpute_stats`.
  const startedAt = Date.now();
  return withApiCors(await withLiveStats(await handle(req), startedAt));
}

/** Browser preflight: an app's own page calls this with its OAuth key (lib/chat/api-cors.ts). */
export function OPTIONS() {
  return apiPreflight();
}

async function handle(req: Request): Promise<Response> {
  // OAuth keys with the "inference" scope (apps acting for a person) may chat too.
  const user = await currentUser(req, { scope: "inference" });
  if (!user) return unauthorized();
  if (!sameOrigin(req)) return err(403, "cross-site request refused");
  // No automatic hourly cap: only an account someone restricted by hand is limited.
  const rl = manualRateLimit("chat", user.id);
  if (!rl.ok) return err(429, "rate limit: too many chats this hour", { "retry-after": String(rl.retryAfter) });

  let raw = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  // A managed fine-tune (DIP 0056): only its owner may name it; answered from
  // its adapter on a worker, never a paid fallback. A Grid key's allowed
  // models and caps apply as to any model, and the answer is metered at what
  // it was charged (lib/grid/gateway.ts gatedChat).
  if (raw && typeof raw.model === "string" && raw.model.startsWith("ft:")) {
    const ft = raw;
    return gatedChat(gridDeps(), { token: bearer(req), tokenKind: user.token_kind, raw: ft }, () => fineTunedChatResponse(user, ft, req.signal));
  }
  // The plugin store (lib/store): a `/plugin …` store command is answered
  // here, and installed plugins' skills and commands join the conversation.
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const st = await storeChatTurn(raw, user);
    if ("response" in st) return st.response;
    raw = st.raw;
  }
  const parsed = parseChatRequest(raw);
  if (typeof parsed === "string") return err(400, parsed);

  // Grid gateway (lib/grid, DIP 0054): an API key's allowed models (403),
  // monthly spend cap and team cap (429), and per-model metering. /v1/messages
  // comes through here too. A key with no policy is untouched.
  const grid = await gridGate(gridDeps(), { token: bearer(req), tokenKind: user.token_kind, raw });
  if (grid instanceof Response) return grid;
  const res = await serve(req, user, raw, parsed, grid);
  return grid ? gridMeter(gridDeps(), grid, raw, res) : res;
}

type ChatUser = NonNullable<Awaited<ReturnType<typeof currentUser>>>;
type Parsed = Exclude<ReturnType<typeof parseChatRequest>, string>;

async function serve(req: Request, user: ChatUser, raw: Record<string, unknown> | null, parsed: Parsed, grid: GridCtx | null): Promise<Response> {

  // House lane (lib/chat/house-lane.ts): Profullstack-operated node only,
  // paid only, nothing stored, no fallback. Checked before every other path
  // so no plugin, run store, router or open-network route ever sees it.
  if (wantsHouseLane(req, raw)) {
    recordUsage(user.id, user.token_kind === "session" ? "chat" : "api", "house");
    return houseLaneChat({
      subject: user.coinpay_sub,
      req: parsed,
      signal: req.signal,
      deps: { fetch, env, balance: (sub) => balanceFor(sub), topUpUrl: `${siteUrl()}/checkout` },
    });
  }

  // One count for the public leaderboard: the surface and the model name, nothing else.
  recordUsage(user.id, user.token_kind === "session" ? "chat" : "api", typeof raw?.model === "string" ? raw.model : "auto");
  // An app-held (OAuth) key gets plain inference: never the person's chat
  // plugins (their connected tools) nor a stored, resumable run.
  const appKey = user.token_kind === "oauth";
  // moshscript (lib/mosh): never for an app-held key (exec refuses those too).
  // shell_node (`/connect shell`): the person's own `$(cmd)` runs in their workspace VM on that node.
  const mosh = !appKey && moshEnabled(env) && raw?.mosh !== false ? chatMosh({ id: user.id, coinpay_sub: user.coinpay_sub ?? null, shell_node: shellNodeOf(raw?.shell_node) }) : null;

  // An Expert (model "expert:<slug>"): the signed manifest applied to this
  // turn, behind the Experts trial / subscription gate (lib/experts).
  const expert = expertSlugOf(raw?.model);
  // c0mpute tools (lib/tools): `c0mpute_tools` makes the server run the tool
  // loop itself with the person's linked accounts and the instant tools.
  const serverTools = parseServerTools(raw);
  if (typeof serverTools === "string") return err(400, serverTools);
  if (serverTools && expert) return err(400, "experts do not take c0mpute_tools; use a model id or auto");
  if (serverTools) {
    return serverToolsChatResponse({ caller: callerFor(user), opts: serverTools, req: parsed, rawModel: raw?.model, upstream: infernetFor(billingSubject(user)), signal: req.signal });
  }
  if (expert) {
    if (parsed.tooling) return err(400, "experts do not take client tools; drop `tools` or use a model id");
    return expertChatResponse({ user, slug: expert, req: parsed, signal: req.signal });
  }

  // OpenAI tool calling (`tools`, tool_choice not "none"): the client runs its
  // own tool loop, so server-side plugins, resumable runs and the multi-step
  // router stay out of it. Only tool-capable models take it; never dropped.
  if (parsed.tooling) {
    // Paid fallback for tool calls (DIP 0054): Claude Code / Codex on a key
    // with fallback "paid" get c0mpute first with the short wait, then OpenAI
    // or Claude with the same tools, billed at MARKUP (1.25x) list price.
    if (raw && wantsPaidFallback(grid, raw)) {
      const upstream = infernetFor(billingSubject(user));
      return toolChatWithPaidFallback(await gridToolFallbackDeps(upstream, parsed, raw.model), { id: user.id, coinpay_sub: user.coinpay_sub ?? null }, raw, parsed, req.signal);
    }
    return toolChatResponse({ upstream: infernetFor(billingSubject(user)), req: parsed, rawModel: raw?.model, signal: req.signal });
  }

  // Chat plugins: with any plugin on (and not `plugins: false`), the server
  // runs the tool loop; each model step is billed like a normal turn.
  const approvals = Array.isArray(raw?.approvals) ? raw.approvals : [];
  const withPlugins = !appKey && raw?.plugins !== false && (approvals.length > 0 || (await hasEnabledPlugins(user.id)));

  // Paid fallback (DIP 0054): a key with fallback "paid" (or a body with
  // c0mpute_fallback: "paid") gets plain text chats c0mpute first, then OpenAI
  // or Claude when the network fails or is slow (lib/ai/fallback.ts), billed
  // to the person at MARKUP (1.25x) list price. Tool calls take their own
  // fallback above; plugins and runs stay on c0mpute.
  if (raw && wantsPaidFallback(grid, raw) && !parsed.tooling && !withPlugins && raw.resumable !== true && raw.mosh !== true) {
    const r = await paidFallbackChat(aiTextDeps(), { id: user.id, coinpay_sub: user.coinpay_sub ?? null }, raw, { stream: !!parsed.stream });
    if (r) return r;
  }

  // Network tools by default (lib/tools/toolkits/chat.ts): a question about
  // c0mpute or one of Profullstack's properties gets the c0mpute and
  // profullstack toolkits, on a tool-capable model (with chat plugins on, only
  // when it also asks for posts, products, prices...). Resumable runs (handled
  // in the run opener) and moshscript keep their own paths.
  if (!(!appKey && raw?.resumable === true && parsed.stream) && !(mosh && raw?.mosh === true)) {
    const nt = await networkToolsChat({ raw, req: parsed, env, upstream: infernetFor(billingSubject(user)), caller: callerFor(user), signal: req.signal, withPlugins });
    if (nt) return nt;
  }

  if (!appKey && raw?.resumable === true && parsed.stream && raw) {
    try {
      // Kept (sealed) with the run so any server can continue it after a deploy.
      const runs = runManager();
      const run = await runs.start({ userId: user.id, coinpaySub: user.coinpay_sub ?? null, body: raw, withPlugins });
      return new Response(runs.stream(run.id), { headers: { ...SSE_HEADERS, "x-c0mpute-run": run.id } });
    } catch (e) {
      if (e instanceof RunLimitError) return err(429, e.message, { "retry-after": "10" });
      throw e;
    }
  }

  // Only $(cmd) / mosh blocks: the exec container answers, not the plugin loop (lib/mosh onlyRuns).
  const commandOnly = !!mosh && commandOnlyTurn(parsed.messages) !== null;
  if (withPlugins && !commandOnly) {
    const pin = await pinRoutedChain(routerEnabled(env) ? modelRouter() : null, parsed, raw);
    const pinned = pin.req;
    return pluginChatResponse({ userId: user.id, upstream: infernetFor(billingSubject(user)), req: pinned, approvals, events: raw?.plugin_events === true, signal: req.signal, mosh: mosh?.modelRuns ? mosh.deps : null, fallbackModels: pin.fallbacks, modelFailed: pin.failed, modelAnswered: pin.answered });
  }

  // moshscript on the plain API: opt in with `mosh: true` (c0mpute's own chat
  // clients use resumable runs, where it is on by default). The person's own
  // $(cmd) and scripts run first; a ```mosh block the model writes runs and the
  // answer goes on.
  if (mosh && (raw?.mosh === true || commandOnly)) {
    const upstream = infernetFor(billingSubject(user));
    if (parsed.stream) {
      const body = moshStream({
        messages: parsed.messages,
        deps: mosh.deps,
        modelRuns: mosh.modelRuns,
        events: raw?.plugin_events === true,
        signal: req.signal,
        open: async (msgs) => {
          const up = await forwardChat(upstream, { ...parsed, messages: msgs, stream: true }, req.signal);
          if (!up.ok || !(up.headers.get("content-type") ?? "").includes("event-stream")) {
            await up.body?.cancel().catch(() => {});
            throw new Error(`the c0mpute network is restarting or busy (upstream HTTP ${up.status}); try again in a minute`);
          }
          return up.body;
        },
      });
      return new Response(body, { headers: { ...SSE_HEADERS, "x-c0mpute-mosh": mosh.modelRuns ? "on" : "user-only" } });
    }
    try {
      const r = await moshChatText({
        messages: parsed.messages,
        deps: mosh.deps,
        modelRuns: mosh.modelRuns,
        signal: req.signal,
        complete: (msgs) => chatText(upstream, { ...parsed, messages: msgs, stream: false }, req.signal),
      });
      return json({
        id: `chatcmpl-mosh-${Date.now().toString(36)}`,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: r.model,
        choices: [{ index: 0, message: { role: "assistant", content: r.text }, finish_reason: "stop" }],
        ...(raw?.plugin_events === true ? { plugin_events: r.events } : {}),
      });
    } catch (e) {
      return err(502, e instanceof Error ? e.message : String(e));
    }
  }

  // Model router (DIP 0035): `model` "auto", "auto:<effort>" or absent picks
  // the model(s) and pattern per request. Any failure here falls back to the
  // direct path below, so routing can never take chat down.
  const route = routerEnabled(env) ? routeRequest(raw) : null;
  if (route) {
    try {
      const rf = (raw?.response_format ?? null) as { type?: string } | null;
      return await routedChat({
        router: modelRouter(),
        upstream: infernetFor(billingSubject(user)),
        req: parsed,
        route,
        responseFormatJson: rf?.type === "json_object" || rf?.type === "json_schema",
        signal: req.signal,
      });
    } catch (e) {
      if (req.signal.aborted) throw e;
      console.warn("router: falling back to direct", e instanceof Error ? e.message : e);
    }
  }

  let upstream: Response;
  try {
    // Billed to this person's compute balance when they have one; otherwise
    // Infernet serves it on its free tier exactly as before.
    upstream = await forwardChat(infernetFor(billingSubject(user)), parsed, req.signal);
  } catch (e) {
    return err(502, `network unreachable: ${e instanceof Error ? e.message : e}`);
  }
  const type = upstream.headers.get("content-type") ?? "";
  if (!upstream.ok && !type.includes("json")) {
    // An nginx/HTML page (Infernet restarting, a deploy): never hand HTML to an API client.
    await upstream.body?.cancel().catch(() => {});
    return err(503, `the c0mpute network is restarting or busy (upstream HTTP ${upstream.status}); try again in a minute`, {
      "retry-after": "30",
    });
  }
  // Pass Infernet's body straight through: JSON, OpenAI SSE chunks, or its error envelope.
  return new Response(upstream.body, {
    status: upstream.status,
    headers: {
      "content-type": upstream.headers.get("content-type") ?? "application/json",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
      // Which node served it and why (`c0mpute chat --debug` prints these).
      ...infernetRouteHeaders(upstream.headers),
    },
  });
}
