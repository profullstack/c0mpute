// The server-run tool loop behind `c0mpute_tools` on /v1/chat/completions:
// the model is offered the chosen c0mpute tools (plus any client tools), and
// each time it calls one of ours the server runs it (service.ts), appends the
// result and asks again, up to `maxSteps` model calls (default 8). The reply
// carries the final answer and a trace of every call. When the model calls a
// CLIENT tool, the loop stops and returns those calls to the client exactly as
// plain tool calling does.

import type { ChatMessage } from "../chat/completions";
import { toolCallBlock, type ParsedReply, type ToolCall, type Tooling } from "../chat/tools";

export const DEFAULT_MAX_STEPS = 8;
export const MAX_STEPS_CAP = 16;
/** Tool calls run per model step, at most (a model that emits 30 calls at once gets the first few). */
export const MAX_CALLS_PER_STEP = 4;

export type StepFn = (messages: ChatMessage[], tooling: Tooling, model: string | null) => Promise<{ reply: ParsedReply; model: string }>;
export type FinalFn = (messages: ChatMessage[], model: string) => Promise<string>;
export type ExecFn = (name: string, args: Record<string, unknown>) => Promise<{ text: string; ok: boolean; cost_usd: number; verdict: string | null; call_id: string; ms: number; error?: string }>;

export type TraceEntry = { step: number; tool: string; arguments: unknown; ok: boolean; cost_usd: number; verdict: string | null; call_id: string; duration_ms: number; error?: string };

export type LoopResult = {
  /** The final reply: content (and, when the model called client tools, those calls). */
  reply: ParsedReply;
  model: string;
  steps: number;
  trace: TraceEntry[];
  cost_usd: number;
  /** Why it stopped: "answer" | "client_tools" | "max_steps". */
  stopped: "answer" | "client_tools" | "max_steps";
  messages: ChatMessage[];
};

function parseArgs(raw: string): Record<string, unknown> {
  try {
    const v = JSON.parse(raw);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export async function runToolLoop(o: {
  messages: ChatMessage[];
  tooling: Tooling;
  serverTools: Set<string>;
  maxSteps: number;
  step: StepFn;
  final: FinalFn;
  exec: ExecFn;
  signal?: AbortSignal;
}): Promise<LoopResult> {
  const messages = o.messages.slice();
  const trace: TraceEntry[] = [];
  let model: string | null = null;
  let cost = 0;
  const maxSteps = Math.min(MAX_STEPS_CAP, Math.max(1, o.maxSteps));
  for (let step = 1; step <= maxSteps; step++) {
    if (o.signal?.aborted) throw new Error("cancelled");
    const r = await o.step(messages, o.tooling, model);
    model = r.model;
    const calls = r.reply.calls;
    if (!calls.length) return { reply: r.reply, model, steps: step, trace, cost_usd: cost, stopped: "answer", messages };
    const clientCalls = calls.filter((c) => !o.serverTools.has(c.function.name));
    if (clientCalls.length) {
      return { reply: { ...r.reply, calls: clientCalls }, model, steps: step, trace, cost_usd: cost, stopped: "client_tools", messages };
    }
    const run: ToolCall[] = calls.slice(0, MAX_CALLS_PER_STEP);
    const blocks: string[] = [];
    for (const c of run) {
      const args = parseArgs(c.function.arguments);
      const out = await o.exec(c.function.name, args);
      cost += out.cost_usd;
      trace.push({ step, tool: c.function.name, arguments: args, ok: out.ok, cost_usd: out.cost_usd, verdict: out.verdict, call_id: out.call_id, duration_ms: out.ms, ...(out.error ? { error: out.error } : {}) });
      blocks.push(`<tool_response>\n${JSON.stringify({ name: c.function.name, content: out.text })}\n</tool_response>`);
    }
    if (calls.length > run.length) blocks.push(`<tool_response>\n${JSON.stringify({ note: `only the first ${run.length} calls of this step were run; call the rest again if still needed` })}\n</tool_response>`);
    messages.push({ role: "assistant", content: [r.reply.content ?? "", ...run.map((c) => toolCallBlock(c.function.name, c.function.arguments))].filter(Boolean).join("\n") });
    messages.push({ role: "user", content: blocks.join("\n") });
  }
  // Out of steps: one last call with no tools offered, so the person gets an answer.
  const text = await o.final([...messages, { role: "user", content: "The tool budget for this request is used up. Answer now from the tool results above, without calling any tool." }], model as string);
  return { reply: { content: text.trim() || null, calls: [], attempted: false }, model: model as string, steps: maxSteps + 1, trace, cost_usd: cost, stopped: "max_steps", messages };
}
