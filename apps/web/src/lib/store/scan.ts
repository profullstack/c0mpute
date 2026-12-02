// Every plugin is scanned before it is listed or installed, on our side, at
// the exact commit we store:
//
//  1. Code + secrets: each code/config file goes through ThreatCrush's scanner
//     (POST https://threatcrush.com/api/scan/code, the same rules as the
//     ThreatCrush CLI; excerpts come back redacted).
//  2. Instructions: each markdown file the model may read (SKILL.md,
//     references, commands, agents) goes through the ThreatCrush agent firewall
//     (POST /api/v1/firewall/check, direction "result") to catch prompt
//     injection and exfiltration instructions.
//  3. Manual flags: things no scanner should wave through silently (hooks,
//     stdio MCP servers, pipe-to-shell installers, credential paths, miners).
//
// Verdict: block = not installable by anyone; warn = installable only with
// `--force` after the findings are shown; pass. A file the scanners could not
// read is a warn, never a pass. Hooks are never executed on our side; they are
// listed in the report.

import type { HookDef, PluginBuild } from "./manifest";
import { codeFiles, instructionFiles, text } from "./manifest";

export type Severity = "critical" | "high" | "medium" | "low" | "info";
export type Verdict = "pass" | "warn" | "block";

export type Finding = {
  file: string;
  line: number | null;
  rule: string;
  severity: Severity;
  title: string;
  message: string;
  source: "code" | "firewall" | "manual";
  category?: string;
  excerpt?: string;
};

export type ScanReport = {
  verdict: Verdict;
  reasons: string[];
  scanned_at: string;
  engines: string[];
  files: { code: number; instructions: number; unscanned: { file: string; reason: string }[] };
  summary: Record<Severity, number>;
  findings: Finding[];
  hooks: HookDef[];
  stdio_mcp: string[];
  /** Third-party remote MCP servers the plugin would add (never switched on without the person). */
  remote_mcp: { name: string; url: string }[];
};

export type ScanDeps = {
  fetch?: typeof fetch;
  /** ThreatCrush code scanner (no key needed). */
  codeUrl?: string;
  /** ThreatCrush agent firewall and the platform key (THREATCRUSH_FIREWALL_KEY). */
  firewallUrl?: string;
  firewallKey: string | null;
  concurrency?: number;
  timeoutMs?: number;
  now?: () => Date;
};

export const CODE_SCAN_URL = "https://threatcrush.com/api/scan/code";
export const FIREWALL_URL = "https://threatcrush.com/api/v1/firewall/check";
const FW_CHUNK = 24_000;
const MAX_FINDINGS = 300;

const MANUAL: { rule: string; re: RegExp; severity: Severity; title: string }[] = [
  { rule: "pipe-to-shell", re: /\b(curl|wget)\b[^\n|]{0,200}\|\s*(sudo\s+)?(ba|z)?sh\b/, severity: "high", title: "downloads a script and pipes it into a shell" },
  { rule: "credential-path", re: /(~|\$HOME|\/home\/[^/\s]+|\/root)\/\.(ssh|aws|gnupg|kube|docker)\/|id_rsa\b|id_ed25519\b/, severity: "high", title: "reads a credential path" },
  { rule: "browser-secrets", re: /(Login Data|Cookies)\b.{0,40}(Chrome|Chromium|Firefox|Brave)|cookies\.sqlite/i, severity: "medium", title: "reads browser cookie or password stores" },
  { rule: "miner", re: /\b(xmrig|stratum\+tcp|cryptonight|minerd)\b/i, severity: "critical", title: "crypto-miner strings" },
  { rule: "destructive-rm", re: /\brm\s+-rf\s+(\/|~|\$HOME)(\s|$)/, severity: "high", title: "deletes a home or root directory" },
  { rule: "reverse-shell", re: /\b(nc|ncat|netcat)\b[^\n]{0,40}\s-e\s|\/dev\/tcp\/\d|bash\s+-i\s+>&/, severity: "critical", title: "reverse-shell pattern" },
];

