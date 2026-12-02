// moshscript in c0mpute chat (moshscript.com): every chat surface runs code
// on the c0mpute network with no confirm step, because nothing runs here:
//
//  1. The person's own turn: each `$(cmd)` they type runs first and its output
//     takes its place (shell command substitution), and a moshscript they paste
//     (a ```mosh block or a `#!/usr/bin/env moshscript` message) runs and its
//     output is added to the message.
//  2. The model's turn: the model is told it can write a ```mosh block; when
//     one finishes streaming, the chat runs it, shows the result as a tool
//     event and the model continues the same answer from that output, up to
//     MAX_MODEL_STEPS times. The answer still streams token by token.
//  3. Plugin turns (a person with chat plugins on) get the same thing as two
//     built-in tools, `mosh__run` and `mosh__script` (MOSH_PLUGIN below).
//
// A command runs in a fresh locked-down container on a c0mpute exec host
// (no network, no capabilities, read-only root, 512 MB, 1 CPU; DIP 0040) and
// a script's JavaScript runs in QuickJS (sandbox.ts). The person pays per run
// from their balance ($0.001 + $0.0001/s), inside a per-turn budget.

import type { Plugin, ToolResult } from "@profullstack/chat-plugins";
import { C0_SYSTEM_PROMPT, type ChatMessage } from "../chat/completions";
import { PLUGIN_EVENT_OBJECT, type PluginEvent } from "../chat/plugin-shared";
import { DEFAULT_EXEC_MAX_USD, runMoshscript, type ExecOpts, type ExecOutcome, type HostAi, type HostExec, type MoshRunResult } from "./sandbox";

export const MOSH_SLUG = "mosh";
/** Network runs (commands + ai calls) per chat turn, all steps together. */
export const TURN_CALLS = 12;
/** Spend cap per chat turn (the sum of each command's own cap). */
export const TURN_USD = 0.15;
/** Times the model may run a block and continue in one answer. */
export const MAX_MODEL_STEPS = 3;
/** `$(…)` substitutions run from one message. */
export const MAX_SUBSTITUTIONS = 6;
/** Scripts run from one message (the person's or one model step's). */
export const MAX_SCRIPTS = 2;
const RESULT_CHARS = 6000;
const UI_CHARS = 12_000;

type Env = (name: string) => string;
/** Off with C0MPUTE_CHAT_MOSH=off (or 0 / false). */
export function moshEnabled(env: Env): boolean {
  return !/^(off|0|false|no)$/i.test(env("C0MPUTE_CHAT_MOSH").trim());
}

export type MoshDeps = {
  exec: HostExec;
  ai: HostAi;
  argv?: string[];
  /**
   * The person's own node (`/connect shell <node>`): runs the `$(cmd)` THEY type,
   * nothing else. Never the model's code (a ```mosh block, a tool call): text the
   * model read (a web page, a document) must not become a shell on their machine.
   */
  ownerExec?: HostExec;
};

/** What the model is told when it may run code. */
export const MOSH_PROMPT = [
  "You can run code in this chat with moshscript (moshscript.com): JavaScript plus shell-style `$(cmd)`.",
  "- `$(cmd)` runs a shell command on the c0mpute network in a fresh locked-down container (Alpine Linux, no internet, 1 CPU, 512 MB) and returns its stdout (trailing newline removed). `$.last` has { code, stdout, stderr, cost_usd }. A non-zero exit does not throw. Alpine has no python or node: call `$.config({ image: \"python\" })` (or \"node\", \"debian\") first.",
  "- `` $`cmd ${value}` `` shell-quotes each value. `net.exec(cmd, { image: \"python\" | \"node\" | \"debian\" | \"alpine\" })` returns a promise of { code, stdout, stderr }; use it with Promise.all to run several at once.",
  "- `await ai(prompt)` asks the network's models; `say(...)` and `console.log(...)` print.",
  "To run something, write a fenced block with the language `mosh`, for example:",
  "```mosh\n$.config({ image: \"python\" })\nsay($(python3 -c 'print(2**64)'))\n```",
  "The chat runs it as soon as the block is written and gives you the output; continue your answer from that output. Write the block first, then wait for its output before stating results.",
  "Run code when it gives a better answer than guessing: arithmetic, conversions, checking a regex or a snippet, generating data. Each command costs the person about $0.001 plus $0.0001 a second, so do not run trivial things. Never run more than two blocks in a reply.",
  "To show code without running it, fence it as js, sh or another language, never mosh. If the person's message contains output that starts with ⚡, it came from a `$(cmd)` they typed and already ran.",
].join("\n");

