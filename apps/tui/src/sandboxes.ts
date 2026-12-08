/**
 * The account's sandboxes (DIP 0052/0055) and their background processes.
 *
 * No HTTP here: every call goes through the `c0mpute sandbox` CLI with
 * `--json` (node/crates/c0mpute-cli/src/sandbox_cli.rs, its `Client`), so the
 * TUI and the CLI share one sandbox client. The CLI signs in the same way the
 * TUI does (C0MPUTE_API_KEY, else ~/.c0mpute/chat.json); the TUI passes its
 * own key and site through so both always agree.
 *
 * Everything else is pure (argv, parsing, rows, confirmation text, the port
 * check) so the tests pin it; the controller only sequences it.
 */
import { execFile } from "node:child_process";
import { LOGIN_HINT } from "./api.ts";
import type { Creds } from "./config.ts";
import { bytesLabel } from "./fleet.ts";
import type { Exec } from "./node.ts";

export type ProcessState = "starting" | "running" | "exited" | "stopped" | "failed";

export interface SandboxProcess {
  id: string;
  sandbox?: string;
  cmd: string;
  port: number | null;
  state: ProcessState | string;
  preview_url: string | null;
  max_minutes?: number | null;
  paid_minutes?: number | null;
  cost_usd?: number | null;
  usd_per_minute?: number | null;
  exit_code?: number | null;
  error?: string | null;
  created_at?: string | null;
  started_at?: string | null;
  ended_at?: string | null;
}

export interface Sandbox {
  id: string;
  name: string | null;
  image: string;
  network: boolean;
  files: number | null;
  bytes: number | null;
  snapshot_bytes?: number | null;
  runs?: number;
  cost_usd?: number;
  busy?: boolean;
  /** Some servers put the live preview on the sandbox itself. */
  preview_url?: string | null;
  updated_at?: string | null;
  expires_at?: string | null;
  /** From `list --processes`: this sandbox's processes, or why they could not be read. */
  processes?: SandboxProcess[];
  processes_error?: string;
}

export interface ProcessLogs {
  process: string;
  state: string;
  tail: number;
  stdout: string;
  stderr: string;
}

/** Runs `c0mpute <args>` and hands back its exit code and output. */
export type SandboxCli = (args: string[], timeoutMs?: number) => Promise<Exec>;

/** How many log lines a refresh asks for. */
export const LOG_TAIL = 500;

// ─── argv (the exact CLI calls; pinned by the tests) ────────────────────

export const sandboxArgv = {
  list: () => ["sandbox", "list", "--processes", "--json"],
  processes: (id: string) => ["sandbox", "process", "list", id, "--json"],
  /** The command goes as ONE word after `--`: the CLI joins its words into the `sh -c` string. */
  start: (id: string, cmd: string, port: number | null) => ["sandbox", "process", "start", id, "--json", ...(port === null ? [] : ["--port", String(port)]), "--", cmd],
  logs: (id: string, pid: string, tail = LOG_TAIL) => ["sandbox", "process", "logs", id, pid, "--tail", String(tail), "--json"],
  stop: (id: string, pid: string) => ["sandbox", "process", "stop", id, pid, "--json"],
};

/** The CLI runner: the `c0mpute` binary, signed in with the TUI's key and site. */
export function cliRunner(bin: string, creds: () => Creds): SandboxCli {
  return (args, timeoutMs = 60_000) =>
    new Promise((resolve) => {
      const c = creds();
      const env: NodeJS.ProcessEnv = { ...process.env, C0MPUTE_NO_AUTO_UPDATE: "1", NO_COLOR: "1" };
      if (c.key) env.C0MPUTE_API_KEY = c.key;
      if (c.url) env.C0MPUTE_URL = c.url;
      execFile(bin, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, env }, (err, stdout, stderr) => {
        const code = err ? (typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : 127) : 0;
        resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? (err ? err.message : "")) });
      });
    });
}

/** What a failed CLI call means, in words that say what to do. */
export function cliError(r: Exec): string {
  const text = `${r.stderr}\n${r.stdout}`;
  if (r.code === 127 && /ENOENT|not found|No such file/i.test(text)) return "c0mpute not found: install it with curl -fsSL https://c0mpute.com/install.sh | sh (or set C0MPUTE_BIN)";
  if (/unrecognized subcommand|unexpected argument/.test(text)) return "this c0mpute is too old for the Sandboxes tab: run `c0mpute update`";
  if (/not signed in/i.test(text)) return LOGIN_HINT;
  const last = r.stderr
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .pop();
  return (last ?? `c0mpute exited with ${r.code}`).replace(/^error:\s*/i, "");
}