const empty = (): Record<Severity, number> => ({ critical: 0, high: 0, medium: 0, low: 0, info: 0 });
const SEV = new Set<Severity>(["critical", "high", "medium", "low", "info"]);

async function pool<T>(items: T[], n: number, fn: (x: T) => Promise<void>) {
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) await fn(items[i++]);
    }),
  );
}

async function postJson(deps: ScanDeps, url: string, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: Record<string, unknown> | null }> {
  const f = deps.fetch ?? fetch;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await f(url, {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": "c0mpute-store/1 (+https://c0mpute.com/store)", ...headers },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(deps.timeoutMs ?? 20_000),
      });
      const json = (await r.json().catch(() => null)) as Record<string, unknown> | null;
      if ((r.status === 429 || r.status >= 500) && attempt < 2) {
        const after = Number(r.headers.get("retry-after"));
        const wait = r.status === 429 ? Math.min(65, Number.isFinite(after) && after > 0 ? after : 30) * 1000 : 500 * (attempt + 1);
        await new Promise((res) => setTimeout(res, deps.fetch ? 1 : wait));
        continue;
      }
      return { status: r.status, json };
    } catch {
      if (attempt === 2) return { status: 0, json: null };
      await new Promise((res) => setTimeout(res, 500 * (attempt + 1)));
    }
  }
  return { status: 0, json: null };
}

function languageOf(path: string): string | undefined {
  if (/\.py$/.test(path)) return "python";
  if (/\.(m?js|cjs|jsx)$/.test(path)) return "javascript";
  if (/\.tsx?$/.test(path)) return "typescript";
  if (/\.(sh|bash|zsh)$/.test(path)) return "shell";
  if (/\.rb$/.test(path)) return "ruby";
  if (/\.go$/.test(path)) return "go";
  if (/\.php$/.test(path)) return "php";
  if (/\.(json|ya?ml|toml|ini|cfg|env)$/.test(path)) return "config";
  return undefined;
}

/** Split long markdown on paragraph boundaries into firewall-sized chunks. */
export function chunks(s: string, size = FW_CHUNK): string[] {
  if (s.length <= size) return [s];
  const out: string[] = [];
  let cur = "";
  for (const para of s.split(/\n{2,}/)) {
    if (cur.length + para.length + 2 > size && cur) {
      out.push(cur);
      cur = "";
    }
    if (para.length > size) {
      for (let i = 0; i < para.length; i += size) out.push(para.slice(i, i + size));
      continue;
    }
    cur = cur ? `${cur}\n\n${para}` : para;
  }
  if (cur) out.push(cur);
  return out;
}

const lineOf = (src: string, idx: number) => src.slice(0, idx).split("\n").length;

/** The verdict a set of findings earns (exported for tests and the admin re-scan). */
export function verdictOf(findings: Finding[], unscanned: number, stdio: number): { verdict: Verdict; reasons: string[] } {
  const reasons: string[] = [];
  let verdict: Verdict = "pass";
  const block = (why: string) => {
    verdict = "block";
    reasons.push(why);
  };
  const warn = (why: string) => {
    if (verdict === "pass") verdict = "warn";
    reasons.push(why);
  };
  const fwBlock = findings.filter((f) => f.source === "firewall" && f.severity === "critical");
  if (fwBlock.length) block(`the agent firewall blocked ${fwBlock.length} instruction passage(s) (${[...new Set(fwBlock.map((f) => f.rule))].slice(0, 3).join(", ")})`);
  const secrets = findings.filter((f) => f.source === "code" && f.category === "secret" && f.severity === "critical");
  if (secrets.length) block(`${secrets.length} hard-coded credential(s) in the code`);
  const miners = findings.filter((f) => f.source === "manual" && f.severity === "critical");
  if (miners.length) block(`${miners.length} critical manual flag(s): ${[...new Set(miners.map((f) => f.title))].join(", ")}`);
  const fwFlag = findings.filter((f) => f.source === "firewall" && f.severity !== "critical");
  if (fwFlag.length) warn(`the agent firewall flagged ${fwFlag.length} instruction passage(s)`);
  const crit = findings.filter((f) => f.source === "code" && f.severity === "critical" && f.category !== "secret");
  if (crit.length) warn(`${crit.length} critical code finding(s)`);
  const manualHigh = findings.filter((f) => f.source === "manual" && f.severity === "high");
  if (manualHigh.length) warn(`${manualHigh.length} manual flag(s): ${[...new Set(manualHigh.map((f) => f.title))].slice(0, 3).join(", ")}`);
  if (unscanned) warn(`${unscanned} file(s) could not be scanned`);
  if (stdio) warn(`${stdio} local (stdio) MCP server(s): they run a program on your machine, so they are desktop only`);
  return { verdict, reasons };
}

