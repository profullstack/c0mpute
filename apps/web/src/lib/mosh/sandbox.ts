// A moshscript (moshscript.com) runner for chat: the script's JavaScript runs
// inside QuickJS (WebAssembly), never in this server's process, and its only
// ways out are the host calls below: `$(cmd)` / `net.exec(cmd)` (a command in a
// fresh, locked-down container on the c0mpute network, paid by the person) and
// `ai(prompt)` (the network's models). No filesystem, no fetch, no process,
// no timers: a model-written script cannot touch this machine.
//
// `$(cmd)` is synchronous in moshscript, but a network command is not, so the
// script is REPLAYED: it runs until it needs a result we do not have yet,
// stops, we run what it asked for (every pending net.exec / ai at once, so
// Promise.all fans out for real), cache the results by call order and run it
// again from the top. Math.random and Date.now are pinned per script so every
// pass takes the same path; a script that still diverges is stopped.

import { getQuickJS, type QuickJSContext, type QuickJSHandle, type QuickJSRuntime, type QuickJSWASMModule } from "quickjs-emscripten";
import { rewriteSubstitutions } from "./rewrite";

export type ExecOpts = { image?: string; max_usd?: number; timeout_secs?: number; stdin?: string; network?: boolean; env?: Record<string, string> };
/** What `$.last` / `net.exec()` give the script. */
export type ExecOutcome = { ok: boolean; code: number | null; stdout: string; stderr: string; cost_usd: number; duration_ms: number | null; host: string | null; image: string; timed_out: boolean; /** Ran on the person's own node (`/connect shell`): its name. */ owner?: string };
export type HostExec = (cmd: string, opts: ExecOpts) => Promise<ExecOutcome>;
export type HostAi = (prompt: string) => Promise<string>;

export type MoshLimits = {
  /** Network commands + ai() calls per script. */
  maxCalls: number;
  /** Spend cap for the whole script: the sum of each command's max_usd. */
  maxUsd: number;
  /** Wall clock for the whole script, network time included. */
  deadlineMs: number;
  /** CPU time for one pass of the JavaScript. */
  passMs: number;
  memoryBytes: number;
  /** Characters of printed output kept. */
  maxOutput: number;
};

export const DEFAULT_LIMITS: MoshLimits = { maxCalls: 8, maxUsd: 0.1, deadlineMs: 180_000, passMs: 2_000, memoryBytes: 64 * 1024 * 1024, maxOutput: 16_000 };
export const DEFAULT_EXEC_MAX_USD = 0.01;

/** One network call the script made, for narration and the bill. */
export type CallRecord =
  | { kind: "exec"; cmd: string; image: string; outcome: ExecOutcome | null; error: string | null }
  | { kind: "ai"; prompt: string; text: string | null; error: string | null };

export type MoshRunResult = { ok: boolean; output: string; error: string | null; calls: CallRecord[]; cost_usd: number; passes: number };

type Cached = { key: string; value: unknown; error: string | null };
type Wanted = { seq: number; key: string; kind: "exec" | "ai"; payload: { cmd?: string; opts?: Record<string, unknown>; prompt?: string } };

let qjs: Promise<QuickJSWASMModule> | null = null;
const quickjs = () => (qjs ??= getQuickJS());