function parseJson(stdout: string): unknown {
  try {
    return JSON.parse(stdout);
  } catch {
    throw new Error("c0mpute sandbox gave no JSON: run `c0mpute update`");
  }
}

/** `{data: [...]}` (the API's envelope) or a bare array. */
function items(v: unknown, key: string): unknown[] {
  const o = v as Record<string, unknown> | null;
  if (Array.isArray(v)) return v;
  if (o && Array.isArray(o.data)) return o.data;
  if (o && Array.isArray(o[key])) return o[key] as unknown[];
  return [];
}

const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

export function toProcess(x: unknown): SandboxProcess | null {
  const p = (x ?? {}) as Record<string, unknown>;
  const id = str(p.id);
  if (!id) return null;
  return {
    id,
    sandbox: str(p.sandbox) ?? undefined,
    cmd: typeof p.cmd === "string" ? p.cmd : "",
    port: num(p.port),
    state: str(p.state) ?? "?",
    preview_url: str(p.preview_url),
    max_minutes: num(p.max_minutes),
    paid_minutes: num(p.paid_minutes),
    cost_usd: num(p.cost_usd),
    usd_per_minute: num(p.usd_per_minute),
    exit_code: num(p.exit_code),
    error: str(p.error),
    created_at: str(p.created_at),
    started_at: str(p.started_at),
    ended_at: str(p.ended_at),
  };
}

export function toSandbox(x: unknown): Sandbox | null {
  const s = (x ?? {}) as Record<string, unknown>;
  const id = str(s.id);
  if (!id) return null;
  const out: Sandbox = {
    id,
    name: str(s.name),
    image: str(s.image) ?? "?",
    network: s.network === true,
    files: num(s.files),
    bytes: num(s.bytes),
    snapshot_bytes: num(s.snapshot_bytes),
    runs: num(s.runs) ?? 0,
    cost_usd: num(s.cost_usd) ?? 0,
    busy: s.busy === true,
    preview_url: str(s.preview_url),
    updated_at: str(s.updated_at),
    expires_at: str(s.expires_at),
  };
  if (Array.isArray(s.processes)) out.processes = s.processes.map(toProcess).filter((p): p is SandboxProcess => !!p);
  if (typeof s.processes_error === "string") out.processes_error = s.processes_error;
  return out;
}

/** `c0mpute sandbox list --processes --json` → sandboxes. */
export function parseSandboxes(stdout: string): Sandbox[] {
  return items(parseJson(stdout), "sandboxes")
    .map(toSandbox)
    .filter((s): s is Sandbox => !!s);
}

/** `c0mpute sandbox process list --json` → processes, live ones first, newest first. */
export function parseProcesses(stdout: string): SandboxProcess[] {
  return sortProcesses(
    items(parseJson(stdout), "processes")
      .map(toProcess)
      .filter((p): p is SandboxProcess => !!p),
  );
}

/** `process start|stop --json` → the process. */
export function parseProcess(stdout: string): SandboxProcess {
  const p = toProcess(parseJson(stdout));
  if (!p) throw new Error("c0mpute sandbox gave no process");
  return p;
}

export function parseLogs(stdout: string): ProcessLogs {
  const v = (parseJson(stdout) ?? {}) as Record<string, unknown>;
  return {
    process: str(v.process) ?? "",
    state: str(v.state) ?? "?",
    tail: num(v.tail) ?? LOG_TAIL,
    stdout: typeof v.stdout === "string" ? v.stdout : "",
    stderr: typeof v.stderr === "string" ? v.stderr : "",
  };
}

export const isLive = (p: SandboxProcess) => p.state === "running" || p.state === "starting";

export function sortProcesses(list: SandboxProcess[]): SandboxProcess[] {
  return list.slice().sort((a, b) => Number(isLive(b)) - Number(isLive(a)) || (b.created_at ?? "").localeCompare(a.created_at ?? "") || a.id.localeCompare(b.id));
}

// ─── rows ───────────────────────────────────────────────────────────────

/** The preview a sandbox shows in the list: its own, else its first live process's. */
export function sandboxPreview(s: Sandbox): string {
  return s.preview_url ?? s.processes?.find((p) => isLive(p) && p.preview_url)?.preview_url ?? "";
}