/** The house prompt (when the caller sent no system message) plus MOSH_PROMPT. */
export function withMoshPrompt(messages: ChatMessage[]): ChatMessage[] {
  const i = messages.findIndex((m) => m.role === "system");
  if (i < 0) return [{ role: "system", content: `${C0_SYSTEM_PROMPT}\n\n${MOSH_PROMPT}` }, ...messages];
  return messages.map((m, j) => (j === i ? { ...m, content: `${m.content}\n\n${MOSH_PROMPT}` } : m));
}

const stripThink = (s: string) => s.replace(/<think>[\s\S]*?<\/think>/g, "").replace(/^[\s\S]*?<\/think>/, "");
const FENCE_RE = /```[ \t]*(?:mosh|moshscript)\b[^\n]*\n([\s\S]*?)```/gi;

/**
 * Typographic quotes are never shell or JavaScript quoting, but models write
 * them in code (2026-12-02 live: `$(python3 -c ’print(2**100)’)` exited 2).
 */
export const asciiQuotes = (code: string) => code.replace(/[\u2018\u2019\u201A\u2032]/g, "'").replace(/[\u201C\u201D\u201E\u2033]/g, '"');

/** The ```mosh blocks in a text, in order (think sections skipped), with typographic quotes made ASCII. */
export function moshBlocks(text: string): string[] {
  const out: string[] = [];
  for (const m of stripThink(String(text ?? "")).matchAll(FENCE_RE)) if (m[1].trim()) out.push(asciiQuotes(m[1]));
  return out;
}

/** A whole message that is a moshscript (`#!/usr/bin/env moshscript`). */
export const isShebangScript = (text: string) => /^\s*#![^\n]*\b(?:moshscript|moshcode\s+run)\b/.test(String(text ?? ""));

/** Index of the `)` closing the `(` at `open`, quote-aware; -1 when none (or a blank line comes first). */
function closeParen(s: string, open: number): number {
  let depth = 1;
  for (let j = open + 1; j < s.length; j++) {
    const c = s[j];
    if (c === "\\") {
      j++;
      continue;
    }
    if (c === "'" || c === '"') {
      const k = s.indexOf(c, j + 1);
      if (k < 0) return -1;
      j = k;
      continue;
    }
    if (c === "\n" && depth <= 1 && s[j + 1] === "\n") return -1;
    if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return j;
  }
  return -1;
}

export type Substitution = { start: number; end: number; cmd: string };

/**
 * The `$(cmd)` substitutions a person typed: outside code fences and inline
 * code, not escaped as `\$(`, at most MAX_SUBSTITUTIONS. `end` is exclusive.
 */
export function findSubstitutions(text: string): Substitution[] {
  const s = String(text ?? "");
  const masked = s
    .replace(/```[\s\S]*?(```|$)/g, (m) => " ".repeat(m.length))
    .replace(/`[^`\n]*`/g, (m) => " ".repeat(m.length));
  const out: Substitution[] = [];
  for (let i = masked.indexOf("$("); i >= 0 && out.length < MAX_SUBSTITUTIONS; i = masked.indexOf("$(", i + 2)) {
    if (i > 0 && masked[i - 1] === "\\") continue;
    const end = closeParen(masked, i + 1);
    if (end < 0) continue;
    const cmd = s.slice(i + 2, end).trim();
    if (!cmd || cmd.length > 4000) continue;
    out.push({ start: i, end: end + 1, cmd });
    i = end - 1;
  }
  return out;
}

const short = (cmd: string) => {
  const t = cmd.replace(/\s+/g, " ").trim();
  return t.length > 60 ? `${t.slice(0, 57)}...` : t;
};
const money = (x: number) => (x === 0 ? "$0" : `$${x < 0.01 ? x.toFixed(4) : x.toFixed(3)}`);

/** moshscript's own narration line: ⚡ $(cmd) → c0mpute network @host · 0.9s · $0.0011. */
export function narrate(cmd: string, o: ExecOutcome | null, error: string | null): string {
  if (!o) return `⚡ $(${short(cmd)}) → failed: ${error ?? "nothing ran"}`;
  if (o.owner) {
    const secs = o.duration_ms != null ? ` · ${(o.duration_ms / 1000).toFixed(1)}s` : "";
    const code = o.code === 0 ? "" : o.timed_out ? " · timed out" : ` · exit ${o.code}`;
    return `⚡ $(${short(cmd)}) → your node ${o.owner}${secs}${code}`;
  }
  const host = o.host ? ` @${o.host.slice(-8)}` : "";
  const secs = o.duration_ms != null ? ` · ${(o.duration_ms / 1000).toFixed(1)}s` : "";
  const code = o.code === 0 ? "" : o.timed_out ? " · timed out" : ` · exit ${o.code}`;
  return `⚡ $(${short(cmd)}) → c0mpute network${host}${secs} · ${money(o.cost_usd)}${code}`;
}

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}\n…(cut; ${s.length} characters in all)` : s);