/** Shebang line off; `$(cmd)` → `$("cmd")` exactly as moshscript does it. */
export function prepareSource(src: string): string {
  return rewriteSubstitutions(String(src).replace(/^#![^\n]*\n?/, ""));
}

/** The script's options as an exec request (both moshscript's camelCase and the API's snake_case). */
export function execOpts(o: Record<string, unknown> | undefined): ExecOpts {
  const x = o ?? {};
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  const out: ExecOpts = {};
  if (typeof x.image === "string") out.image = x.image;
  const max = num(x.max_usd) ?? num(x.maxUsd);
  if (max !== undefined) out.max_usd = max;
  const t = num(x.timeout_secs) ?? num(x.timeout);
  if (t !== undefined) out.timeout_secs = Math.floor(t);
  if (typeof x.stdin === "string") out.stdin = x.stdin;
  if (x.network === true) out.network = true;
  return out;
}

// The moshscript globals, in the sandbox. `__host(kind, json)` is the only
// door out; it answers JSON: {value} | {error} | {pending} | {suspend}.
const PRELUDE = String.raw`
"use strict";
const __fmt = (a) => a.map((x) => (typeof x === "string" ? x : (() => { try { return JSON.stringify(x); } catch { return String(x); } })())).join(" ");
const __ask = (kind, payload) => JSON.parse(__host(kind, JSON.stringify(payload === undefined ? null : payload)));
const __sync = (kind, payload) => {
  const r = __ask(kind, payload);
  if (r.suspend) throw new Error("__mosh_suspend__");
  if (r.error) throw new Error(r.error);
  return r.value;
};
const __async = (kind, payload) => {
  const r = __ask(kind, payload);
  if (r.pending) return new Promise(() => {});
  if (r.error) return Promise.reject(new Error(r.error));
  return Promise.resolve(r.value);
};
const __quote = (v) => {
  if (Array.isArray(v)) return v.map(__quote).join(" ");
  const s = v === null || v === undefined ? "" : String(v);
  if (s !== "" && /^[A-Za-z0-9_@%+=:,./-]+$/.test(s)) return s;
  return "'" + s.replace(/'/g, "'\\''") + "'";
};
const __tpl = (strings, values) => { let out = strings[0]; for (let i = 0; i < values.length; i++) out += __quote(values[i]) + strings[i + 1]; return out; };
const __chomp = (s) => String(s ?? "").replace(/\r?\n$/, "");
const __cfg = {};
globalThis.say = (...a) => { __host("out", JSON.stringify(__fmt(a))); };
globalThis.print = globalThis.say;
globalThis.console = { log: say, info: say, warn: say, error: say, debug: say };
function $(first, ...rest) {
  const cmd = Array.isArray(first) && Array.isArray(first.raw) ? __tpl(first, rest) : String(first ?? "");
  if (!cmd.trim()) throw new Error("moshscript: $() needs a command");
  const r = __sync("exec", { cmd, opts: { ...__cfg } });
  $.last = r;
  return __chomp(r.stdout);
}
$.last = null;
$.quote = __quote;
$.run = (cmd, opts = {}) => { const r = __sync("exec", { cmd: String(cmd), opts: { ...__cfg, ...opts } }); $.last = r; return r; };
$.config = (o = {}) => { Object.assign(__cfg, o); return { ...__cfg }; };
globalThis.$ = $;
globalThis.net = {
  exec(cmd, opts = {}) { return __async("aexec", { cmd: String(cmd), opts: { ...__cfg, ...opts } }).then((r) => { $.last = r; return r; }); },
  quote: __quote,
  config: $.config,
  get last() { return $.last; },
};
globalThis.ai = (prompt) => __async("ai", { prompt: String(prompt ?? "") }).then((r) => r.text);
{
  let s = __seed >>> 0;
  Math.random = () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const t0 = __t0;
  Date.now = () => t0;
}
globalThis.__state = { done: false, error: null };
`;

function setGlobal(ctx: QuickJSContext, name: string, value: string | number | unknown[] | Record<string, unknown>) {
  let h: QuickJSHandle;
  if (typeof value === "string") h = ctx.newString(value);
  else if (typeof value === "number") h = ctx.newNumber(value);
  else {
    const r = ctx.evalCode(`(${JSON.stringify(value)})`);
    if (r.error) {
      r.error.dispose();
      return;
    }
    h = r.value;
  }
  ctx.setProp(ctx.global, name, h);
  h.dispose();
}

/** Run a moshscript. Never throws: problems come back as `{ ok: false, error }`. */
export async function runMoshscript(
  source: string,
  host: { exec: HostExec; ai: HostAi; argv?: string[]; limits?: Partial<MoshLimits>; signal?: AbortSignal; now?: () => number },
): Promise<MoshRunResult> {
  const L = { ...DEFAULT_LIMITS, ...(host.limits ?? {}) };
  const now = host.now ?? Date.now;
  const started = now();
  const cache: Cached[] = [];
  const calls: CallRecord[] = [];
  let spent = 0;
  let cost = 0;
  let passes = 0;
  let code: string;
  try {
    code = prepareSource(source);
  } catch (e) {
    return { ok: false, output: "", error: `could not read the script: ${e instanceof Error ? e.message : e}`, calls, cost_usd: 0, passes };
  }
  const QJS = await quickjs();
  const seed = (started ^ 0x5eed) >>> 0;
  const finish = (ok: boolean, output: string, error: string | null): MoshRunResult => ({ ok, output: cut(output, L.maxOutput), error, calls, cost_usd: round6(cost), passes });

  for (;;) {
    if (host.signal?.aborted) return finish(false, "", "cancelled");
    if (now() - started > L.deadlineMs) return finish(false, "", `the script ran past its ${Math.round(L.deadlineMs / 1000)} s limit`);
    if (passes > L.maxCalls + 4) return finish(false, "", "the script kept asking for new results; stopped");
    passes++;
    const pass = runPass(QJS, code, { cache, seed, t0: started, argv: host.argv ?? [], passMs: L.passMs, memory: L.memoryBytes });
    if (pass.diverged) return finish(false, pass.output, pass.diverged);
    if (!pass.wanted.length) {
      return pass.error ? finish(false, pass.output, pass.error) : finish(true, pass.output, null);
    }
    // Run every result this pass waited for, at once, inside the budget.
    await Promise.all(
      pass.wanted.map(async (w) => {
        let value: unknown = null;
        let error: string | null = null;
        if (calls.length >= L.maxCalls) {
          error = `call budget used up (${L.maxCalls} network calls per script)`;
          calls.push(w.kind === "exec" ? { kind: "exec", cmd: w.payload.cmd ?? "", image: "", outcome: null, error } : { kind: "ai", prompt: w.payload.prompt ?? "", text: null, error });
        } else if (w.kind === "exec") {
          const opts = execOpts(w.payload.opts);
          const cap = opts.max_usd ?? DEFAULT_EXEC_MAX_USD;
          const rec: CallRecord = { kind: "exec", cmd: w.payload.cmd ?? "", image: opts.image ?? "alpine", outcome: null, error: null };
          calls.push(rec);
          if (spent + cap > L.maxUsd + 1e-9) {
            error = `spend cap reached ($${L.maxUsd} per script)`;
          } else {
            spent += cap;
            try {
              const o = await host.exec(rec.cmd, opts);
              cost += o.cost_usd;
              rec.outcome = o;
              value = o;
            } catch (e) {
              error = e instanceof Error ? e.message : String(e);
            }
          }
          rec.error = error;
        } else {
          const rec: CallRecord = { kind: "ai", prompt: w.payload.prompt ?? "", text: null, error: null };
          calls.push(rec);
          try {
            const text = await host.ai(rec.prompt);
            rec.text = text;
            value = { text };
          } catch (e) {
            error = e instanceof Error ? e.message : String(e);
          }
          rec.error = error;
        }
        cache[w.seq] = { key: w.key, value, error };
      }),
    );
  }
}

type Pass = { output: string; error: string | null; wanted: Wanted[]; diverged: string | null };

function runPass(QJS: QuickJSWASMModule, code: string, o: { cache: Cached[]; seed: number; t0: number; argv: string[]; passMs: number; memory: number }): Pass {
  const rt: QuickJSRuntime = QJS.newRuntime();
  rt.setMemoryLimit(o.memory);
  rt.setMaxStackSize(1024 * 1024);
  const deadline = Date.now() + o.passMs;
  let suspended = false;
  rt.setInterruptHandler(() => suspended || Date.now() > deadline);
  const ctx = rt.newContext();
  const out: string[] = [];
  const wanted: Wanted[] = [];
  let seq = 0;
  let diverged: string | null = null;
  let outLen = 0;
  try {
    const hostFn = ctx.newFunction("__host", (kindH, payloadH) => {
      const kind = ctx.getString(kindH);
      const raw = ctx.getString(payloadH);
      const answer = (v: unknown) => ctx.newString(JSON.stringify(v));
      if (kind === "out") {
        const line = String(JSON.parse(raw) ?? "");
        if (outLen < 200_000) {
          out.push(line);
          outLen += line.length + 1;
        }
        return answer({ value: null });
      }
      if (suspended) return answer({ suspend: true });
      const isAsync = kind === "aexec" || kind === "ai";
      const base: "exec" | "ai" = kind === "ai" ? "ai" : "exec";
      if (kind !== "exec" && kind !== "aexec" && kind !== "ai") return answer({ error: `unknown host call ${kind}` });
      const payload = (JSON.parse(raw) ?? {}) as Wanted["payload"];
      const key = `${base}:${raw}`;
      const n = seq++;
      const hit = o.cache[n];
      if (hit) {
        if (hit.key !== key) {
          diverged = "the script did something different when it ran again (keep it deterministic: the same calls in the same order)";
          suspended = true;
          return answer({ suspend: true });
        }
        return answer(hit.error ? { error: hit.error } : { value: hit.value });
      }
      wanted.push({ seq: n, key, kind: base, payload });
      if (isAsync) return answer({ pending: true });
      suspended = true;
      return answer({ suspend: true });
    });
    ctx.setProp(ctx.global, "__host", hostFn);
    hostFn.dispose();
    setGlobal(ctx, "__seed", o.seed);
    setGlobal(ctx, "__t0", o.t0);
    // net.exec is the async door (aexec); $() stays on the sync one (exec).
    const pre = ctx.evalCode(PRELUDE, "moshscript-prelude.js");
    if (pre.error) {
      const e = ctx.dump(pre.error);
      pre.error.dispose();
      return { output: "", error: `sandbox failed to start: ${errText(e)}`, wanted: [], diverged: null };
    }
    pre.value.dispose();
    setGlobal(ctx, "argv", o.argv);
    setGlobal(ctx, "env", {});
    const body = `(async () => {\n${code}\n})().then(() => { __state.done = true; }, (e) => { __state.done = true; __state.error = e && typeof e === "object" && "message" in e ? (e.name && e.name !== "Error" ? e.name + ": " : "") + e.message + (e.stack ? "\\n" + e.stack : "") : String(e); });`;
    const r = ctx.evalCode(body, "script.mosh");
    let error: string | null = null;
    if (r.error) {
      error = errText(ctx.dump(r.error));
      r.error.dispose();
    } else {
      r.value.dispose();
      const jobs = rt.executePendingJobs(-1);
      if (jobs.error) {
        error = errText(ctx.dump(jobs.error));
        jobs.error.dispose();
      }
    }
    if (!error) {
      const st = ctx.getProp(ctx.global, "__state");
      const state = ctx.dump(st) as { done: boolean; error: string | null };
      st.dispose();
      if (state?.error) error = state.error;
      else if (!state?.done && !wanted.length) error = "the script is waiting on something that never finishes";
    }
    if (suspended && !diverged && wanted.length) error = null;
    if (error && /interrupted/i.test(error) && !suspended) error = `the script used more than ${o.passMs} ms of CPU`;
    if (error?.includes("__mosh_suspend__")) error = null;
    return { output: out.join("\n"), error: error ? cleanStack(error) : null, wanted: diverged ? [] : wanted, diverged };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { output: out.join("\n"), error: /memory/i.test(msg) ? "the script ran out of memory (64 MB)" : msg, wanted: [], diverged };
  } finally {
    try {
      ctx.dispose();
      rt.dispose();
    } catch {}
  }
}

function errText(e: unknown): string {
  if (e && typeof e === "object") {
    const o = e as { name?: string; message?: string; stack?: string };
    if (o.message) return `${o.name && o.name !== "Error" ? `${o.name}: ` : ""}${o.message}`;
  }
  return String(e);
}

/** Drop QuickJS stack frames from the prelude; keep script.mosh ones. */
function cleanStack(s: string): string {
  return s
    .split("\n")
    .filter((l) => !l.includes("moshscript-prelude.js") && !l.includes("<eval>"))
    .join("\n")
    .trim();
}

function cut(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}\n…(output cut; ${s.length} characters in all)` : s;
}

const round6 = (x: number) => Math.round(x * 1e6) / 1e6;