/** One row of the sandbox table (pure; tested). */
export function sandboxRow(s: Sandbox) {
  const live = s.processes?.filter(isLive).length ?? 0;
  const status = s.busy ? "busy" : live ? `${live} running` : "idle";
  const size = s.bytes === null ? (s.files === null ? "?" : `${s.files} files`) : `${s.files ?? "?"} files ${bytesLabel(s.bytes)}`;
  return { id: s.id, name: s.name ?? "", image: `${s.image}${s.network ? "+net" : ""}`, status, size, preview: sandboxPreview(s) || "-", live: live > 0, busy: !!s.busy };
}

const usd = (v: number | null | undefined) => `$${(v ?? 0).toFixed(v && v < 0.01 ? 4 : 2)}`;

/** One row of the process table (pure; tested). */
export function processRow(p: SandboxProcess) {
  const state = p.state === "exited" && p.exit_code !== null && p.exit_code !== undefined ? `exit ${p.exit_code}` : String(p.state);
  return { id: p.id, state, port: p.port === null ? "-" : String(p.port), preview: p.preview_url ?? "-", cmd: p.cmd, cost: usd(p.cost_usd), live: isLive(p), failed: p.state === "failed" };
}

/** The detail lines of a sandbox (pure; tested). */
export function sandboxDetail(s: Sandbox): string[] {
  const lines = [
    `${s.id}${s.name ? ` · ${s.name}` : ""} · ${s.image}${s.network ? " · network on" : " · no network (no preview URLs)"}`,
    `${s.files ?? "?"} files${s.bytes !== null ? `, ${bytesLabel(s.bytes)}` : ""} · ${s.runs ?? 0} runs · ${usd(s.cost_usd)} spent${s.busy ? " · a command is running" : ""}`,
  ];
  if (s.expires_at) lines.push(`kept until ${s.expires_at} unless used`);
  if (s.processes_error) lines.push(`processes: ${s.processes_error}`);
  return lines;
}

/** The detail lines of a process (pure; tested). */
export function processDetail(p: SandboxProcess): string[] {
  const lines = [`${p.id} · ${processRow(p).state}${p.port !== null ? ` · port ${p.port}` : ""} · ${p.paid_minutes ?? 0} min paid, ${usd(p.cost_usd)}${p.max_minutes ? ` · up to ${p.max_minutes} min` : ""}`, `$ ${p.cmd}`];
  if (p.preview_url) lines.push(`preview ${p.preview_url}`);
  if (p.error) lines.push(`error: ${p.error}`);
  return lines;
}

/** stdout, then stderr under a rule (pure; tested). */
export function logLines(l: ProcessLogs): { text: string; err: boolean }[] {
  const split = (t: string) => t.replace(/\n$/, "").split("\n");
  const out = l.stdout ? split(l.stdout).map((text) => ({ text, err: false })) : [];
  if (l.stderr) out.push({ text: "── stderr ──", err: true }, ...split(l.stderr).map((text) => ({ text, err: true })));
  if (!out.length) out.push({ text: "(no output yet)", err: false });
  return out;
}

// ─── start / stop ───────────────────────────────────────────────────────

export type SandboxRequest = { action: "start"; sandbox: string; cmd: string; port: number | null } | { action: "stop"; sandbox: string; pid: string; cmd: string };

/** The port prompt: empty = no port; else 1024..65535 (the server's range). */
export function parsePort(text: string): { port: number | null } | { error: string } {
  const t = text.trim();
  if (!t) return { port: null };
  if (!/^\d+$/.test(t)) return { error: `"${t}" is not a port` };
  const n = Number(t);
  if (n < 1024 || n > 65535) return { error: "port: 1024 to 65535 (or empty for none)" };
  return { port: n };
}

const short = (cmd: string) => (cmd.length > 60 ? `${cmd.slice(0, 59)}…` : cmd);

/** "Stop sbp_… (npm run dev) in sbx_…? y/N" (pure; tested). */
export function confirmText(req: SandboxRequest, sandboxName?: string | null): string {
  const where = `${req.sandbox}${sandboxName ? ` (${sandboxName})` : ""}`;
  if (req.action === "stop") return `Stop ${req.pid} (${short(req.cmd)}) in ${where}? Billing stops; paid minutes are not refunded. y/N`;
  return `Start "${short(req.cmd)}" in ${where}${req.port !== null ? ` on port ${req.port} (HTTPS preview)` : ""}? Billed per minute while it runs. y/N`;
}

/** Clamp a log scroll (lines up from the bottom). */
export function clampScroll(scroll: number, total: number): number {
  return Math.max(0, Math.min(scroll, Math.max(0, total - 1)));
}