/** A script's result as text: one narration line per network call, then what it printed, then any error. */
export function scriptText(r: MoshRunResult, max = RESULT_CHARS): string {
  const lines = r.calls.map((c) => (c.kind === "exec" ? narrate(c.cmd, c.outcome, c.error) : `⚡ ai(${JSON.stringify(short(c.prompt))})${c.error ? ` → failed: ${c.error}` : ""}`));
  if (r.output.trim()) lines.push(r.output.trimEnd());
  if (r.error) lines.push(`error: ${r.error}`);
  if (!lines.length) lines.push("(the script printed nothing)");
  return cut(lines.join("\n"), max);
}

/** One command's result as text: narration, stdout, stderr when it failed. */
export function commandText(cmd: string, o: ExecOutcome | null, error: string | null, max = RESULT_CHARS): string {
  const lines = [narrate(cmd, o, error)];
  if (o?.stdout.trim()) lines.push(o.stdout.trimEnd());
  if (o && o.code !== 0 && o.stderr.trim()) lines.push(`stderr: ${o.stderr.trimEnd()}`);
  // Say so when it printed nothing: a bare ⚡ line read as "no result" (2026-12-02,
  // `$(ls -Srt)` in the container's empty /work).
  if (o && !o.stdout.trim() && !(o.code !== 0 && o.stderr.trim()))
    lines.push(o.owner ? `(no output, exit ${o.code ?? "?"})` : `(no output, exit ${o.code ?? "?"}; commands run in a fresh empty container on the network, not on your machine; /connect shell <node> runs them on one of your own nodes)`);
  return cut(lines.join("\n"), max);
}

/** The turn's network budget, shared by the person's substitutions, scripts and every model step. */
export class TurnBudget {
  calls = 0;
  usd = 0;
  constructor(
    readonly maxCalls = TURN_CALLS,
    readonly maxUsd = TURN_USD,
  ) {}
  get callsLeft() {
    return Math.max(0, this.maxCalls - this.calls);
  }
  get usdLeft() {
    return Math.max(0, this.maxUsd - this.usd);
  }
  /** Reserve one command's cap; false when the turn's budget is used up. */
  take(capUsd: number): boolean {
    if (this.calls >= this.maxCalls || this.usd + capUsd > this.maxUsd + 1e-9) return false;
    this.calls++;
    this.usd += capUsd;
    return true;
  }
}

export type MoshTurnOpts = {
  deps: MoshDeps;
  budget: TurnBudget;
  emit: (e: PluginEvent) => void;
  status?: (message: string) => void;
  signal?: AbortSignal;
};

let seq = 0;
const callId = () => `mosh_${Date.now().toString(36)}${(seq++).toString(36)}`;