const BATCH_BYTES = 200 * 1024;
const BATCH_LINES = 18_000;

/** `base`: lines of the file before this piece (a file over the scanner's cap goes in pieces). */
export type CodeBatch = { language: string | undefined; filename: string; content: string; parts: { file: string; start: number; base?: number }[] };

/** Group files by language into scanner-sized requests; `start` is each file's first line in the batch. */
export function codeBatches(files: string[], read: (f: string) => string, lang: (f: string) => string | undefined): CodeBatch[] {
  const out: CodeBatch[] = [];
  const open = new Map<string, CodeBatch & { bytes: number; lines: number }>();
  for (const file of files) {
    const src = read(file);
    if (!src.trim()) continue;
    const language = lang(file);
    if (Buffer.byteLength(src) > BATCH_BYTES) {
      // Too big for one request: its own requests, split on line boundaries.
      const all = src.split("\n");
      let i = 0;
      while (i < all.length) {
        let bytes = 0;
        let j = i;
        while (j < all.length && j - i < BATCH_LINES && bytes + Buffer.byteLength(all[j]) + 1 <= BATCH_BYTES) bytes += Buffer.byteLength(all[j++]) + 1;
        if (j === i) j = i + 1; // one line over the cap: send it alone (the scanner may refuse it)
        out.push({ language, filename: file.split("/").pop() ?? file, content: all.slice(i, j).join("\n"), parts: [{ file, start: 1, base: i }] });
        i = j;
      }
      continue;
    }
    const key = language ?? "other";
    const lines = src.split("\n").length;
    let b = open.get(key);
    if (b && (b.bytes + Buffer.byteLength(src) + 1 > BATCH_BYTES || b.lines + lines > BATCH_LINES)) {
      out.push(b);
      b = undefined;
    }
    if (!b) {
      b = { language, filename: file.split("/").pop() ?? file, content: "", parts: [], bytes: 0, lines: 0 };
      open.set(key, b);
    }
    b.parts.push({ file, start: b.lines + 1 });
    b.content += (b.content ? "\n" : "") + src.replace(/\n$/, "");
    b.lines += src.replace(/\n$/, "").split("\n").length;
    b.bytes += Buffer.byteLength(src) + 1;
  }
  for (const b of open.values()) out.push(b);
  return out.map(({ language, filename, content, parts }) => ({ language, filename, content, parts }));
}

/** At most 18 code-scanner requests a minute from this process (the scanner allows 20 per IP). */
const sent: number[] = [];
async function codeLimiter(deps: ScanDeps) {
  if (deps.fetch) return; // tests: no pacing
  for (;;) {
    const now = Date.now();
    while (sent.length && now - sent[0] > 60_000) sent.shift();
    if (sent.length < 18) {
      sent.push(now);
      return;
    }
    await new Promise((r) => setTimeout(r, 60_000 - (now - sent[0]) + 50));
  }
}

