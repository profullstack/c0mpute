// Rent-a-builder (DIP 0042): an AI developer a renter hires to build and ship
// a small web app. It plans the app, writes the code with models on the
// c0mpute network, checks it in a sandboxed container on our own exec hosts
// (DIP 0040: no network, read-only root, capped CPU, memory and time), fixes
// what fails, deploys the site to c0mpute hosting and reports every step.
// The source is the renter's: they pull it and push it to their own c0mpute
// git repo with their own key. Billed at 2x what each run cost us, from the
// renter's c0mpute balance (CoinPay sub, never an email).
//
// Money, per run (every part is a named line the renter sees):
//   inference_usd  = prompt_tokens x input price + completion_tokens x output
//                    price, at the network's posted price (Infernet
//                    /api/v1/pricing) for the model that answered. Infernet
//                    bills these tokens to the renter as ordinary chat usage.
//   workspace_usd  = the run's wall-clock seconds x C0MPUTE_BUILDER_HOST_USD_PER_HOUR
//                    (the c0mpute.com server that holds the workspace and drives the agent).
//   containers_usd = container seconds on the exec host x C0MPUTE_BUILDER_BOX_USD_PER_HOUR
//                    (house exec jobs: never charged by exec, metered here).
//   deploy_usd     = 0 today: the c0mpute cloud node publishes on the network's
//                    free copies, and a renter's own node pays its own hosts.
//   fallback_usd   = tokens x list price of OpenAI/Anthropic for any call the
//                    c0mpute network could not answer in time (lib/ai/fallback.ts),
//                    from the provider's own usage numbers. We pay that bill, so
//                    it is a named line ("fallback: anthropic claude-haiku-5-5, ...").
//   cost_usd       = the sum of the five
//   fee_usd        = 2 x cost_usd - inference_usd, charged as Infernet usage
//                    kind "rent.builder" (house), idempotent per run.
// So the renter pays inference_usd + fee_usd = 2 x cost_usd. A run that did
// nothing billable (no tokens, no container time) charges nothing. Before
// every model call and every container the run checks that the worst case
// still fits under the renter's spend cap, and stops if it would not.
//
// Pure: storage, billing, inference, exec and deploy are passed in
// (lib/builder/server.ts wires them), so it runs under bun:test.

import { randomBytes } from "node:crypto";
import { NETWORK_MAX_TOKENS } from "../ai/fallback";
import { FALLBACK_OUTPUT_ALLOWANCE, OutOfBalance, isFallback, parseJsonObject, worstOf, type Charger, type LlmMessage, type LlmResult, type Price } from "../marketer/service";
import type { BuildFile, Builder, BuilderStatus, BuilderStore, Deploy, Plan, Run, Step, Tests } from "./store";

export { OutOfBalance };
export type { Charger, LlmMessage, LlmResult, Price };

export const MARKUP = 2;
export const KIND = "rent.builder";
export const MIN_BALANCE_USD = 0.25;
export const DEFAULT_CAP_USD = 5;
export const MIN_CAP_USD = 0.5;
export const MAX_CAP_USD = 500;
export const MAX_ACTIVE_PER_USER = 3;
export const MIN_DESCRIPTION = 20;
export const MAX_DESCRIPTION = 4000;
export const MAX_INSTRUCTION = 2000;
/** Files the plan may list (package.json is ours, on top). */
export const MAX_PLAN_FILES = 12;
export const MAX_FILES = 24;
export const MAX_FILE_BYTES = 120_000;
export const MAX_TOTAL_BYTES = 900_000;
/**
 * Output asked for per call. `file` is more than one network answer holds
 * (NETWORK_MAX_TOKENS, lib/ai/fallback.ts): the network returns what fits and
 * the file is continued; a paid fallback may use all of it.
 */
export const MAX_TOKENS = { plan: 1500, pick: 400, pickRetry: 1200, patch: 1500, file: 6000 } as const;
/** An existing file this size or bigger is changed with edit blocks first, not rewritten whole (a whole 10 KB page is 4000 tokens out, over two minutes on a GPU node). */
export const PATCH_MIN_BYTES = 6000;
/** Past this the file does not fit a prompt whole, so it is rewritten from its first part as before. */
export const PATCH_MAX_BYTES = 24_000;
/** Bounds one call's input for the cap check (prompts are cut to fit). */
export const MAX_INPUT_TOKENS = 12_000;
export const MAX_CALLS_PER_RUN = 60;
/** Times a file whose answer was cut off (the model hit its output limit) is continued before it is kept as it is. */
export const MAX_CONTINUES = 3;
export const FIX_ROUNDS = 2;
export const MAX_FIX_FILES = 4;
export const MAX_REVISE_FILES = 8;
export const TEST_TIMEOUT_SECS = 120;
export const MAX_RUN_MS = 45 * 60_000;
/** A new "run" request at most this often. */
export const MANUAL_GAP_MS = 60_000;
/** Runs one server drives at once. */
export const MAX_CONCURRENT = 2;
/** Workspace: a share of the c0mpute.com server (same rate as rent-a-marketer's server time). */
export const DEFAULT_HOST_USD_PER_HOUR = 0.02;
/**
 * Containers: a share of the exec host. Our rent/exec host (vienna) is a
 * $53/month 16-core VPS, about $0.0045 per core-hour; an exec container gets
 * 1 core and 512 MiB, so $0.01/hour covers the core, its memory and disk with
 * room for the host's idle time.
 */
export const DEFAULT_BOX_USD_PER_HOUR = 0.01;
const FALLBACK_PRICE: Price = { input_per_m_usd: 2, output_per_m_usd: 2 };

export class BuilderError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}
/** The next step could pass the renter's spend cap: stop before it. */
export class CapReached extends Error {}

export type Buyer = { id: string; coinpay_sub: string | null };
export type ExecJob = { cmd: string; image: "node"; stdin: string; env: Record<string, string>; timeout_secs: number };
export type ExecOutcome = { started: boolean; exit_code: number | null; stdout: string; stderr: string; duration_ms: number; timed_out: boolean; error: string | null };

export type BuilderDeps = {
  store: BuilderStore;
  charge: Charger;
  balance: (subject: string) => Promise<number | null>;
  isAdmin?: (subject: string) => Promise<boolean>;
  /** One chat completion billed to `subject`; tries the configured models in order. */
  llm: (subject: string, messages: LlmMessage[], maxTokens: number) => Promise<LlmResult>;
  price: (model: string) => Promise<Price | null>;
  models: string[];
  /** The dearest paid fallback's list price (bounds the cap checks too), or null with no paid fallback. */
  fallbackPrice?: Price | null;
  /** Run one command in a sandboxed container as a house job (never charged by exec). */
  exec: (ownerId: string, ref: string, job: ExecJob) => Promise<ExecOutcome>;
  /** Queue the site's files for c0mpute hosting under the renter's account. */
  deploy: (userId: string, site: string, files: { path: string; type: string; text: string }[]) => Promise<Deploy>;
  /** Where that deploy is now (live URL once published). */
  deployStatus: (userId: string, site: string) => Promise<Deploy | null>;
  hostUsdPerHour: number;
  boxUsdPerHour: number;
  topUpUrl: string;
  now?: () => Date;
};

export const BUILDER_ID = /^bld_[a-f0-9]{24}$/;
export const SITE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const round6 = (n: number) => Math.round(n * 1e6) / 1e6;
export const usd = (n: number) => `$${n < 0.01 && n > 0 ? n.toFixed(6) : n.toFixed(2)}`;

export type CostLine = { item: "inference" | "fallback" | "workspace" | "containers" | "deploy"; detail: string; cost_usd: number };

/** What one run cost us, line by line, and what the renter pays for it. */
export function runMoney(o: {
  prompt_tokens: number;
  completion_tokens: number;
  price: Price | null;
  model?: string | null;
  seconds: number;
  hostUsdPerHour: number;
  boxSeconds: number;
  boxUsdPerHour: number;
  deployUsd?: number;
  /** Paid OpenAI/Anthropic fallback calls, at list price. */
  fallbackUsd?: number;
  fallbackDetail?: string | null;
}) {
  const inference = o.price ? (o.prompt_tokens * o.price.input_per_m_usd + o.completion_tokens * o.price.output_per_m_usd) / 1e6 : 0;
  const fallback = Math.max(0, o.fallbackUsd ?? 0);
  const workspace = (Math.max(0, o.seconds) / 3600) * o.hostUsdPerHour;
  const containers = (Math.max(0, o.boxSeconds) / 3600) * o.boxUsdPerHour;
  const deploy = Math.max(0, o.deployUsd ?? 0);
  const cost = inference + fallback + workspace + containers + deploy;
  // The renter already pays `inference` to the network for the tokens; the fee
  // adds the rest of 2x cost (the paid fallback twice: nobody else bills it).
  const fee = MARKUP * cost - inference;
  const lines: CostLine[] = [
    {
      item: "inference",
      detail: `${o.prompt_tokens + o.completion_tokens} tokens${o.model ? ` on ${o.model}` : ""} at the network's posted price${o.price ? "" : " (price unavailable, not marked up)"}; billed by the network`,
      cost_usd: round6(inference),
    },
    ...(fallback > 0 || o.fallbackDetail ? [{ item: "fallback" as const, detail: o.fallbackDetail || "fallback: OpenAI/Anthropic at list price", cost_usd: round6(fallback) }] : []),
    { item: "workspace", detail: `${Math.round(o.seconds)} s of builder server time at ${usd(o.hostUsdPerHour)}/hour`, cost_usd: round6(workspace) },
    { item: "containers", detail: `${Math.round(o.boxSeconds)} s of sandboxed build/test containers at ${usd(o.boxUsdPerHour)}/hour`, cost_usd: round6(containers) },
    { item: "deploy", detail: "c0mpute hosting publish (free network copies)", cost_usd: round6(deploy) },
  ];
  return {
    inference_usd: round6(inference),
    fallback_usd: round6(fallback),
    host_usd: round6(workspace),
    box_usd: round6(containers),
    deploy_usd: round6(deploy),
    cost_usd: round6(cost),
    fee_usd: round6(fee),
    total_usd: round6(MARKUP * cost),
    lines,
  };
}

