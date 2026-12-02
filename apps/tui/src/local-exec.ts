/**
 * `$(cmd)` in a chat line runs HERE, on the machine `c0mpute tui` runs on (in
 * the directory it was started from), the way a shell runs command
 * substitution: `$(ls -Srt)` lists your files, not an empty container's.
 *
 * Only what the person types runs, and only in the line being sent (never
 * history, never anything the model writes; the model's ```mosh blocks still
 * run on the c0mpute network). The TUI already runs as this user, so this
 * reaches nothing the person could not reach at their own prompt.
 *
 * Finding substitutions matches the server's (apps/web/src/lib/mosh/chat.ts
 * findSubstitutions): outside code fences and inline code, `\$(` stays
 * literal, nested parens and quotes are honoured. The line is sent with the
 * output in place; output that could itself read as `$(…)` is escaped or
 * fenced, so the server never runs it a second time.
 */
import { spawn } from "node:child_process";
import { hostname } from "node:os";

/** `$(…)` run from one line. */
export const MAX_SUBSTITUTIONS = 6;
/** Wall clock per command. */
export const TIMEOUT_MS = 30_000;
/** Output kept per command (the rest is cut, with a note). */
export const MAX_OUTPUT = 16_000;

export type Substitution = { start: number; end: number; cmd: string };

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

/** The `$(cmd)` substitutions typed in `text` (`end` exclusive). */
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

export type LocalResult = { cmd: string; code: number | null; stdout: string; stderr: string; ms: number; timedOut: boolean; error: string | null };

/** Run one command with `sh -c` in `cwd`. */
export function runLocal(cmd: string, cwd: string, timeoutMs = TIMEOUT_MS): Promise<LocalResult> {
  const started = Date.now();
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let child;
    try {
      // Its own process group, so a timeout kills what it started too (a
      // child left holding the pipes would keep the line from ever sending).
      child = spawn("sh", ["-c", cmd], { cwd, stdio: ["ignore", "pipe", "pipe"], detached: true });
    } catch (e) {
      resolve({ cmd, code: null, stdout: "", stderr: "", ms: 0, timedOut: false, error: e instanceof Error ? e.message : String(e) });
      return;
    }
    const keep = (acc: string, chunk: Buffer) => (acc.length > MAX_OUTPUT * 2 ? acc : acc + chunk.toString("utf8"));
    child.stdout?.on("data", (c: Buffer) => (stdout = keep(stdout, c)));
    child.stderr?.on("data", (c: Buffer) => (stderr = keep(stderr, c)));
    let done = false;
    const finish = (r: LocalResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
      finish({ cmd, code: null, stdout, stderr, ms: Date.now() - started, timedOut, error: null });
    }, timeoutMs);
    child.on("error", (e) => finish({ cmd, code: null, stdout, stderr, ms: Date.now() - started, timedOut, error: e.message }));
    child.on("close", (code) => finish({ cmd, code, stdout, stderr, ms: Date.now() - started, timedOut, error: null }));
  });
}

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}\n…(cut; ${s.length} characters in all)` : s);
const short = (cmd: string) => {
  const t = cmd.replace(/\s+/g, " ").trim();
  return t.length > 60 ? `${t.slice(0, 57)}...` : t;
};

/**
 * ⚡ \$(ls -Srt) → this machine (host) · 0.0s [· exit 2 | · timed out]. The
 * `$(` is escaped: this line is sent too, and the server would run a bare one.
 */
export function narrate(r: LocalResult, host = hostname()): string {
  const what = `⚡ \\$(${short(r.cmd).replace(/\$\(/g, "\\$(")})`;
  if (r.error) return `${what} → this machine (${host}) · failed: ${r.error}`;
  const tail = r.timedOut ? " · timed out" : r.code === 0 ? "" : ` · exit ${r.code}`;
  return `${what} → this machine (${host}) · ${(r.ms / 1000).toFixed(1)}s${tail}`;
}

/** What replaces one `$(…)`: its stdout (trailing newline dropped), fenced when multi-line. */
export function inline(r: LocalResult): string {
  if (r.error) return `⟨${r.error}⟩`;
  let out = r.stdout.replace(/\r?\n$/, "");
  if (!out && r.code !== 0 && r.stderr.trim()) out = `stderr: ${r.stderr.trimEnd()}`;
  // Every `$(` in the output is escaped, fenced or not: a fence the output
  // itself breaks (its own ``` lines) must not leave one the server would run.
  out = cut(out, MAX_OUTPUT).replace(/\$\(/g, "\\$(");
  return out.includes("\n") ? `\n\`\`\`\n${out}\n\`\`\`\n` : out;
}

/**
 * `text` with every `$(cmd)` run here and replaced by its output, plus one
 * narration line per command. `null` when the line has none.
 */
export async function expandLocal(
  text: string,
  cwd: string,
  run: (cmd: string, cwd: string) => Promise<LocalResult> = runLocal,
): Promise<{ text: string; notes: string[] } | null> {
  const subs = findSubstitutions(text);
  if (!subs.length) return null;
  const results = await Promise.all(subs.map((s) => run(s.cmd, cwd)));
  let out = text;
  for (let i = subs.length - 1; i >= 0; i--) out = out.slice(0, subs[i].start) + inline(results[i]) + out.slice(subs[i].end);
  return { text: out, notes: results.map((r) => narrate(r)) };
}