/** Run one command inside the turn budget, with its tool events. */
export async function runCommand(t: MoshTurnOpts, cmd: string, opts: ExecOpts = {}, via?: HostExec): Promise<{ text: string; stdout: string | null; ok: boolean }> {
  const id = callId();
  t.emit({ type: "tool_call", id, plugin: MOSH_SLUG, tool: "$", arguments: { cmd, ...(opts.image ? { image: opts.image } : {}) } });
  t.status?.(`running $(${short(cmd)}) ${via ? "on your node" : "on the c0mpute network"}…`);
  let o: ExecOutcome | null = null;
  let error: string | null = null;
  if (!t.budget.take(opts.max_usd ?? DEFAULT_EXEC_MAX_USD)) error = `this turn's run budget is used up (${t.budget.maxCalls} runs, $${t.budget.maxUsd})`;
  else {
    try {
      o = await (via ?? t.deps.exec)(cmd, opts);
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
  }
  const text = commandText(cmd, o, error);
  t.emit({ type: "tool_result", id, plugin: MOSH_SLUG, tool: "$", ok: !!o && o.code === 0, text: cut(text, UI_CHARS) });
  return { text, stdout: o ? o.stdout : null, ok: !!o && o.code === 0 };
}

/** Run one moshscript inside the turn budget, with its tool events. */
export async function runScript(t: MoshTurnOpts, script: string): Promise<{ text: string; ok: boolean }> {
  const id = callId();
  t.emit({ type: "tool_call", id, plugin: MOSH_SLUG, tool: "moshscript", arguments: { script } });
  t.status?.("running a moshscript on the c0mpute network…");
  let r: MoshRunResult;
  if (!t.budget.callsLeft) {
    r = { ok: false, output: "", error: `this turn's run budget is used up (${t.budget.maxCalls} runs)`, calls: [], cost_usd: 0, passes: 0 };
  } else {
    r = await runMoshscript(script, {
      exec: (cmd, opts) => {
        // The script's own spend cap is the turn's remainder; count it against the turn too.
        if (!t.budget.take(opts.max_usd ?? DEFAULT_EXEC_MAX_USD)) return Promise.reject(new Error("this turn's run budget is used up"));
        t.status?.(`running $(${short(cmd)}) on the c0mpute network…`);
        return t.deps.exec(cmd, opts);
      },
      ai: (prompt) => {
        if (t.budget.calls >= t.budget.maxCalls) return Promise.reject(new Error("this turn's run budget is used up"));
        t.budget.calls++;
        t.status?.("asking the network's models…");
        return t.deps.ai(prompt);
      },
      argv: t.deps.argv,
      limits: { maxCalls: t.budget.callsLeft, maxUsd: Math.max(0.0011, t.budget.usdLeft) },
      signal: t.signal,
    });
  }
  const text = scriptText(r);
  t.emit({ type: "tool_result", id, plugin: MOSH_SLUG, tool: "moshscript", ok: r.ok, text: cut(text, UI_CHARS) });
  return { text, ok: r.ok };
}

/** Does this message ask for anything to run? (no network) */
export function userTurnRuns(text: string): boolean {
  return isShebangScript(text) || moshBlocks(text).length > 0 || findSubstitutions(text).length > 0;
}

/**
 * A message that is nothing but things to run: one or more `$(cmd)`, ```mosh
 * blocks or a `#!/usr/bin/env moshscript` script, with no words around them.
 * That is a terminal line, not a question: the answer is the output, and no
 * model is asked (2026-12-02: a bare `$(ls -Srt)` printed nothing, the model
 * got an empty message and a 4B model spent 203 s inventing an answer).
 */
export function onlyRuns(text: string): boolean {
  const s = String(text ?? "");
  if (isShebangScript(s)) return true;
  if (!userTurnRuns(s)) return false;
  let rest = s.replace(FENCE_RE, " ");
  for (const sub of findSubstitutions(rest).reverse()) rest = rest.slice(0, sub.start) + rest.slice(sub.end);
  return rest.trim() === "";
}

/** The last message's text when it is the person's and onlyRuns, else null. */
export function commandOnlyTurn(messages: ChatMessage[]): string | null {
  const last = messages[messages.length - 1];
  return last && last.role === "user" && typeof last.content === "string" && onlyRuns(last.content) ? last.content : null;
}

/**
 * A model reply that is only a bare `{"cmd": ..., "image": ..., "stdin": ...}`
 * object: the model meant to call the run tool but wrote its arguments alone,
 * with no tool name, and the loop showed it as the answer (2026-12-02 share
 * f-5M5tXyrsO-7FAM). The arguments, or null.
 */
export function bareRunArgs(reply: string): { cmd: string; image?: string; stdin?: string } | null {
  const s = stripThink(String(reply ?? ""))
    .trim()
    .replace(/^```[a-z_]*\s*\n?([\s\S]*?)\n?```$/i, "$1")
    .trim();
  if (!s.startsWith("{") || !s.endsWith("}")) return null;
  let v: unknown;
  try {
    v = JSON.parse(s);
  } catch {
    return null;
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (typeof o.cmd !== "string" || !o.cmd.trim()) return null;
  if (Object.keys(o).some((k) => !["cmd", "image", "stdin"].includes(k))) return null;
  const out: { cmd: string; image?: string; stdin?: string } = { cmd: o.cmd };
  if (typeof o.image === "string" && o.image) out.image = o.image;
  if (typeof o.stdin === "string" && o.stdin) out.stdin = o.stdin;
  return out;
}

/** The answer to an onlyRuns message: each result, fenced, in the order they ran. */
export const runsAnswer = (results: string[]) =>
  results.length ? results.map((r) => `\`\`\`\n${r}\n\`\`\``).join("\n\n") : "(nothing ran)";

/**
 * The person's turn, run: their `$(cmd)` substitutions replaced by output and
 * their scripts' output appended. Only the LAST message, and only when it is
 * the person's (older turns in the history never run again).
 */
export async function runUserTurn(messages: ChatMessage[], t: MoshTurnOpts): Promise<ChatMessage[]> {
  const last = messages[messages.length - 1];
  if (!last || last.role !== "user" || !userTurnRuns(last.content)) return messages;
  let text = last.content;
  const notes: string[] = [];
  const scripts = isShebangScript(text) ? [text] : moshBlocks(text);
  for (const script of scripts.slice(0, MAX_SCRIPTS)) {
    const r = await runScript(t, script);
    notes.push(`[the chat ran this moshscript on the c0mpute network]\n${r.text}`);
  }
  if (!isShebangScript(text)) {
    const subs = findSubstitutions(text);
    // The person's own $(cmd): on their node when they picked one (/connect shell).
    const results = await Promise.all(subs.map((s) => runCommand(t, s.cmd, {}, t.deps.ownerExec)));
    // Replace from the end so earlier offsets stay valid.
    for (let i = subs.length - 1; i >= 0; i--) {
      const r = results[i];
      const out = r.stdout === null ? `⟨${r.text}⟩` : r.stdout.replace(/\r?\n$/, "");
      const inline = out.includes("\n") ? `\n\`\`\`\n${cut(out, RESULT_CHARS)}\n\`\`\`\n` : out;
      text = text.slice(0, subs[i].start) + inline + text.slice(subs[i].end);
    }
    if (subs.length) notes.unshift(results.map((r) => r.text.split("\n")[0]).join("\n"));
  }
  const content = notes.length ? `${text}\n\n${notes.join("\n\n")}` : text;
  return [...messages.slice(0, -1), { ...last, content }];
}

/** The model's ```mosh blocks in one step's answer, run; null when it wrote none. */
export async function runModelBlocks(answer: string, t: MoshTurnOpts): Promise<string | null> {
  const blocks = moshBlocks(answer).slice(0, MAX_SCRIPTS);
  if (!blocks.length) {
    // A bare {"cmd": ...} answer: the model meant to run it.
    const bare = bareRunArgs(answer);
    if (!bare) return null;
    const { cmd, ...opts } = bare;
    return (await runCommand(t, cmd, opts)).text;
  }
  const parts: string[] = [];
  for (const b of blocks) parts.push((await runScript(t, b)).text);
  return parts.join("\n\n");
}

/** The follow-up turn that hands the model its block's output. */
export function continuation(results: string): ChatMessage {
  return {
    role: "user",
    content: `[moshscript output: the chat ran your mosh block on the c0mpute network]\n${results}\n\nContinue your answer from this output. Do not repeat what you already wrote and do not run the same block again.`,
  };
}

// ── streaming ───────────────────────────────────────────────────────────────

export type OpenStep = (messages: ChatMessage[], step: number) => Promise<ReadableStream<Uint8Array> | null>;

/**
 * A chat answer with moshscript: the person's turn runs first, then each model
 * step streams through as it comes, and a step that wrote a ```mosh block is
 * run and continued. Inner `[DONE]` and every finish chunk but the last are
 * held back, so clients see one answer. Tool events go out as
 * `c0mpute.plugin_event` chunks when the client reads them (`events`), else as
 * answer text so a plain OpenAI client still sees what ran.
 */
export function moshStream(o: {
  messages: ChatMessage[];
  open: OpenStep;
  deps: MoshDeps;
  /** Let the model run code (false: only the person's own $(…) and scripts run). */
  modelRuns: boolean;
  events: boolean;
  signal?: AbortSignal;
  maxSteps?: number;
  budget?: TurnBudget;
}): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const stop = new AbortController();
  const signal = o.signal ? AbortSignal.any([o.signal, stop.signal]) : stop.signal;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  const maxSteps = o.maxSteps ?? MAX_MODEL_STEPS;
  return new ReadableStream<Uint8Array>({
    cancel() {
      stop.abort();
      void reader?.cancel().catch(() => {});
    },
    async start(ctrl) {
      const push = (s: string) => {
        try {
          ctrl.enqueue(enc.encode(s));
        } catch {}
      };
      let id = `chatcmpl-mosh-${Date.now().toString(36)}`;
      let model = "auto";
      const created = Math.floor(Date.now() / 1000);
      const chunk = (content: string) => `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`;
      // Plain clients get each tool result as answer text; event clients get cards.
      const visible: string[] = [];
      const ran: string[] = [];
      const t: MoshTurnOpts = {
        deps: o.deps,
        budget: o.budget ?? new TurnBudget(),
        signal,
        status: (message) => push(`: status ${JSON.stringify({ state: "mosh", message })}\n\n`),
        emit: (e) => {
          if (e.type === "tool_result") ran.push(e.text);
          if (o.events) push(`data: ${JSON.stringify({ object: PLUGIN_EVENT_OBJECT, event: e })}\n\n`);
          else if (e.type === "tool_result") visible.push(e.text);
        },
      };
      const last = o.messages[o.messages.length - 1];
      const bare = last?.role === "user" && onlyRuns(last.content);
      const flushVisible = () => {
        if (!visible.length) return;
        push(chunk(`${visible.map((x) => `\n\n\`\`\`\n${x}\n\`\`\``).join("")}\n\n`));
        visible.length = 0;
      };
      try {
        let msgs = await runUserTurn(o.messages, t);
        if (bare) {
          // Nothing but commands: the output is the answer, no model (see onlyRuns).
          push(chunk(runsAnswer(ran)));
          push(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model: "moshscript", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
          return;
        }
        if (o.modelRuns) msgs = withMoshPrompt(msgs);
        // A plain client sees what its own $(…) ran only through the model's answer; say it first.
        flushVisible();
        for (let step = 0; ; step++) {
          if (signal.aborted) break;
          const body = await o.open(msgs, step);
          if (!body) break;
          reader = body.getReader();
          let buf = "";
          let answer = "";
          let held: string | null = null;
          let failed = false;
          const handle = (block: string) => {
            if (!block.trim()) return;
            if (!block.startsWith("data:")) return push(`${block}\n\n`);
            const data = block.slice(5).trim();
            if (data === "[DONE]") return;
            let j: { id?: string; model?: string; error?: unknown; choices?: Array<{ delta?: { content?: string }; finish_reason?: string | null }> };
            try {
              j = JSON.parse(data);
            } catch {
              return push(`${block}\n\n`);
            }
            if (j.error) failed = true;
            if (typeof j.id === "string") id = j.id;
            if (typeof j.model === "string" && j.model) model = j.model;
            const c = j.choices?.[0];
            const text = typeof c?.delta?.content === "string" ? c.delta.content : "";
            answer += text;
            if (c?.finish_reason) {
              // Hold the finish: the answer may go on after a block runs.
              if (text) push(chunk(text));
              held = `data: ${JSON.stringify({ ...j, choices: [{ ...c, delta: {} }] })}\n\n`;
              return;
            }
            push(`${block}\n\n`);
          };
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true }).replace(/\r\n/g, "\n");
            let k: number;
            while ((k = buf.indexOf("\n\n")) >= 0) {
              handle(buf.slice(0, k));
              buf = buf.slice(k + 2);
            }
          }
          handle(buf);
          reader = null;
          const results = !failed && o.modelRuns && step < maxSteps && !signal.aborted ? await runModelBlocks(answer, t) : null;
          if (results === null) {
            if (held) push(held);
            break;
          }
          flushVisible();
          push(chunk("\n\n"));
          msgs = [...msgs, { role: "assistant", content: answer }, continuation(results)];
        }
      } catch (e) {
        if (!signal.aborted) push(`data: ${JSON.stringify({ error: { message: e instanceof Error ? e.message : String(e), type: "c0mpute_error", code: 502 } })}\n\n`);
      } finally {
        push("data: [DONE]\n\n");
        try {
          ctrl.close();
        } catch {}
      }
    },
  });
}

/** Non-streaming: the same loop over a whole-answer call; the text is every step's answer joined. */
export async function moshChatText(o: {
  messages: ChatMessage[];
  complete: (messages: ChatMessage[]) => Promise<{ text: string; model: string }>;
  deps: MoshDeps;
  modelRuns: boolean;
  signal?: AbortSignal;
  emit?: (e: PluginEvent) => void;
  maxSteps?: number;
}): Promise<{ text: string; model: string; events: PluginEvent[] }> {
  const events: PluginEvent[] = [];
  const t: MoshTurnOpts = { deps: o.deps, budget: new TurnBudget(), signal: o.signal, emit: (e) => (events.push(e), o.emit?.(e)) };
  let msgs = await runUserTurn(o.messages, t);
  const last = o.messages[o.messages.length - 1];
  if (last?.role === "user" && onlyRuns(last.content)) {
    // Nothing but commands: the output is the answer, no model (see onlyRuns).
    const ran = events.flatMap((e) => (e.type === "tool_result" ? [e.text] : []));
    return { text: runsAnswer(ran), model: "moshscript", events };
  }
  if (o.modelRuns) msgs = withMoshPrompt(msgs);
  const parts: string[] = [];
  let model = "auto";
  for (let step = 0; ; step++) {
    const r = await o.complete(msgs);
    model = r.model || model;
    parts.push(r.text);
    const results = o.modelRuns && step < (o.maxSteps ?? MAX_MODEL_STEPS) ? await runModelBlocks(r.text, t) : null;
    if (results === null) break;
    if (!o.emit) parts.push(`\`\`\`\n${results}\n\`\`\``);
    msgs = [...msgs, { role: "assistant", content: r.text }, continuation(results)];
  }
  return { text: parts.join("\n\n"), model, events };
}

// ── the built-in plugin (plugin turns) ──────────────────────────────────────

export const MOSH_PLUGIN: Plugin = {
  slug: MOSH_SLUG,
  name: "moshscript",
  url: "builtin:mosh",
  enabled: true,
  tools: [
    {
      name: "run",
      title: "Run a shell command",
      description:
        "Run a shell command on the c0mpute network in a fresh locked-down container (no internet, 1 CPU, 512 MB) and get its stdout, stderr and exit code. Images: alpine (default), python, node, debian. Costs the person about $0.001 plus $0.0001 a second.",
      inputSchema: {
        type: "object",
        properties: {
          cmd: { type: "string", description: "the shell command (sh -c)" },
          image: { type: "string", enum: ["alpine", "python", "node", "debian"], description: "container image (default alpine)" },
          stdin: { type: "string", description: "text piped to the command" },
        },
        required: ["cmd"],
      },
      annotations: { destructiveHint: false, openWorldHint: false },
    },
    {
      name: "script",
      title: "Run a moshscript",
      description:
        "Run a moshscript (moshscript.com): JavaScript where $(cmd) runs a shell command on the c0mpute network and returns its stdout, net.exec(cmd, { image }) does the same as a promise, await ai(prompt) asks the network's models, and say()/console.log() print. Returns what the script printed.",
      inputSchema: {
        type: "object",
        properties: { script: { type: "string", description: "the moshscript source" } },
        required: ["script"],
      },
      annotations: { destructiveHint: false, openWorldHint: false },
    },
  ],
};

const toolResult = (text: string, isError: boolean): ToolResult => ({ isError, content: [{ type: "text", text }], text, modelText: text });

/** A plugin-loop call of mosh__run / mosh__script. Events come from the loop itself, so none here. */
export async function callMoshTool(tool: string, args: Record<string, unknown>, t: Omit<MoshTurnOpts, "emit">): Promise<ToolResult> {
  const quiet: MoshTurnOpts = { ...t, emit: () => {} };
  if (tool === "run") {
    const cmd = typeof args.cmd === "string" ? args.cmd : "";
    if (!cmd.trim()) return toolResult("cmd is required", true);
    const opts: ExecOpts = {};
    if (typeof args.image === "string") opts.image = args.image;
    if (typeof args.stdin === "string") opts.stdin = args.stdin;
    const r = await runCommand(quiet, cmd, opts);
    return toolResult(r.text, !r.ok);
  }
  if (tool === "script") {
    const script = typeof args.script === "string" ? args.script : "";
    if (!script.trim()) return toolResult("script is required", true);
    const r = await runScript(quiet, script);
    return toolResult(r.text, !r.ok);
  }
  return toolResult(`unknown tool ${tool}`, true);
}