/** The most one model call of `maxTokens` could cost us: the dearer of the network's price and a paid fallback's (with its thinking allowance). */
export function callUsd(price: Price | null, maxTokens: number, fallbackPrice: Price | null = null): number {
  const p = worstOf(price, fallbackPrice) ?? FALLBACK_PRICE;
  const out = maxTokens + (fallbackPrice ? FALLBACK_OUTPUT_ALLOWANCE : 0);
  return (MAX_INPUT_TOKENS * p.input_per_m_usd + out * p.output_per_m_usd) / 1e6;
}

/** The most the first model call of a run (plus its server time) could cost the renter: the bar a run must clear to start. */
export function startUsd(price: Price | null, hostUsdPerHour: number, fallbackPrice: Price | null = null): number {
  return round6(MARKUP * (callUsd(price, MAX_TOKENS.plan, fallbackPrice) + (600 / 3600) * hostUsdPerHour));
}

/** Strip <think> blocks; take the first fenced block (the file), else the whole answer. */
export function extractCode(text: string): string {
  const t = text
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/^[\s\S]*?<\/think>/i, "")
    .trim();
  const m = /```[^\n`]*\n([\s\S]*?)\n?```/.exec(t);
  if (m) return m[1]!.replace(/\s+$/, "") + "\n";
  // An answer cut off inside its fence: keep what came after the opening line.
  const open = /^```[^\n`]*\n([\s\S]*)$/.exec(t);
  if (open) return open[1]!.replace(/\s+$/, "") + "\n";
  return t ? `${t}\n` : "";
}

/** True when the answer opens a fenced block and never closes it: the model ran out of output mid-file. */
export function isCutOff(text: string): boolean {
  const t = text
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/^[\s\S]*?<\/think>/i, "")
    .trim();
  const fences = t.match(/^```/gm)?.length ?? 0;
  return fences % 2 === 1;
}

/** A cut-off file without its last, half-written line (so a continuation starts on a clean line). */
export function wholeLines(code: string): string {
  const body = code.replace(/\s+$/, "");
  const nl = body.lastIndexOf("\n");
  return nl < 0 ? "" : `${body.slice(0, nl)}\n`;
}

/** Join a cut-off file and its continuation, dropping lines the model repeated at the seam. */
export function joinContinuation(head: string, more: string): string {
  const a = head.replace(/\s+$/, "").split("\n");
  const b = more.replace(/^\n+/, "").split("\n");
  let overlap = 0;
  for (let n = Math.min(8, a.length, b.length); n > 0; n--) {
    if (a.slice(-n).every((line, i) => line.trim() === b[i]!.trim()) && a.slice(-n).some((line) => line.trim())) {
      overlap = n;
      break;
    }
  }
  return `${a.join("\n")}\n${b.slice(overlap).join("\n").replace(/\s+$/, "")}\n`;
}

/** An answer without the model's thinking: closed <think> blocks, a stray closing tag, and a block that never closed. */
function stripThink(text: string): string {
  return text
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/^[\s\S]*?<\/think>/i, "")
    .replace(/<think>[\s\S]*$/i, "")
    .trim();
}

/**
 * Apply SEARCH/REPLACE edit blocks to a file. All or nothing: null when the
 * answer has no block, a SEARCH is not in the file (compared exactly, then
 * line by line ignoring indentation), or it matches in more than one place.
 * The caller then rewrites the whole file, as before.
 *
 *   <<<<<<< SEARCH
 *   lines copied from the file
 *   =======
 *   the new lines
 *   >>>>>>> REPLACE
 */
export function applyEdits(text: string, answer: string): { text: string; edits: number } | null {
  const blocks = [...stripThink(answer).matchAll(/^<{5,9} ?SEARCH[ \t]*\n([\s\S]*?)\n?^={5,9}[ \t]*\n([\s\S]*?)\n?^>{5,9} ?REPLACE/gm)];
  if (!blocks.length) return null;
  let out = text;
  for (const b of blocks) {
    const search = b[1]!;
    const replace = b[2]!;
    if (!search.trim()) return null;
    const at = out.indexOf(search);
    if (at >= 0) {
      if (out.indexOf(search, at + 1) >= 0) return null;
      // Deleting whole lines takes their line break with them.
      const end = at + search.length + (replace === "" && out[at + search.length] === "\n" ? 1 : 0);
      out = out.slice(0, at) + replace + out.slice(end);
      continue;
    }
    const lines = out.split("\n");
    const want = search.split("\n").map((l) => l.trim());
    while (want.length && !want[0]) want.shift();
    while (want.length && !want[want.length - 1]) want.pop();
    const hits: number[] = [];
    for (let i = 0; i + want.length <= lines.length; i++) {
      if (want.every((w, k) => lines[i + k]!.trim() === w)) hits.push(i);
    }
    if (hits.length !== 1) return null;
    out = [...lines.slice(0, hits[0]!), ...(replace === "" ? [] : replace.split("\n")), ...lines.slice(hits[0]! + want.length)].join("\n");
  }
  if (out === text) return null;
  return { text: out.endsWith("\n") ? out : `${out}\n`, edits: blocks.length };
}

const SEG = "[A-Za-z0-9_-][A-Za-z0-9._-]{0,80}";
const PATH = new RegExp(`^${SEG}(?:/${SEG}){0,4}$`);
/** A file the builder may write: under public/ or test/, or README.md (package.json is ours). */
export function cleanFilePath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const p = raw.trim().replace(/^\.?\/+/, "");
  if (!PATH.test(p) || p.split("/").some((s) => s === ".." || s.startsWith("."))) return null;
  if (p === "README.md") return p;
  if (/^public\/./.test(p) && p.split("/").length <= 5) return p;
  if (/^test\/[^/]+\.test\.(?:js|mjs)$/.test(p)) return p;
  return null;
}

const PATH_IN_TEXT = /(?<![A-Za-z0-9_.\/-])(?:(?:public|test)\/[A-Za-z0-9._\/-]+|README\.md(?![A-Za-z0-9_\/-]))/g;

/**
 * The files a "which files?" answer names when it is not the JSON asked for:
 * a JSON answer cut off at the output limit (every whole "path" entry before
 * the cut counts), or prose that names paths. Deletions are never read
 * loosely. The 9B answered a two-part change this way and the run stopped
 * with "the model did not name any file to change" (issue #719).
 */
export function loosePick(text: string, max: number): { path: string; purpose: string }[] {
  const body = stripThink(text).split(/"delete"\s*:/)[0]!;
  const out: { path: string; purpose: string }[] = [];
  const add = (raw: string, purpose: string) => {
    const p = cleanFilePath(raw.replace(/[.,;:)\]]+$/, ""));
    if (p && !out.some((c) => c.path === p)) out.push({ path: p, purpose: purpose.slice(0, 300) });
  };
  for (const m of body.matchAll(/"path"\s*:\s*"([^"\n]+)"(?:\s*,\s*"purpose"\s*:\s*"((?:[^"\\\n]|\\.)*)")?/g)) add(m[1]!, (m[2] ?? "").replace(/\\(.)/g, "$1"));
  if (!out.length) for (const m of body.matchAll(PATH_IN_TEXT)) add(m[0], "");
  return out.slice(0, max);
}

/**
 * The app's files that `text` names: by full path ("public/js/app.js", also
 * inside "/work/app/public/js/app.js"), by the path the site serves it at
 * ("js/app.js"), and with `byName` by a file name that only one file has
 * ("index.html", "sw.js"). With `byName`, new paths under public/ or test/
 * that the text spells out count too.
 */
export function namedFiles(text: string, paths: string[], byName = false): string[] {
  const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const has = (needle: string) => new RegExp(`(?<![A-Za-z0-9_.-])${esc(needle)}(?![A-Za-z0-9_/-]|\\.[A-Za-z0-9])`).test(text);
  const base = (p: string) => p.split("/").pop()!;
  const out: string[] = [];
  for (const p of paths) {
    if (p === "package.json") continue;
    const served = p.startsWith("public/") ? p.slice("public/".length) : p;
    const unique = paths.filter((q) => base(q) === base(p)).length === 1;
    if (has(p) || (served.includes("/") && has(served)) || (byName && unique && has(base(p)))) out.push(p);
  }
  if (byName) {
    for (const m of text.matchAll(PATH_IN_TEXT)) {
      const p = cleanFilePath(m[0].replace(/[.,;:)\]]+$/, ""));
      if (p && !out.includes(p)) out.push(p);
    }
  }
  return out;
}