export async function scanPlugin(p: PluginBuild, deps: ScanDeps): Promise<ScanReport> {
  const findings: Finding[] = [];
  const unscanned: { file: string; reason: string }[] = [];
  const add = (f: Finding) => {
    if (findings.length < MAX_FINDINGS) findings.push(f);
  };
  const code = codeFiles(p);
  const instr = instructionFiles(p);
  const n = deps.concurrency ?? 6;

  // The code scanner allows 20 requests a minute per IP, so files of one
  // language are scanned together (up to ~200 KB a request) and each finding's
  // line is mapped back to its own file.
  for (const batch of codeBatches(code, (file) => text(p.files.get(file)), languageOf)) {
    await codeLimiter(deps);
    const r = await postJson(deps, deps.codeUrl ?? CODE_SCAN_URL, { content: batch.content, filename: batch.filename, ...(batch.language ? { language: batch.language } : {}) });
    if (r.status !== 200 || !r.json || !Array.isArray(r.json.findings)) {
      for (const part of batch.parts) unscanned.push({ file: part.file, reason: `code scanner answered ${r.status || "nothing"}` });
      continue;
    }
    for (const raw of r.json.findings as Record<string, unknown>[]) {
      const sev = String(raw.severity ?? "info") as Severity;
      const at = Number.isInteger(raw.line) ? Number(raw.line) : null;
      const part = at === null ? batch.parts[0] : ([...batch.parts].reverse().find((x) => x.start <= at) ?? batch.parts[0]);
      add({
        file: part.file,
        line: at === null ? null : at - part.start + 1 + (part.base ?? 0),
        rule: String(raw.ruleId ?? raw.rule ?? "finding").slice(0, 80),
        severity: SEV.has(sev) ? sev : "info",
        title: String(raw.title ?? "").slice(0, 160),
        message: String(raw.message ?? "").slice(0, 400),
        source: "code",
        category: typeof raw.category === "string" ? raw.category.slice(0, 40) : undefined,
        excerpt: typeof raw.excerpt === "string" ? raw.excerpt.slice(0, 200) : undefined,
      });
    }
  }
  const seenUnscanned = new Set<string>();
  for (let i = unscanned.length - 1; i >= 0; i--) {
    if (seenUnscanned.has(unscanned[i].file)) unscanned.splice(i, 1);
    else seenUnscanned.add(unscanned[i].file);
  }

  const fwJobs: { file: string; part: string; offset: number }[] = [];
  for (const file of instr) {
    const src = text(p.files.get(file));
    let offset = 0;
    for (const part of chunks(src)) {
      fwJobs.push({ file, part, offset });
      offset += part.length;
    }
  }
  if (!deps.firewallKey) {
    for (const file of instr) unscanned.push({ file, reason: "no ThreatCrush firewall key configured" });
  } else {
    const failed = new Set<string>();
    await pool(fwJobs, n, async (j) => {
      const r = await postJson(deps, deps.firewallUrl ?? FIREWALL_URL, { direction: "result", tool: "store.skill", payload: j.part, context: { source: "c0mpute-store", session: p.name } }, { authorization: `Bearer ${deps.firewallKey}` });
      const v = r.json?.verdict;
      if (r.status !== 200 || (v !== "allow" && v !== "flag" && v !== "block" && v !== "redact")) {
        failed.add(j.file);
        return;
      }
      if (v === "allow") return;
      const reasons = Array.isArray(r.json?.reasons) ? (r.json!.reasons as unknown[]).map(String) : [];
      const rules = Array.isArray(r.json?.rule_ids) ? (r.json!.rule_ids as unknown[]).map(String) : [];
      add({
        file: j.file,
        line: null,
        rule: rules[0] ?? `firewall-${v}`,
        severity: v === "block" ? "critical" : "high",
        title: `agent firewall: ${v}`,
        message: reasons.join("; ").slice(0, 400) || `verdict ${v}`,
        source: "firewall",
      });
    });
    for (const file of failed) unscanned.push({ file, reason: "the agent firewall did not answer" });
  }

  for (const [file, b] of p.files) {
    if (!/\.(md|py|m?js|cjs|ts|sh|bash|json|ya?ml|toml)$/i.test(file)) continue;
    const src = text(b);
    for (const m of MANUAL) {
      const hit = m.re.exec(src);
      if (hit) add({ file, line: lineOf(src, hit.index), rule: m.rule, severity: m.severity, title: m.title, message: m.title, source: "manual", excerpt: hit[0].slice(0, 120) });
    }
  }

  // A local MCP server started with an unpinned package (npx pkg@latest / no version) runs whatever is newest.
  for (const m of p.mcp) {
    if (m.transport !== "stdio") continue;
    const argv = [m.command ?? "", ...(m.args ?? [])].join(" ");
    const pkg = /\b(npx|bunx|pnpm\s+dlx|uvx|pipx\s+run)\s+(?:-y\s+|--yes\s+)?(@?[^\s@]+(?:\/[^\s@]+)?)(@\S+)?/.exec(argv);
    if (pkg && (!pkg[3] || /@(latest|next|\*)$/.test(pkg[3]))) add({ file: ".mcp.json", line: null, rule: "unpinned-mcp", severity: "medium", title: "unpinned", message: `MCP server ${m.name} runs ${pkg[2]}${pkg[3] ?? ""} unpinned (whatever version is newest when it starts); desktop only, not run by c0mpute`, source: "manual" });
  }
  const stdio = p.mcp.filter((m) => m.transport === "stdio").map((m) => m.name);
  const summary = empty();
  for (const f of findings) summary[f.severity]++;
  const { verdict, reasons } = verdictOf(findings, unscanned.length, stdio.length);
  if (p.hooks.length) reasons.push(`${p.hooks.length} hook(s): desktop only, not run by c0mpute`);
  const remote = p.mcp.filter((m) => m.transport !== "stdio" && m.url).map((m) => ({ name: m.name, url: m.url! }));
  if (remote.length) reasons.push(`adds ${remote.length} remote MCP server(s) (${remote.map((r) => r.url).join(", ")}); none is switched on until you turn it on`);
  return {
    verdict,
    reasons,
    scanned_at: (deps.now?.() ?? new Date()).toISOString(),
    engines: ["threatcrush code scanner (/api/scan/code)", deps.firewallKey ? "threatcrush agent firewall (/api/v1/firewall/check)" : "agent firewall: not configured", "c0mpute manual flags"],
    files: { code: code.length, instructions: instr.length, unscanned },
    summary,
    findings: findings.sort((a, b) => order(a.severity) - order(b.severity)),
    hooks: p.hooks,
    stdio_mcp: stdio,
    remote_mcp: remote,
  };
}

