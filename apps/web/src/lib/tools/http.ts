// /v1/chat/completions with `c0mpute_tools`: the server runs the tool loop.
//
//   POST /v1/chat/completions
//   { "model": "auto", "messages": [...],
//     "c0mpute_tools": ["github.*", "nichedb.search"],      // patterns, or true for every tool you can run
//     "c0mpute_tool_options": { "max_steps": 8, "connections": { "github": "conn_..." } },
//     "tools": [ ...optional client function tools, returned to you as usual ] }
//
// The reply is an ordinary chat completion (content, or tool_calls for a
// client tool) plus `x_c0mpute_tools`: { steps, stopped, cost_usd, trace[] }.

import { estimateUsage, toolCompletionJson, toolStreamChunks, type ToolDef, type Tooling } from "../chat/tools";
import { callModel, runTools, ToolChatError, toolModels } from "../chat/tools-http";
import type { ChatRequest, Upstream } from "../chat/completions";
import { env } from "../chat/server";
import { filterTools, listParam, TOOLS, type ToolSpec } from "./catalog";
import { isProvider, type ProviderId } from "./providers";
import { DEFAULT_MAX_STEPS, MAX_STEPS_CAP, runToolLoop, type TraceEntry } from "./loop";
import { availableTools, executeTool, resultForModel, type Caller } from "./service";
import { toolDeps } from "./server";
import { newId } from "./store";

export type ServerToolsOpts = { patterns: string[]; maxSteps: number; connections: Partial<Record<ProviderId, string>> };

/** `c0mpute_tools` / `c0mpute_tool_options` from a request body: null when absent, a string on error. */
export function parseServerTools(b: Record<string, unknown> | null): ServerToolsOpts | null | string {
  const v = b?.c0mpute_tools;
  if (v === undefined || v === null || v === false) return null;
  let patterns: string[];
  if (v === true) patterns = ["*"];
  else if (typeof v === "string" || Array.isArray(v)) patterns = listParam(v);
  else return 'c0mpute_tools must be true, a pattern string ("github.*,nichedb.search") or an array of patterns';
  if (!patterns.length) return "c0mpute_tools names no tools";
  if (patterns.some((p) => !/^[a-z0-9_.*-]{1,64}$/.test(p))) return "c0mpute_tools patterns use a-z, 0-9, '_', '-', '.' and '*'";
  const o = (b?.c0mpute_tool_options ?? {}) as Record<string, unknown>;
  if (typeof o !== "object" || Array.isArray(o)) return "c0mpute_tool_options must be an object";
  const ms = o.max_steps ?? b?.c0mpute_max_steps;
  let maxSteps = DEFAULT_MAX_STEPS;
  if (ms !== undefined) {
    if (typeof ms !== "number" || !Number.isInteger(ms) || ms < 1 || ms > MAX_STEPS_CAP) return `c0mpute_tool_options.max_steps must be an integer 1-${MAX_STEPS_CAP}`;
    maxSteps = ms;
  }
  const connections: Partial<Record<ProviderId, string>> = {};
  if (o.connections !== undefined) {
    if (!o.connections || typeof o.connections !== "object" || Array.isArray(o.connections)) return "c0mpute_tool_options.connections must map a provider to a connection id";
    for (const [k, id] of Object.entries(o.connections as Record<string, unknown>)) {
      if (!isProvider(k) || typeof id !== "string" || !/^conn_[A-Za-z0-9_-]{6,40}$/.test(id)) return `c0mpute_tool_options.connections.${k}: a provider and a conn_ id`;
      connections[k] = id;
    }
  }
  return { patterns, maxSteps, connections };
}

/** A catalog tool as the model sees it: description with the price. */
export function modelToolDef(t: ToolSpec): ToolDef {
  return { name: t.name, description: `${t.description} (c0mpute tool, runs on the server${t.mutating ? "; changes things" : ""})`, parameters: t.parameters };
}

const errJson = (status: number, message: string, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify({ error: { message, type: "c0mpute_error", code: status } }), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });

const stripThink = (s: string) => s.replace(/<think>[\s\S]*?<\/think>/g, "").replace(/^[\s\S]*?<\/think>/, "").trim();