/** Scripts that touch the page or the browser when imported: not what a node unit test can load. */
const DOM_BOUND = /^(?:app|main|index|ui|dom|view|render|sw|service-worker|register-sw|pwa|install)\.m?js$/;

/**
 * A plan with no test file gets one: unit tests for a logic module the plan
 * already has, or for a small new one (public/js/logic.js) when every script
 * it lists is tied to the page. The prompt asks for a test file and the model
 * still left it out, so the build "passed" on a syntax check alone (issue
 * #719). Returns the plan's files (never more than `max`) and what was added.
 */
export function ensureTestTarget(listed: { path: string; purpose: string }[], max = MAX_PLAN_FILES): { files: { path: string; purpose: string }[]; added: string[] } {
  if (listed.some((f) => f.path.startsWith("test/"))) return { files: listed.slice(0, max), added: [] };
  const out = [...listed];
  const added: string[] = [];
  const i = out.findIndex((f) => /^public\/.+\.m?js$/.test(f.path) && !DOM_BOUND.test(f.path.split("/").pop()!));
  let mod = i >= 0 ? out[i]!.path : null;
  // The module the test will import has to load in plain node.
  if (i >= 0) out[i] = { path: out[i]!.path, purpose: `${out[i]!.purpose}${out[i]!.purpose ? "; " : ""}no DOM access when imported, so its functions can be unit tested`.slice(0, 300) };
  if (!mod) {
    mod = "public/js/logic.js";
    // First, so the scripts written after it can import it.
    out.unshift({ path: mod, purpose: "the app's pure functions (calculations, formatting, validation) that the page's script imports; no DOM access when imported, so they can be unit tested" });
    added.push(mod);
  }
  const test = `test/${mod.split("/").pop()!.replace(/\.m?js$/, "")}.test.js`;
  out.push({ path: test, purpose: `unit tests (node:test, node:assert/strict) for the pure functions ${mod} exports` });
  added.push(test);
  const keep = new Set(["public/index.html", "README.md", mod, test]);
  for (let i = out.length - 1; i >= 0 && out.length > max; i--) if (!keep.has(out[i]!.path)) out.splice(i, 1);
  return { files: out.slice(0, max), added };
}