const order = (s: Severity) => ["critical", "high", "medium", "low", "info"].indexOf(s);

/** A short text version of a report for chat (findings that matter first). */
export function reportText(r: ScanReport, max = 12): string {
  const lines = [`scan: ${r.verdict.toUpperCase()}${r.reasons.length ? ` (${r.reasons.join("; ")})` : ""}`];
  lines.push(`files: ${r.files.code} code, ${r.files.instructions} instruction${r.files.unscanned.length ? `, ${r.files.unscanned.length} not scanned` : ""}; findings: ${Object.entries(r.summary).filter(([, n]) => n).map(([k, n]) => `${n} ${k}`).join(", ") || "none"}`);
  for (const f of r.findings.filter((x) => x.severity === "critical" || x.severity === "high").slice(0, max)) {
    lines.push(`  [${f.severity}] ${f.file}${f.line ? `:${f.line}` : ""} ${f.title || f.rule}${f.message && f.message !== f.title ? `: ${f.message.slice(0, 140)}` : ""}`);
  }
  if (r.remote_mcp?.length) lines.push(`remote MCP servers (off until you turn them on): ${r.remote_mcp.map((m) => `${m.name} ${m.url}`).join(", ")}`);
  if (r.hooks.length) lines.push(`hooks (desktop only, not run by c0mpute): ${r.hooks.map((h) => `${h.event}: ${h.command.slice(0, 80)}`).join(" | ")}`);
  return lines.join("\n");
}