export async function serverToolsChatResponse(a: { caller: Caller; opts: ServerToolsOpts; req: ChatRequest; rawModel: unknown; upstream: Upstream; signal?: AbortSignal }): Promise<Response> {
  const deps = toolDeps();
  const conns = a.caller.connections ? await deps.store.list(a.caller.owner).catch(() => []) : [];
  const chosen = availableTools(filterTools(TOOLS, { patterns: a.opts.patterns }), env, conns, a.caller.connections);
  if (!chosen.length) {
    return errJson(400, `none of the requested c0mpute tools can run for this account (${a.opts.patterns.join(", ")}): linked-account tools need a connection (https://c0mpute.com/account/connections); GET https://c0mpute.com/v1/tools lists them`);
  }
  const clientTools = a.req.tooling?.tools ?? [];
  const clash = clientTools.find((t) => chosen.some((c) => c.name === t.name));
  if (clash) return errJson(400, `client tool "${clash.name}" has the same name as a c0mpute tool; rename it`);
  const tooling: Tooling = {
    tools: [...chosen.map(modelToolDef), ...clientTools],
    choice: a.req.tooling?.choice ?? "auto",
    parallel: a.req.tooling?.parallel ?? true,
  };
  let candidates: string[];
  try {
    candidates = await toolModels(a.upstream, a.req, a.rawModel);
  } catch (e) {
    return errJson(e instanceof ToolChatError ? e.status : 503, e instanceof Error ? e.message : String(e));
  }
  const session = newId("sess");
  const serverNames = new Set(chosen.map((t) => t.name));
  let first = true;
  const loop = runToolLoop({
    messages: a.req.messages,
    tooling,
    serverTools: serverNames,
    maxSteps: a.opts.maxSteps,
    signal: a.signal,
    step: async (messages, t, model) => {
      // A forced choice applies to the first step only; after that the model may answer.
      const tl: Tooling = first ? t : { ...t, choice: "auto" };
      first = false;
      const r = await runTools(a.upstream, { ...a.req, messages, tooling: tl }, tl, model ? [model] : candidates, a.signal);
      return { reply: r.reply, model: r.model };
    },
    final: async (messages, model) => stripThink((await callModel(a.upstream, model, messages, a.req, a.signal)).text),
    exec: async (name, args) => {
      const spec = chosen.find((t) => t.name === name);
      const r = await executeTool(deps, a.caller, { tool: name, args, connection_id: spec?.needs_connection ? (a.opts.connections[spec.provider as ProviderId] ?? null) : null, via: "chat", session, signal: a.signal });
      return { text: resultForModel(r), ok: r.ok, cost_usd: r.cost_usd, verdict: r.verdict, call_id: r.call_id, ms: r.duration_ms, ...(r.ok ? {} : { error: r.error }) };
    },
  });
  // A model that called tools and then wrote nothing (thinking used its whole
  // output budget, seen with qwen3:4b on 12-02): ask once more for the answer.
  const work = loop.then(async (r) => {
    if (r.stopped !== "answer" || r.reply.calls.length || r.reply.content?.trim() || !r.trace.length) return r;
    const text = stripThink((await callModel(a.upstream, r.model, [...r.messages, { role: "user", content: "Answer my question now from the tool results above, in plain words, citing the links they gave. Do not call any tool." }], a.req, a.signal)).text);
    return { ...r, reply: { ...r.reply, content: text || null } };
  });
  const id = `chatcmpl-c0x-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const summary = (r: { steps: number; stopped: string; cost_usd: number; trace: TraceEntry[] }) => ({ steps: r.steps, stopped: r.stopped, cost_usd: Math.round(r.cost_usd * 1e6) / 1e6, trace: r.trace });
  const headers = { "cache-control": "no-store", "x-accel-buffering": "no" };

  if (a.req.stream) {
    const enc = new TextEncoder();
    const sse = (o: unknown) => enc.encode(`data: ${JSON.stringify(o)}\n\n`);
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(enc.encode(": c0mpute tools\n\n"));
        const ping = setInterval(() => {
          try {
            controller.enqueue(enc.encode(": c0mpute tools\n\n"));
          } catch {}
        }, 10_000);
        try {
          const r = await work;
          for (const c of toolStreamChunks(r.reply, r.model, a.req.include_usage ? estimateUsage(r.messages, r.reply.content ?? "") : null, id)) controller.enqueue(sse(c));
          controller.enqueue(sse({ id, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: r.model, choices: [], x_c0mpute_tools: summary(r) }));
        } catch (e) {
          const status = e instanceof ToolChatError ? e.status : 502;
          controller.enqueue(sse({ error: { message: e instanceof Error ? e.message : String(e), type: "c0mpute_error", code: status } }));
        } finally {
          clearInterval(ping);
        }
        controller.enqueue(enc.encode("data: [DONE]\n\n"));
        controller.close();
      },
    });
    return new Response(body, { headers: { ...headers, "content-type": "text/event-stream", "x-c0mpute-tools": `server; tools=${chosen.length}` } });
  }

  try {
    const r = await work;
    const out = { ...toolCompletionJson(r.reply, r.model, estimateUsage(r.messages, r.reply.content ?? ""), id), x_c0mpute_tools: summary(r) };
    return new Response(JSON.stringify(out), { headers: { ...headers, "content-type": "application/json", "x-c0mpute-tools": `server; steps=${r.steps}; calls=${r.trace.length}` } });
  } catch (e) {
    const status = e instanceof ToolChatError ? e.status : 502;
    return errJson(status, e instanceof Error ? e.message : String(e), status === 503 ? { "retry-after": "30" } : {});
  }
}