/** Browser-only APIs (and the service worker file itself) that node's test runner does not have. */
const BROWSER_ONLY =
  /\b(?:caches|CacheStorage|serviceWorker|ServiceWorker\w*|skipWaiting|clients\.claim|indexedDB|localStorage|sessionStorage|document\.|window\.|navigator\.|Notification|jsdom)\b|\bself\.|(?:^|[/"'`])(?:sw|service-worker)\.js\b/;

/** Node saying a browser global is missing: the test (or a module it loads) needs a browser. */
const NO_BROWSER = /ReferenceError: (?:document|window|navigator|self|caches|localStorage|sessionStorage|indexedDB|Notification|location|history) is not defined/;

/**
 * Test files that exercise browser-only APIs: a service worker, the Cache
 * API, storage, the DOM. Node has none of them, so such a test fails on its
 * own mocks ("cache.put is not a function") whatever the app does; a build
 * lost a working app to one (issue #719). When the test run's `output` shows
 * node missing a browser global, tests that import a script which uses those
 * APIs count too: that script cannot load outside a browser.
 */
export function browserBoundTests(files: BuildFile[], output = ""): string[] {
  const byPath = new Map(files.map((f) => [f.path, f.text]));
  const loadsBrowserCode = (f: BuildFile) => {
    if (!NO_BROWSER.test(output)) return false;
    for (const m of f.text.matchAll(/\b(?:from|import)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g)) {
      const parts = f.path.split("/").slice(0, -1);
      for (const seg of m[1]!.split("/")) {
        if (seg === "..") parts.pop();
        else if (seg !== ".") parts.push(seg);
      }
      const text = byPath.get(parts.join("/"));
      if (text && BROWSER_ONLY.test(text)) return true;
    }
    return false;
  };
  return files.filter((f) => f.path.startsWith("test/") && (BROWSER_ONLY.test(f.text) || loadsBrowserCode(f))).map((f) => f.path);
}

const TYPES: Record<string, string> = {
  html: "text/html",
  css: "text/css",
  js: "text/javascript",
  mjs: "text/javascript",
  json: "application/json",
  webmanifest: "application/manifest+json",
  svg: "image/svg+xml",
  txt: "text/plain",
  md: "text/markdown",
  xml: "application/xml",
};
export const typeOf = (path: string) => TYPES[path.split(".").pop()?.toLowerCase() ?? ""] ?? "text/plain";

/** The files of the deployed site: public/** at the site root. */
export function siteFiles(files: BuildFile[]) {
  return files.filter((f) => f.path.startsWith("public/")).map((f) => ({ path: f.path.slice("public/".length), type: typeOf(f.path), text: f.text }));
}

/** package.json, written by us so `node --test` and ESM imports just work. */
export function packageJson(site: string): BuildFile {
  return { path: "package.json", text: `${JSON.stringify({ name: site, private: true, type: "module", scripts: { test: "node --test" } }, null, 2)}\n` };
}

/** `/js/app.js` as seen from `public/js/other.js` or `public/index.html`: a path relative to the file that names it. */
function relativeRef(from: string, ref: string, dotted = false): string {
  const m = /^([^?#]*)(.*)$/.exec(ref)!;
  const dir = from.split("/").slice(1, -1);
  const to = m[1]!.replace(/^\/+/, "").split("/").filter(Boolean);
  let same = 0;
  while (same < dir.length && same < to.length - 1 && dir[same] === to[same]) same++;
  const rel = [...dir.slice(same).map(() => ".."), ...to.slice(same)].join("/") || ".";
  return `${dotted && !rel.startsWith(".") ? "./" : ""}${rel === "." ? "./" : rel}${m[2]}`;
}

/**
 * c0mpute hosting serves a site under /s/<id>/, so a reference that starts
 * with "/" (which the model writes by habit) points at the gateway's root and
 * 404s: a build shipped with an empty menu because `import ... from
 * "/js/menu.js"` never loaded (2026-12-04). Rewrite every root reference we
 * can see to a relative one: src/href in HTML, imports and the service worker
 * registration in scripts, url() in CSS, and the manifest's start_url, scope
 * and icons. Returns the files and how many references changed.
 */
export function relativeRoots(files: BuildFile[]): { files: BuildFile[]; changed: number } {
  let changed = 0;
  const PAGE = "public/index.html";
  const have = new Set(files.map((f) => f.path));
  const root = (ref: string) => /^\/(?!\/)/.test(ref);
  const out = files.map((f) => {
    if (!f.path.startsWith("public/")) return f;
    const ext = f.path.split(".").pop()?.toLowerCase();
    let text = f.text;
    // Imports resolve against the file that names them; everything else a
    // script names (fetch, register, cache lists) resolves against the page,
    // which v1 keeps at the site's top level.
    const swap = (re: RegExp, dotted: boolean, base = f.path, only?: (ref: string) => boolean) => {
      text = text.replace(re, (all: string, pre: string, ref: string, post: string) => {
        if (!root(ref) || (only && !only(ref))) return all;
        changed++;
        return `${pre}${relativeRef(base, ref, dotted)}${post}`;
      });
    };
    const script = () => {
      swap(/(\bfrom\s*["'])([^"']+)(["'])/g, true);
      swap(/(\bimport\s*\(?\s*["'])([^"']+)(["'])/g, true);
      swap(/(\.register\(\s*["'`])([^"'`]+)(["'`])/g, false, PAGE);
      // Any other quoted root path that names a file of this app ("/index.html" in a cache list).
      swap(/(["'`])(\/[A-Za-z0-9._~/-]+)(["'`])/g, false, PAGE, (ref) => have.has(`public${ref}`));
    };
    if (ext === "html") {
      swap(/(\b(?:src|href|action|poster)\s*=\s*["'])([^"'<>]+)(["'])/gi, false);
      script();
    } else if (ext === "js" || ext === "mjs") {
      script();
    } else if (ext === "css") {
      swap(/(\burl\(\s*["']?)([^"')\s]+)(["']?\s*\))/gi, false);
    } else if (ext === "webmanifest" || (ext === "json" && /manifest/.test(f.path))) {
      try {
        const o = JSON.parse(text) as Record<string, unknown>;
        const before = changed;
        for (const k of ["start_url", "scope", "id"]) if (typeof o[k] === "string" && root(o[k] as string)) (o[k] = relativeRef(f.path, o[k] as string, true)), changed++;
        for (const list of [o.icons, o.screenshots, o.shortcuts]) {
          for (const x of Array.isArray(list) ? (list as Record<string, unknown>[]) : []) {
            for (const k of ["src", "url"]) if (x && typeof x[k] === "string" && root(x[k] as string)) (x[k] = relativeRef(f.path, x[k] as string)), changed++;
          }
        }
        if (changed > before) text = `${JSON.stringify(o, null, 2)}\n`;
      } catch {}
    }
    return text === f.text ? f : { path: f.path, text };
  });
  return { files: out, changed };
}

/** Problems a static check finds: a missing index.html, links to files that do not exist, broken JSON, bad imports. */
export function staticProblems(files: BuildFile[]): string[] {
  const have = new Set(files.map((f) => f.path));
  const out: string[] = [];
  if (!have.has("public/index.html")) out.push("public/index.html is missing (the site's home page)");
  const resolve = (from: string, ref: string): string | null => {
    const r = ref.split(/[?#]/)[0]!;
    if (!r || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(ref)) return null;
    const base = r.startsWith("/") ? ["public"] : from.split("/").slice(0, -1);
    for (const seg of r.replace(/^\/+/, "").split("/")) {
      if (seg === "" || seg === ".") continue;
      if (seg === "..") base.pop();
      else base.push(seg);
    }
    let p = base.join("/");
    if (r.endsWith("/") || p === "public") p = `${p.replace(/\/$/, "")}/index.html`;
    return p;
  };
  for (const f of files) {
    const ext = f.path.split(".").pop()?.toLowerCase();
    if (f.path.startsWith("public/") && (ext === "html" || ext === "js" || ext === "mjs")) {
      // A service worker is registered against the page, and an app that names one it never wrote is not installable.
      for (const m of f.text.matchAll(/\.register\(\s*["'`]([^"'`$]+)["'`]/g)) {
        const p = resolve("public/index.html", m[1]!.trim());
        if (p && p.startsWith("public/") && !have.has(p)) out.push(`${f.path} registers the service worker ${m[1]} but ${p} does not exist`);
      }
    }
    if (ext === "html") {
      for (const m of f.text.matchAll(/\b(?:src|href)\s*=\s*["']([^"'<>]+)["']/gi)) {
        const p = resolve(f.path, m[1]!.trim());
        if (p && p.startsWith("public/") && !have.has(p)) out.push(`${f.path} links to ${m[1]} but ${p} does not exist`);
      }
    } else if (ext === "json" || ext === "webmanifest") {
      try {
        JSON.parse(f.text);
      } catch (e) {
        out.push(`${f.path} is not valid JSON (${e instanceof Error ? e.message.slice(0, 120) : "parse error"})`);
      }
    } else if (ext === "js" || ext === "mjs") {
      for (const m of f.text.matchAll(/(?:^|\n)\s*(?:import|export)\s[^;]*?\bfrom\s*["'](\.{1,2}\/[^"']+)["']|(?:^|\n)\s*import\s*["'](\.{1,2}\/[^"']+)["']/g)) {
        const ref = (m[1] ?? m[2])!;
        const p = resolve(f.path, ref);
        if (p && !have.has(p)) out.push(`${f.path} imports ${ref} but ${p} does not exist`);
      }
    }
  }
  return [...new Set(out)].slice(0, 20);
}

/** Writes the files from stdin into /work/app (inside the container; node -e is CommonJS). */
export const WRITER = `const fs=require("fs"),p=require("path");const r="/work/app";for(const f of JSON.parse(fs.readFileSync(0,"utf8"))){const d=p.resolve(r,f.path);if(!d.startsWith(r+"/"))continue;fs.mkdirSync(p.dirname(d),{recursive:true});fs.writeFileSync(d,f.text)}`;
/** Syntax-check every script, then run the unit tests if there are any. */
export const CHECK_CMD = `node -e "$C0_WRITE" && cd /work/app && echo "== node --check" && for f in $(find public test -name '*.js' -o -name '*.mjs' 2>/dev/null); do node --check "$f" || exit 3; done && if ls test/*.test.js test/*.test.mjs 2>/dev/null | grep -q .; then echo "== node --test" && node --test 2>&1; else echo "no unit tests"; fi`;

const tail = (s: string, n: number) => (s.length > n ? `...${s.slice(-n)}` : s);
const slug = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");

/** What the renter sees. Source is listed by path and size; GET .../files returns it. */
export function view(b: Builder, runs: Run[] = [], live: Deploy | null = null) {
  const lastDeploy = live ?? runs.find((r) => r.deploy)?.deploy ?? null;
  return {
    id: b.id,
    name: b.name,
    status: b.status,
    running: !!b.running_at,
    queued: !b.running_at && !!b.next_run_at && b.status === "active",
    request: b.request,
    site: b.site,
    url: lastDeploy?.url ?? null,
    deploy: lastDeploy,
    description: b.description,
    stack: b.stack,
    plan: b.plan,
    files: b.files.map((f) => ({ path: f.path, bytes: Buffer.byteLength(f.text, "utf8") })),
    repo: {
      pull: `c0mpute rent builder pull ${b.id} ./${b.site}`,
      push: `c0mpute rent builder pull ${b.id} ./${b.site} --push`,
      note: "pulls the source; --push also runs c0mpute git init + push, so the repo is signed by your own key",
    },
    cap_usd: b.cap_usd,
    spent_usd: round6(b.spent_usd),
    cost_usd: round6(b.cost_usd),
    markup: MARKUP,
    error: b.error,
    created_at: b.created_at,
    runs: runs.map((r) => {
      const costs: CostLine[] = [
        { item: "inference", detail: `${r.prompt_tokens + r.completion_tokens} tokens${r.model ? ` on ${r.model}` : ""}, billed by the network`, cost_usd: r.inference_usd },
        ...(r.fallback_usd > 0 || r.fallback ? [{ item: "fallback" as const, detail: r.fallback || "fallback: OpenAI/Anthropic at list price", cost_usd: r.fallback_usd }] : []),
        { item: "workspace", detail: `${Math.round(r.host_seconds)} s of builder server time`, cost_usd: r.host_usd },
        { item: "containers", detail: `${Math.round(r.box_seconds)} s of sandboxed build/test containers`, cost_usd: r.box_usd },
        { item: "deploy", detail: "c0mpute hosting publish (free network copies)", cost_usd: r.deploy_usd },
      ];
      return {
        id: r.id,
        kind: r.kind,
        instruction: r.instruction,
        status: r.status,
        started_at: r.started_at,
        ended_at: r.ended_at,
        model: r.model,
        tokens: { prompt: r.prompt_tokens, completion: r.completion_tokens },
        costs,
        cost_usd: r.cost_usd,
        total_usd: round6(MARKUP * r.cost_usd),
        fee_usd: r.fee_usd,
        paid_usd: round6(r.inference_usd + (r.charged ? r.fee_usd : 0)),
        charged: r.charged,
        charge_error: r.charge_error,
        steps: r.steps,
        tests: r.tests,
        deploy: r.deploy,
        report: r.report,
        error: r.error,
      };
    }),
  };
}
export type BuilderView = ReturnType<typeof view>;

/** Order to write files in: logic, styles, pages, the service worker, tests, docs. */
function writeOrder(path: string): number {
  if (path.startsWith("test/")) return 5;
  if (path === "README.md") return 6;
  if (/\/(?:sw|service-worker)\.js$/.test(path)) return 4;
  if (path.endsWith(".js") || path.endsWith(".mjs")) return 1;
  if (path.endsWith(".css")) return 2;
  if (path.endsWith(".html")) return 3;
  return 2;
}

const STACK_RULES = `Constraints for this builder (v1): a static web app. HTML, CSS and plain JavaScript ES modules, all under public/ (public/index.html is the home page), no build step, no npm dependencies, no server code, no external CDNs. The site is served from a folder, not from a domain root, so every link, script, import, fetch, manifest entry and service worker path is relative (js/app.js, ./logic.js, ./), never one that starts with "/". It may be an installable PWA (public/manifest.webmanifest and a service worker). Put logic worth testing in public/js/*.js modules that do not touch the DOM when imported, and write unit tests in test/*.test.js with node:test and node:assert/strict that import those modules (for example "../public/js/logic.js"). Tests run in plain node, which has no browser: test pure functions only, and never test, import or mock browser-only APIs (service workers, the Cache API, caches, fetch, document, window, navigator, localStorage, IndexedDB, notifications); the service worker and the scripts that touch the page get no test. Keep every file short enough to write in one answer: about 250 lines at most, and a test file has at most 10 short tests. README.md says what it is and how to run the tests (npm test). Plain, specific copy; no lorem ipsum; no em dashes.`;

export function createBuilderService(d: BuilderDeps) {
  const now = () => d.now?.() ?? new Date();
  const iso = (t: Date | number) => new Date(t).toISOString();
  const admin = async (sub: string) => (d.isAdmin ? await d.isAdmin(sub).catch(() => false) : false);
  const active = new Map<string, Promise<Run>>();

  async function owned(user: Buyer, id: string): Promise<Builder> {
    const b = BUILDER_ID.test(id) ? await d.store.get(id) : null;
    if (!b || b.user_id !== user.id) throw new BuilderError(404, "not_found", `no builder ${id} on this account`);
    return b;
  }

  async function firstPrice(): Promise<Price | null> {
    return d.models[0] ? await d.price(d.models[0]).catch(() => null) : null;
  }
  async function startBar(): Promise<number> {
    return startUsd(await firstPrice(), d.hostUsdPerHour, d.fallbackPrice ?? null);
  }

  async function full(b: Builder) {
    const runs = await d.store.runs(b.id, 20);
    const hasDeploy = runs.some((r) => r.deploy?.push_id);
    const live = hasDeploy ? await d.deployStatus(b.user_id, b.site).catch(() => null) : null;
    return view(b, runs, live);
  }

  /** One run of `b` (already claimed). Never throws. */
  async function runOnce(b: Builder): Promise<Run> {
    const t0 = now();
    const kind: Run["kind"] = b.plan && b.files.length && b.request ? "revise" : "build";
    const instruction = kind === "revise" ? b.request : null;
    const run = await d.store.insertRun({
      id: `run_${randomBytes(9).toString("base64url")}`,
      builder_id: b.id,
      kind,
      instruction,
      status: "running",
      started_at: iso(t0),
      ended_at: null,
      model: null,
      prompt_tokens: 0,
      completion_tokens: 0,
      inference_usd: 0,
      fallback_usd: 0,
      fallback: null,
      host_seconds: 0,
      host_usd: 0,
      box_seconds: 0,
      box_usd: 0,
      deploy_usd: 0,
      cost_usd: 0,
      fee_usd: 0,
      charged: false,
      charge_error: null,
      steps: [],
      tests: null,
      deploy: null,
      report: null,
      error: null,
    });

    let prompt = 0;
    let completion = 0;
    let calls = 0;
    let model: string | null = null;
    let priceOf: Price | null = null;
    const startPrice = await firstPrice();
    let inference = 0;
    let fallback = 0;
    const fallbackLines: string[] = [];
    let boxSeconds = 0;
    const steps: Step[] = [];
    let plan: Plan | null = b.plan;
    let files: BuildFile[] = b.files.map((f) => ({ ...f }));
    let tests: Tests | null = null;
    let deploy: Deploy | null = null;
    let error: string | null = null;
    let pause: string | null = null;
    let capped: string | null = null;

    const step = async (name: string, detail: string) => {
      steps.push({ at: iso(now()), step: name, detail: detail.slice(0, 600) });
      await d.store.updateRun(run.id, { steps }).catch(() => {});
    };

    /** Stop before anything that could pass the cap or the run's limits. */
    const guard = (nextUsdAtCost: number) => {
      const elapsed = (now().getTime() - t0.getTime()) / 1000;
      if (elapsed * 1000 > MAX_RUN_MS) throw new Error(`the run hit its ${MAX_RUN_MS / 60_000} minute limit; what it wrote so far is kept`);
      const soFar = inference + fallback + (elapsed / 3600) * d.hostUsdPerHour + (boxSeconds / 3600) * d.boxUsdPerHour;
      if (b.spent_usd + MARKUP * (soFar + nextUsdAtCost) > b.cap_usd) {
        throw new CapReached(`the next step could pass your ${usd(b.cap_usd)} spend cap (spent ${usd(b.spent_usd)} before this run, about ${usd(MARKUP * soFar)} in it); raise the cap to continue`);
      }
    };

    const ask = async (messages: LlmMessage[], max: number) => {
      if (calls >= MAX_CALLS_PER_RUN) throw new Error(`the run used its ${MAX_CALLS_PER_RUN} model calls`);
      guard(callUsd(priceOf ?? startPrice, max, d.fallbackPrice ?? null) + (600 / 3600) * d.hostUsdPerHour);
      calls++;
      const r = await d.llm(b.coinpay_sub, messages, max);
      if (isFallback(r)) {
        // We paid OpenAI/Anthropic for this call: its own cost line, not network tokens.
        model ??= `${r.provider}:${r.model}`;
        fallback += Math.max(0, r.cost_usd ?? 0);
        fallbackLines.push(r.cost_line ?? `fallback: ${r.provider} ${r.model}, ${r.prompt_tokens + r.completion_tokens} tokens, ${usd(r.cost_usd ?? 0)}`);
        await step("fallback", `${r.provider} ${r.model} answered (c0mpute did not in time), ${usd(r.cost_usd ?? 0)} at list price`);
        return { text: r.text, cut: r.finish_reason === "length" || r.completion_tokens >= max + FALLBACK_OUTPUT_ALLOWANCE };
      }
      prompt += r.prompt_tokens;
      completion += r.completion_tokens;
      model = r.model;
      const pr = await d.price(r.model).catch(() => null);
      if (pr) {
        priceOf = pr;
        inference += (r.prompt_tokens * pr.input_per_m_usd + r.completion_tokens * pr.output_per_m_usd) / 1e6;
      }
      // The network holds an answer to NETWORK_MAX_TOKENS whatever was asked for.
      return { text: r.text, cut: r.finish_reason === "length" || r.completion_tokens >= Math.min(max, NETWORK_MAX_TOKENS) };
    };

    const brief = () =>
      `App: ${plan?.title ?? b.name}\nWhat it is: ${plan?.summary ?? ""}\nThe renter's description:\n${b.description}\n${b.stack ? `Stack selection (profullstack.com/stack/build): ${JSON.stringify(b.stack)}\n` : ""}`;

    const planList = () => {
      const listed = new Map((plan?.files ?? []).map((f) => [f.path, f.purpose]));
      for (const f of files) if (!listed.has(f.path) && f.path !== "package.json") listed.set(f.path, "(existing file)");
      return [...listed].map(([p, why]) => `- ${p}: ${why}`).join("\n");
    };

    /** Write (or rewrite) these files, one model call each. */
    const writeFiles = async (targets: { path: string; purpose: string }[], context: string | null) => {
      const order = [...targets].sort((a, b2) => writeOrder(a.path) - writeOrder(b2.path));
      for (const t of order) {
        const others = files.filter((f) => f.path !== t.path && f.path !== "package.json");
        const current = files.find((f) => f.path === t.path);
        // A change to a file that exists already has that file to go on, so
        // it gets a third of the other files' text: the fix round's prompt
        // was 10k tokens, most of it excerpts the rewrite did not need, and
        // the network could not finish it in time (issue #719).
        const rewrite = !!current && !!context;
        // Tests see the modules they import in full; everything else sees short excerpts.
        let budget = rewrite ? 8_000 : 24_000;
        const shown: string[] = [];
        const rank = (f: BuildFile) => (t.path.startsWith("test/") ? (f.path.endsWith(".js") && f.path.startsWith("public/") ? 0 : 1) : f.path.endsWith(".html") ? 0 : 1);
        for (const f of [...others].sort((a, c) => rank(a) - rank(c))) {
          const cut = t.path.startsWith("test/") && rank(f) === 0 ? (rewrite ? 4000 : 8000) : rewrite ? 1200 : 2500;
          const body = f.text.length > cut ? `${f.text.slice(0, cut)}\n...(cut)` : f.text;
          if (budget - body.length < 0) break;
          budget -= body.length;
          shown.push(`=== ${f.path} ===\n${body}`);
        }
        // A big file that only needs a change: ask for the edits, not the
        // whole file again. A few hundred tokens out instead of thousands.
        const size = current ? Buffer.byteLength(current.text, "utf8") : 0;
        if (current && context && size >= PATCH_MIN_BYTES && size <= PATCH_MAX_BYTES) {
          const edits = await ask(
            [
              {
                role: "system",
                content: `You are a senior web developer changing one file of a small app. ${STACK_RULES} Answer with edit blocks only, no explanation. Each block replaces lines of the current file:\n<<<<<<< SEARCH\n(lines copied exactly from the current file)\n=======\n(the lines that replace them)\n>>>>>>> REPLACE\nCopy only the few lines that change, with one more line of context when they would otherwise match in two places. To add code, SEARCH for the line it goes after and repeat that line first in the replacement. To delete lines, leave the replacement empty. Use as many blocks as the change needs.`,
              },
              { role: "user", content: `${brief()}\nFiles in the app:\n${planList()}\n\n${context}\n\nCurrent ${t.path} (${t.purpose}):\n\`\`\`\n${current.text}\`\`\`\n\nWrite the edit blocks that change ${t.path}.` },
            ],
            MAX_TOKENS.patch,
          );
          const done = edits.cut ? null : applyEdits(current.text, edits.text);
          if (done && Buffer.byteLength(done.text, "utf8") <= MAX_FILE_BYTES) {
            files[files.findIndex((f) => f.path === t.path)] = { path: t.path, text: done.text };
            await step("write", `edited ${t.path} in place (${done.edits} edit${done.edits === 1 ? "" : "s"}, ${Buffer.byteLength(done.text, "utf8")} bytes)`);
            continue;
          }
          await step("write", `${t.path}: the edits did not apply cleanly; rewriting the whole file`);
        }
        const system = `You are a senior web developer writing one file of a small app. ${STACK_RULES} Answer with only the complete content of the requested file in one fenced code block, no explanation. Reference only files in the plan, with relative paths.`;
        const first = await ask(
          [
            { role: "system", content: system },
            {
              role: "user",
              content: `${brief()}\nFiles in the app:\n${planList()}\n\n${shown.length ? `Already written:\n${shown.join("\n\n")}\n\n` : ""}${current && context ? `Current ${t.path}:\n${current.text.slice(0, 12_000)}\n\n` : ""}${context ? `${context}\n\n` : ""}Write the complete file ${t.path} (${t.purpose}).`,
            },
          ],
          MAX_TOKENS.file,
        );
        let code = extractCode(first.text);
        // The model ran out of output mid-file: a half-written script fails
        // its syntax check and a rewrite hits the same limit, so have it carry
        // on from the last whole line instead (2026-12-04: a 15 KB test file
        // was cut at the limit three times and the app never deployed).
        let cut = first.cut || isCutOff(first.text);
        for (let n = 0; cut && code.trim() && n < MAX_CONTINUES; n++) {
          const head = wholeLines(code);
          if (!head.trim() || Buffer.byteLength(head, "utf8") > MAX_FILE_BYTES) break;
          await step("write", `${t.path}: the answer was cut off at ${Buffer.byteLength(head, "utf8")} bytes; continuing it`);
          const more = await ask(
            [
              { role: "system", content: `You are a senior web developer finishing one file of a small app that was cut off part way. ${STACK_RULES} Answer with only the rest of the file in one fenced code block, starting with the line that comes right after the last line shown. Do not repeat what is already written and do not explain. Finish the file soon: close what is open and stop.` },
              { role: "user", content: `${brief()}\nFiles in the app:\n${planList()}\n\nThe file ${t.path} (${t.purpose}) so far, cut off after its last line:\n\`\`\`\n${head.length > 20_000 ? `...(start cut)\n${head.slice(-20_000)}` : head}\`\`\`\n\nWrite the rest of ${t.path}.` },
            ],
            MAX_TOKENS.file,
          );
          const rest = extractCode(more.text);
          if (!rest.trim()) break;
          code = joinContinuation(head, rest);
          cut = more.cut || isCutOff(more.text);
        }
        if (cut) await step("write", `${t.path}: still cut off after ${MAX_CONTINUES} continuations; kept as it is`);
        if (Buffer.byteLength(code, "utf8") > MAX_FILE_BYTES) code = code.slice(0, MAX_FILE_BYTES);
        if (!code.trim()) {
          await step("write", `${t.path}: the model wrote nothing; skipped`);
          continue;
        }
        const i = files.findIndex((f) => f.path === t.path);
        if (i >= 0) files[i] = { path: t.path, text: code };
        else files.push({ path: t.path, text: code });
        await step("write", `${current ? "rewrote" : "wrote"} ${t.path} (${Buffer.byteLength(code, "utf8")} bytes)`);
      }
      const total = files.reduce((n, f) => n + Buffer.byteLength(f.text, "utf8"), 0);
      if (total > MAX_TOTAL_BYTES) throw new Error(`the app grew past ${MAX_TOTAL_BYTES} bytes of source; ask for something smaller`);
    };

    /** The static check, then syntax + unit tests in a sandboxed container. */
    const check = async (): Promise<Tests> => {
      const problems = staticProblems(files);
      const stdin = JSON.stringify(files);
      if (Buffer.byteLength(stdin, "utf8") > 1_000_000) return { ran: false, passed: false, exit_code: null, output: "the source is over 1 MB, too big for one container check", problems };
      guard((TEST_TIMEOUT_SECS / 3600) * d.boxUsdPerHour);
      const r = await d.exec(b.user_id, `builder:${b.id}`, { cmd: CHECK_CMD, image: "node", stdin, env: { C0_WRITE: WRITER }, timeout_secs: TEST_TIMEOUT_SECS }).catch(
        (e): ExecOutcome => ({ started: false, exit_code: null, stdout: "", stderr: "", duration_ms: 0, timed_out: false, error: e instanceof Error ? e.message : String(e) }),
      );
      if (!r.started) {
        await step("test", `tests not run: ${r.error ?? "no container started"} (nothing charged for it)${problems.length ? `; static check: ${problems.length} problem(s)` : ""}`);
        return { ran: false, passed: false, exit_code: null, output: r.error ?? "", problems };
      }
      boxSeconds += Math.max(1, Math.ceil(r.duration_ms / 1000));
      const output = tail(`${r.stdout}${r.stderr ? `\n${r.stderr}` : ""}`.trim(), 6000);
      const passed = r.exit_code === 0 && !r.timed_out && !problems.length;
      await step("test", `${r.exit_code === 0 && !r.timed_out ? "syntax and unit tests pass" : r.timed_out ? `timed out after ${TEST_TIMEOUT_SECS}s` : `failed (exit ${r.exit_code})`} in ${Math.round(r.duration_ms / 1000)} s${problems.length ? `; static check: ${problems.join("; ")}` : ""}`);
      return { ran: true, passed, exit_code: r.exit_code, output, problems };
    };

    /**
     * Which files to change (and delete) for a request, from the model. An
     * answer we cannot read as the JSON asked for is read loosely (a JSON
     * answer cut off at the limit, or prose naming paths); if that names
     * nothing the model is asked once more with three times the room; and if
     * that names nothing either, the files `named()` finds in the request
     * itself are used. Only then does the caller stop.
     */
    const pick = async (task: string, max: number, named: () => string[] = () => []): Promise<{ change: { path: string; purpose: string }[]; remove: string[] }> => {
      const system = `You are a senior web developer maintaining a small app. ${STACK_RULES} Decide which files to write. Answer with JSON only: {"files": [{"path": "<path>", "purpose": "<what it must do>"}], "delete": ["<path>"]}. At most ${max} files. Paths are under public/ or test/ (test files end in .test.js), or README.md.`;
      const user = `${brief()}\nFiles in the app:\n${planList()}\n\n${task}`;
      const read = (text: string) => {
        const o = parseJsonObject(text) ?? {};
        const change: { path: string; purpose: string }[] = [];
        for (const x of Array.isArray(o.files) ? o.files : []) {
          const r = (x && typeof x === "object" ? x : { path: x }) as Record<string, unknown>;
          const p = cleanFilePath(r.path);
          if (p && !change.some((c) => c.path === p)) change.push({ path: p, purpose: typeof r.purpose === "string" ? r.purpose.slice(0, 300) : "" });
        }
        const remove = (Array.isArray(o.delete) ? o.delete : []).map(cleanFilePath).filter((p): p is string => !!p && p !== "public/index.html");
        return { change: change.length || remove.length ? change : loosePick(text, max), remove };
      };
      let got = read((await ask([{ role: "system", content: system }, { role: "user", content: user }], MAX_TOKENS.pick)).text);
      if (!got.change.length && !got.remove.length) {
        await step("plan", "the model named no file in a form that could be read; asking once more with more room");
        const again = await ask(
          [
            { role: "system", content: `${system} Start the answer with { and write nothing but the JSON: no reasoning, no explanation, short purposes.` },
            { role: "user", content: user },
          ],
          MAX_TOKENS.pickRetry,
        );
        got = read(again.text);
      }
      if (!got.change.length && !got.remove.length) {
        const paths = named().slice(0, max);
        if (paths.length) {
          await step("plan", `the model still named no file; going by the files the request itself names: ${paths.join(", ")}`);
          got = { change: paths.map((path) => ({ path, purpose: "" })), remove: [] };
        }
      }
      const purposes = new Map((plan?.files ?? []).map((f) => [f.path, f.purpose]));
      return { change: got.change.slice(0, max).map((c) => ({ path: c.path, purpose: c.purpose || purposes.get(c.path) || "do what was asked" })), remove: got.remove };
    };

    try {
      if (kind === "build") {
        // 1. Plan: what to build, as files.
        await step("plan", "planning the app");
        const answer = await ask(
          [
            {
              role: "system",
              content: `You are a senior web developer planning a small app that you will then write and ship. ${STACK_RULES} Answer with JSON only: {"title": "<short name>", "summary": "<two sentences>", "surfaces": ["web", "pwa", ...], "files": [{"path": "<path>", "purpose": "<what it does>"}]}. At most ${MAX_PLAN_FILES} files, always public/index.html, README.md and at least one test/*.test.js.`,
            },
            { role: "user", content: `${b.description}${b.stack ? `\n\nStack selection (profullstack.com/stack/build): ${JSON.stringify(b.stack)}` : ""}` },
          ],
          MAX_TOKENS.plan,
        );
        const o = parseJsonObject(answer.text);
        const listed: { path: string; purpose: string }[] = [];
        for (const x of Array.isArray(o?.files) ? o!.files : []) {
          const r = (x && typeof x === "object" ? x : {}) as Record<string, unknown>;
          const p = cleanFilePath(r.path);
          if (p && !listed.some((f) => f.path === p)) listed.push({ path: p, purpose: typeof r.purpose === "string" ? r.purpose.slice(0, 300) : "" });
        }
        if (!listed.some((f) => f.path === "public/index.html")) listed.unshift({ path: "public/index.html", purpose: "the home page" });
        if (!listed.some((f) => f.path === "README.md")) listed.push({ path: "README.md", purpose: "what the app is and how to run its tests" });
        // The prompt asks for a test file; a plan without one gets it here.
        const planned = ensureTestTarget(listed);
        plan = {
          title: typeof o?.title === "string" && o.title.trim() ? o.title.trim().slice(0, 80) : b.name,
          summary: typeof o?.summary === "string" ? o.summary.trim().slice(0, 600) : "",
          surfaces: Array.isArray(o?.surfaces) ? o!.surfaces.filter((s): s is string => typeof s === "string").map((s) => s.slice(0, 20)).slice(0, 8) : ["web"],
          files: planned.files,
          test: planned.files.some((f) => f.path.startsWith("test/")),
        };
        await step("plan", `${plan.title}: ${plan.files.length} files (${plan.files.map((f) => f.path).join(", ")})${planned.added.length ? `; the plan listed no test, so ${planned.added.join(" and ")} ${planned.added.length === 1 ? "was" : "were"} added` : ""}`);
        // 2. Write every file.
        files = files.filter((f) => f.path === "package.json");
        await writeFiles(plan.files, null);
      } else {
        // 1. Revise: pick what the request touches, then rewrite it.
        await step("plan", `revising: ${instruction}`);
        const { change, remove } = await pick(`The change the owner asked for:\n${instruction}`, MAX_REVISE_FILES, () =>
          namedFiles(instruction ?? "", files.map((f) => f.path), true),
        );
        if (!change.length && !remove.length) throw new Error("the model did not name any file to change; rephrase the request and run again");
        if (remove.length) {
          files = files.filter((f) => !remove.includes(f.path));
          plan = plan ? { ...plan, files: plan.files.filter((f) => !remove.includes(f.path)) } : plan;
          await step("write", `deleted ${remove.join(", ")}`);
        }
        if (plan) for (const c of change) if (!plan.files.some((f) => f.path === c.path)) plan.files.push(c);
        await writeFiles(change, `The change the owner asked for: ${instruction}`);
      }
      if (files.filter((f) => f.path !== "package.json").length > MAX_FILES) throw new Error(`more than ${MAX_FILES} files; ask for something smaller`);
      files = [packageJson(b.site), ...files.filter((f) => f.path !== "package.json")];

      // 3. Check, and fix what fails. Root references ("/js/app.js") are made
      // relative first: the site is served under a folder, not at a root.
      const relative = async () => {
        const r = relativeRoots(files);
        files = r.files;
        if (r.changed) await step("write", `made ${r.changed} root reference${r.changed === 1 ? "" : "s"} relative (the site is served under a folder)`);
      };
      await relative();
      tests = await check();
      const dropTests = async (paths: string[], why: string) => {
        files = files.filter((f) => !paths.includes(f.path));
        plan = plan ? { ...plan, files: plan.files.filter((f) => !paths.includes(f.path)), test: files.some((f) => f.path.startsWith("test/")) } : plan;
        await step("fix", `deleted ${paths.join(", ")}: ${why}`);
      };
      for (let round = 0; round < FIX_ROUNDS && !tests.passed && (tests.ran || tests.problems.length); round++) {
        const failure = `These checks failed:\n${tests.problems.map((p) => `- ${p}`).join("\n")}${tests.ran ? `\nContainer output (node --check, then node --test):\n${tail(tests.output, 4000)}` : ""}`;
        const { change, remove } = await pick(
          `${failure}\n\nName the files to rewrite so every check passes. A test that fails for a reason inside the test itself (a mock that is wrong, a browser-only API that node does not have such as caches, navigator, document or a service worker, a wrong import path) is the file to fix, not the app: rewrite that test smaller so it only tests pure functions, or list it under "delete" when nothing in it can run in node. Only test files may be deleted.`,
          MAX_FIX_FILES,
          () => namedFiles(failure, files.map((f) => f.path)),
        );
        // A fix round may delete a test, never a file of the site.
        const gone = remove.filter((p) => p.startsWith("test/") && files.some((f) => f.path === p));
        const todo = change.filter((c) => !gone.includes(c.path));
        if (!todo.length && !gone.length) break;
        if (gone.length) await dropTests(gone, "the model judged the failure to be in the test itself");
        if (todo.length) {
          await step("fix", `round ${round + 1}: rewriting ${todo.map((c) => c.path).join(", ")}`);
          await writeFiles(todo, failure);
        }
        files = [packageJson(b.site), ...files.filter((f) => f.path !== "package.json")];
        await relative();
        tests = await check();
      }
      // Still failing, and some tests exercise browser-only APIs that node
      // does not have: those fail on their own mocks whatever the app does
      // (a working app was not deployed over "cache.put is not a function",
      // issue #719). Drop them and check once more; anything else that fails
      // still blocks the deploy.
      if (!tests.passed && tests.ran) {
        const bound = browserBoundTests(files, tests.output);
        if (bound.length) {
          await dropTests(bound, `${bound.length === 1 ? "it tests" : "they test"} browser-only APIs (service worker, Cache API, storage or the DOM) that the node test runner does not have, so the failure is in the test, not the app`);
          await relative();
          tests = await check();
        }
      }

      // 4. Deploy the site when its checks pass (or could not run, with no static problem).
      const deployable = tests.passed || (!tests.ran && !tests.problems.length);
      if (deployable) {
        const site = siteFiles(files);
        deploy = await d.deploy(b.user_id, b.site, site).catch((e): Deploy => ({ site: b.site, push_id: null, status: "failed", url: null, error: e instanceof Error ? e.message : String(e) }));
        await step("deploy", deploy.error ? `deploy failed: ${deploy.error}` : `queued ${site.length} files for c0mpute hosting as ${b.site} (${deploy.status})`);
      } else {
        await step("deploy", "not deployed: the checks still fail; the source is kept, run again with what to fix");
      }
    } catch (e) {
      if (e instanceof OutOfBalance) pause = `paused: ${e.message}`;
      if (e instanceof CapReached) capped = e.message;
      error = e instanceof Error ? e.message.slice(0, 500) : String(e);
      await step("stop", error);
    }

    // 5. Money: nothing when nothing billable ran.
    const t1 = now();
    const seconds = (t1.getTime() - t0.getTime()) / 1000;
    const ran = prompt + completion > 0 || boxSeconds > 0 || fallbackLines.length > 0;
    const fallbackUsd = round6(fallback);
    const money = runMoney({ prompt_tokens: prompt, completion_tokens: completion, price: priceOf, model, seconds: ran ? seconds : 0, hostUsdPerHour: d.hostUsdPerHour, boxSeconds, boxUsdPerHour: d.boxUsdPerHour, deployUsd: 0, fallbackUsd });
    // Tokens with no posted price are billed by the network but cannot be marked up.
    const inferenceUsd = round6(inference);
    const costUsd = round6(inferenceUsd + fallbackUsd + money.host_usd + money.box_usd + money.deploy_usd);
    const feeUsd = ran ? round6(MARKUP * costUsd - inferenceUsd) : 0;
    let charged = false;
    let chargeError: string | null = null;
    if (ran && feeUsd >= 0.000001) {
      if (await admin(b.coinpay_sub)) {
        chargeError = "house account: fee not charged";
      } else {
        const c = await d.charge(b.coinpay_sub, { idem_key: `bld:${b.id}:run:${run.id}`, kind: KIND, cost_usd: feeUsd, meta: { builder: b.id, run: run.id, c0mpute_user: b.user_id, cost_usd: costUsd, fallback_usd: fallbackUsd, model } });
        if ("error" in c) chargeError = c.error;
        else if (!c.charged) chargeError = c.reason;
        else charged = true;
        if (!charged) pause = `paused: the fee could not be charged (${chargeError}); top up and resume`;
      }
    }
    const paid = round6(inferenceUsd + (charged ? feeUsd : 0));

    // 6. The report.
    const lines = [
      `${b.name}, ${kind === "build" ? "build" : `change: ${instruction}`} at ${iso(t0).slice(0, 16).replace("T", " ")} UTC`,
      plan ? `Plan: ${plan.title}. ${plan.summary}` : "",
      `Files: ${files.length} (${files.map((f) => f.path).join(", ")}).`,
      tests ? (tests.ran ? `Checks: ${tests.passed ? "pass" : "fail"} (syntax, unit tests${tests.problems.length ? `, ${tests.problems.length} static problem(s)` : ", static links"}).` : `Checks: not run in a container (${tests.output || "no exec host"}).`) : "",
      deploy ? (deploy.error ? `Deploy: failed (${deploy.error}).` : `Deploy: ${deploy.status} as ${b.site}${deploy.url ? ` at ${deploy.url}` : "; the live URL shows here once the network has copies"}.`) : "",
      error ? `Stopped: ${error}` : "",
      `Source: c0mpute rent builder pull ${b.id} ./${b.site} --push (your own c0mpute git repo, signed by your key).`,
      ran
        ? `Cost: inference ${usd(inferenceUsd)} (${prompt + completion} tokens on the c0mpute network), ${fallbackLines.length ? `${fallbackLines.join("; ")}, ` : ""}workspace ${usd(money.host_usd)} (${Math.round(seconds)} s), containers ${usd(money.box_usd)} (${boxSeconds} s), deploy ${usd(0)}. Total cost ${usd(costUsd)}; you paid ${usd(paid)} (2x cost${charged ? "" : chargeError ? `; fee not charged: ${chargeError}` : ""}).`
        : "Nothing ran, nothing charged.",
      `Total so far: ${usd(b.spent_usd + paid)} of your ${usd(b.cap_usd)} cap.`,
    ].filter(Boolean);

    const done = await d.store.updateRun(run.id, {
      status: error ? (ran ? "failed" : "skipped") : "done",
      ended_at: iso(t1),
      model,
      prompt_tokens: prompt,
      completion_tokens: completion,
      inference_usd: inferenceUsd,
      fallback_usd: fallbackUsd,
      fallback: fallbackLines.length ? fallbackLines.join("\n") : null,
      host_seconds: ran ? Math.round(seconds) : 0,
      host_usd: money.host_usd,
      box_seconds: boxSeconds,
      box_usd: money.box_usd,
      deploy_usd: 0,
      cost_usd: costUsd,
      fee_usd: feeUsd,
      charged,
      charge_error: chargeError,
      steps,
      tests,
      deploy,
      report: lines.join("\n"),
      error,
    });

    // 7. The builder's totals and state.
    const fresh = (await d.store.get(b.id))!;
    const spent = round6(fresh.spent_usd + paid);
    let status: BuilderStatus = fresh.status;
    let note: string | null = error && !pause && !capped ? `last run: ${error}` : null;
    if (pause && status === "active") {
      status = "paused";
      note = pause;
    } else if (capped && status === "active") {
      status = "capped";
      note = capped;
    }
    await d.store.update(b.id, {
      spent_usd: spent,
      cost_usd: round6(fresh.cost_usd + costUsd),
      plan,
      files,
      // A failed change stays queued for a retry by hand; a done one is cleared.
      request: error ? fresh.request : null,
      running_at: null,
      status,
      error: note,
      name: kind === "build" && plan?.title && fresh.name === fresh.site ? plan.title : fresh.name,
    });
    return done!;
  }

  /** Mark runs a restart cut off as failed, so the builder can run again. */
  async function unstick() {
    const cut = iso(now().getTime() - MAX_RUN_MS - 5 * 60_000);
    for (const b of await d.store.stuck(cut)) {
      if (active.has(b.id)) continue;
      const r = (await d.store.runs(b.id, 1))[0];
      if (r?.status === "running") await d.store.updateRun(r.id, { status: "failed", ended_at: iso(now()), error: "interrupted (the server restarted); nothing more was charged" });
      await d.store.update(b.id, { running_at: null, error: "the last run was interrupted; run it again" }, { running_at: b.running_at });
    }
  }

  return {
    runOnce,

    async create(user: Buyer, body: unknown): Promise<BuilderView> {
      const o = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
      if (!user.coinpay_sub) throw new BuilderError(402, "no_account", "a builder is paid from your c0mpute balance: sign in with CoinPay first", { top_up_url: d.topUpUrl });
      const description = typeof o.description === "string" ? o.description.trim() : "";
      if (description.length < MIN_DESCRIPTION || description.length > MAX_DESCRIPTION) throw new BuilderError(400, "bad_request", `description: what to build, ${MIN_DESCRIPTION} to ${MAX_DESCRIPTION} characters`);
      const cap = o.cap_usd === undefined ? DEFAULT_CAP_USD : Number(o.cap_usd);
      if (!Number.isFinite(cap) || cap < MIN_CAP_USD || cap > MAX_CAP_USD) throw new BuilderError(400, "bad_request", `cap_usd: your total spend cap, ${MIN_CAP_USD} to ${MAX_CAP_USD}`);
      let stack: Builder["stack"] = null;
      if (o.stack && typeof o.stack === "object" && !Array.isArray(o.stack)) {
        const s = o.stack as Record<string, unknown>;
        const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").map((x) => x.slice(0, 60)).slice(0, 40) : undefined);
        stack = { name: typeof s.name === "string" ? s.name.slice(0, 80) : undefined, surfaces: list(s.surfaces), modules: list(s.modules) };
      }
      const name = (typeof o.name === "string" && o.name.trim() ? o.name.trim() : (stack?.name ?? "")).slice(0, 80);

      const mine = await d.store.forUser(user.id, 100);
      const isAdmin = await admin(user.coinpay_sub);
      if (!isAdmin && mine.filter((b) => b.status !== "stopped").length >= MAX_ACTIVE_PER_USER) throw new BuilderError(429, "too_many", `at most ${MAX_ACTIVE_PER_USER} builders at once; stop one first`);
      const bal = isAdmin ? null : await d.balance(user.coinpay_sub);
      if (bal !== null && bal < MIN_BALANCE_USD) {
        throw new BuilderError(402, "insufficient_balance", `a builder needs at least ${usd(MIN_BALANCE_USD)} on your balance (you have ${usd(bal)})`, { balance_usd: bal, top_up_url: d.topUpUrl });
      }
      if (startUsd(await firstPrice(), d.hostUsdPerHour, d.fallbackPrice ?? null) > cap) throw new BuilderError(400, "bad_request", `cap_usd: ${usd(cap)} cannot cover the first step; raise it`);

      const hex = randomBytes(12).toString("hex");
      const id = `bld_${hex}`;
      const site = `${slug(name || description.split(/[.\n]/)[0]!) || "app"}-${hex.slice(0, 6)}`.replace(/^-+/, "");
      const t = iso(now());
      const b = await d.store.insert({
        id,
        user_id: user.id,
        coinpay_sub: user.coinpay_sub,
        status: "active",
        name: name || site,
        site,
        description,
        stack,
        plan: null,
        files: [],
        request: null,
        cap_usd: cap,
        spent_usd: 0,
        cost_usd: 0,
        // The first run starts within a minute.
        next_run_at: t,
        running_at: null,
        error: null,
        created_at: t,
        updated_at: t,
      });
      return full(b);
    },

    async list(user: Buyer): Promise<BuilderView[]> {
      const out: BuilderView[] = [];
      for (const b of await d.store.forUser(user.id)) out.push(view(b, await d.store.runs(b.id, 1)));
      return out;
    },

    async get(user: Buyer, id: string): Promise<BuilderView> {
      return full(await owned(user, id));
    },

    /** The app's source (for `c0mpute rent builder pull` and the download button). */
    async files(user: Buyer, id: string): Promise<{ id: string; site: string; files: BuildFile[] }> {
      const b = await owned(user, id);
      return { id: b.id, site: b.site, files: b.files };
    },

    /** pause | resume | stop | run {instruction?} | cap {cap_usd} */
    async control(user: Buyer, id: string, body: unknown): Promise<BuilderView> {
      const b = await owned(user, id);
      const o = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
      const t = now();
      switch (o.action) {
        case "pause":
          if (b.status !== "active") throw new BuilderError(409, "not_active", `builder is ${b.status}`);
          // A run in progress finishes; nothing new starts.
          return full((await d.store.update(b.id, { status: "paused", error: null }))!);
        case "resume": {
          if (b.status !== "paused" && b.status !== "capped") throw new BuilderError(409, "not_paused", `builder is ${b.status}`);
          if (b.spent_usd + (await startBar()) > b.cap_usd) throw new BuilderError(409, "at_cap", `the next step could pass your ${usd(b.cap_usd)} cap (spent ${usd(b.spent_usd)}); raise the cap first`);
          // A first build that never finished, or a queued change, goes again.
          const pending = !b.files.length || !!b.request;
          return full((await d.store.update(b.id, { status: "active", error: null, next_run_at: pending ? iso(t) : null }))!);
        }
        case "stop":
          // Over for good: the source stays downloadable and the site stays up.
          return full((await d.store.update(b.id, { status: "stopped", next_run_at: null, error: null }))!);
        case "run": {
          if (b.status !== "active") throw new BuilderError(409, "not_active", `builder is ${b.status}; resume it first`);
          if (b.running_at) throw new BuilderError(409, "running", "a run is in progress; wait for its report");
          const last = (await d.store.runs(b.id, 1))[0];
          if (last && t.getTime() - Date.parse(last.started_at) < MANUAL_GAP_MS) throw new BuilderError(429, "slow_down", "one run a minute at most");
          const instruction = typeof o.instruction === "string" ? o.instruction.trim() : "";
          if (instruction.length > MAX_INSTRUCTION) throw new BuilderError(400, "bad_request", `instruction: at most ${MAX_INSTRUCTION} characters`);
          if (b.files.length && !instruction && !b.request) throw new BuilderError(400, "bad_request", "instruction: what to change (the app is already built)");
          if (b.spent_usd + (await startBar()) > b.cap_usd) throw new BuilderError(409, "at_cap", `the next step could pass your ${usd(b.cap_usd)} cap (spent ${usd(b.spent_usd)}); raise the cap first`);
          return full((await d.store.update(b.id, { next_run_at: iso(t), request: instruction || b.request, error: null }))!);
        }
        case "cap": {
          const cap = Number(o.cap_usd);
          if (!Number.isFinite(cap) || cap < MIN_CAP_USD || cap > MAX_CAP_USD) throw new BuilderError(400, "bad_request", `cap_usd: ${MIN_CAP_USD} to ${MAX_CAP_USD}`);
          return full((await d.store.update(b.id, { cap_usd: cap }))!);
        }
      }
      throw new BuilderError(400, "bad_request", "action: pause, resume, stop, run or cap");
    },

    /**
     * Claim and start the builders that are due (at most MAX_CONCURRENT runs
     * at once on this server). With `wait`, resolves when those runs end.
     */
    async tick(o: { limit?: number; wait?: boolean } = {}): Promise<number> {
      await unstick().catch(() => {});
      const t = now();
      let n = 0;
      const started: Promise<Run>[] = [];
      for (const b of await d.store.due(iso(t), o.limit ?? 10)) {
        if (active.size >= MAX_CONCURRENT) break;
        const mine = iso(t);
        // Claim: only if no other server did.
        const got = await d.store.update(b.id, { next_run_at: null, running_at: mine }, { status: ["active"], running_at: null, next_run_at: b.next_run_at });
        if (!got || got.running_at !== mine || got.next_run_at !== null) continue;
        if (got.spent_usd + (await startBar()) > got.cap_usd) {
          await d.store.update(b.id, { status: "capped", running_at: null, error: `stopped at the spend cap (${usd(got.spent_usd)} of ${usd(got.cap_usd)}); raise the cap to continue` });
          continue;
        }
        if (!(await admin(got.coinpay_sub))) {
          const bal = await d.balance(got.coinpay_sub);
          if (bal !== null && bal < MIN_BALANCE_USD) {
            await d.store.update(b.id, { status: "paused", running_at: null, error: `paused: your balance is ${usd(bal)}; top up and resume` });
            continue;
          }
        }
        const p = runOnce(got).finally(() => active.delete(b.id));
        active.set(b.id, p);
        started.push(p);
        n++;
      }
      if (o.wait) await Promise.all(started);
      return n;
    },
  };
}

export type BuilderService = ReturnType<typeof createBuilderService>;
