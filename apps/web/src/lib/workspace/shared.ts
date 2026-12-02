// Workspaces, the client-safe half: chat command parsing, limits and request
// validation. No Node imports: chat-app.tsx bundles this for the browser.
//
// A workspace is the owner's own filesystem inside a VM on one of their nodes
// (devvm or a Kata container; node/crates/c0mpute-core/src/workspace.rs).
// Nothing here runs anything: requests become signed fleet commands that the
// node runs in that VM, never on the host (docs/workspaces.md).

/** fleet_commands.action prefix for workspace requests. */
export const WS_PREFIX = "workspace.";
export const OPS = ["exec", "ls", "cat", "put", "rm", "mv", "mkdir"] as const;
export type OpName = (typeof OPS)[number];

/** Same limits as the node (workspace.rs). */
export const MAX_CMD_BYTES = 16 * 1024;
export const MAX_FILE_BYTES = 1024 * 1024;
export const MAX_OUTPUT_BYTES = 1024 * 1024;
export const MAX_PATH_BYTES = 1024;
export const MAX_TIMEOUT_SECS = 600;
/** A person is waiting: a request the node has not picked up by then expires. */
export const WS_TTL_MS = 2 * 60_000;
/** Requests waiting or running per node. */
export const MAX_PENDING_PER_NODE = 8;
/** Requests per account per hour. */
export const RUNS_PER_HOUR = 600;

export type WsOp =
  | { op: "exec"; cmd: string; timeout_secs?: number }
  | { op: "ls"; path: string }
  | { op: "cat"; path: string }
  | { op: "put"; path: string; data_b64: string }
  | { op: "rm"; path: string }
  | { op: "mv"; from: string; to: string }
  | { op: "mkdir"; path: string };

const utf8 = (s: string) => new TextEncoder().encode(s);

/** Base64 of a string's UTF-8 bytes (browser and server). */
export function b64utf8(s: string): string {
  const bytes = utf8(s);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

const b64Len = (b64: string) => {
  const s = b64.replace(/\s/g, "");
  return Math.floor((s.length * 3) / 4) - (s.endsWith("==") ? 2 : s.endsWith("=") ? 1 : 0);
};

function cleanPathArg(raw: unknown, required: boolean): string | null {
  if (raw == null || raw === "") return required ? null : "";
  if (typeof raw !== "string") return null;
  if (raw.includes("\0") || utf8(raw).length > MAX_PATH_BYTES) return null;
  if (raw.split("/").includes("..")) return null;
  return raw.trim();
}

/** A request from any surface (chat, API, CLI, MCP), checked; or why not. The node checks again. */
export function validateOp(raw: unknown): WsOp | string {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "a request: {op, ...}";
  const r = raw as Record<string, unknown>;
  const op = typeof r.op === "string" ? r.op.toLowerCase() : "";
  const path = (required = true) => cleanPathArg(r.path, required);
  const bad = (what: string) => `${op}: ${what}`;
  switch (op) {
    case "exec":
    case "run": {
      const cmd = typeof r.cmd === "string" ? r.cmd : typeof r.command === "string" ? r.command : "";
      if (!cmd.trim()) return "exec: a command";
      if (utf8(cmd).length > MAX_CMD_BYTES) return `exec: the command is over ${MAX_CMD_BYTES / 1024} KiB`;
      if (cmd.includes("\0")) return "exec: the command contains NUL";
      const t = r.timeout_secs == null ? undefined : Number(r.timeout_secs);
      if (t !== undefined && (!Number.isInteger(t) || t < 1 || t > MAX_TIMEOUT_SECS)) return `exec: timeout_secs 1-${MAX_TIMEOUT_SECS}`;
      return t === undefined ? { op: "exec", cmd } : { op: "exec", cmd, timeout_secs: t };
    }
    case "ls": {
      const p = path(false);
      return p == null ? bad("a path inside the workspace (no ..)") : { op: "ls", path: p };
    }
    case "cat":
    case "rm":
    case "mkdir": {
      const p = path();
      if (!p) return bad("a path inside the workspace (no ..)");
      if (op !== "cat" && (p === "/" || p === "." || p === "/workspace")) return bad("not the workspace root");
      return { op, path: p } as WsOp;
    }
    case "put": {
      const p = path();
      if (!p) return bad("a file path inside the workspace (no ..)");
      let data = typeof r.data_b64 === "string" ? r.data_b64.replace(/\s/g, "") : null;
      if (data == null && typeof r.content === "string") data = b64utf8(r.content);
      if (data == null) return bad("content (text) or data_b64");
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(data)) return bad("data_b64 is not base64");
      if (b64Len(data) > MAX_FILE_BYTES) return bad(`files are at most ${MAX_FILE_BYTES / 1024} KiB`);
      return { op: "put", path: p, data_b64: data };
    }
    case "mv": {
      const from = cleanPathArg(r.from, true);
      const to = cleanPathArg(r.to, true);
      if (!from || !to) return bad("from and to, paths inside the workspace (no ..)");
      return { op: "mv", from, to };
    }
    default:
      return `op: one of ${OPS.join(", ")}`;
  }
}

/** What the audit log and a card show about a request (never file contents). */
export function opSummary(op: WsOp): string {
  const cut = (s: string) => (s.length > 500 ? s.slice(0, 500) + "…" : s);
  switch (op.op) {
    case "exec":
      return cut(op.cmd);
    case "put":
      return `${cut(op.path)} (${b64Len(op.data_b64)} bytes)`;
    case "mv":
      return `${cut(op.from)} -> ${cut(op.to)}`;
    default:
      return cut(op.path || ".");
  }
}

// ── chat commands ────────────────────────────────────────────────────────────

export type WorkspaceCommand =
  | { kind: "connect-list" }
  | { kind: "op"; node: string; op: WsOp }
  | { kind: "help"; error: string };

export const FILES_USAGE =
  "usage: /files <node> ls [path] | cat <path> | put <path> (then the content on the next lines) | rm <path> | mv <from> <to> | mkdir <path>";
export const RUN_USAGE = "usage: /run <node> <command>   (runs in your workspace VM on that node, never on its host)";

const NODE_ARG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * `/connect list` (also `ls`), `/files <node> <op> ...`, `/run <node> <cmd>`.
 * Null for anything else (`/connect hosting`, `/connect <node>` are not ours).
 */
export function parseWorkspaceCommand(text: string): WorkspaceCommand | null {
  const s = String(text ?? "").replace(/^\s+/, "");
  if (/^\/connect\s+(list|ls)\s*$/i.test(s.trim())) return { kind: "connect-list" };
  const run = /^\/run(?:\s+(\S+))?(?:[ \t]+([\s\S]*))?$/i.exec(s.trimEnd());
  if (run) {
    const [, node, cmd] = run;
    if (!node || !cmd?.trim()) return { kind: "help", error: RUN_USAGE };
    if (!NODE_ARG.test(node)) return { kind: "help", error: `"${node}" is not a node: try /connect list` };
    const op = validateOp({ op: "exec", cmd: cmd.trim() });
    return typeof op === "string" ? { kind: "help", error: op } : { kind: "op", node, op };
  }
  const files = /^\/files(?:\s+([\s\S]*))?$/i.exec(s.trimEnd());
  if (!files) return null;
  const body = files[1] ?? "";
  const nl = body.indexOf("\n");
  const first = (nl === -1 ? body : body.slice(0, nl)).trim();
  const rest = nl === -1 ? null : body.slice(nl + 1);
  const words = first.split(/\s+/).filter(Boolean);
  const [node, verbRaw, a, b] = words;
  if (!node || !verbRaw) return { kind: "help", error: FILES_USAGE };
  if (!NODE_ARG.test(node)) return { kind: "help", error: `"${node}" is not a node: try /connect list` };
  const verb = verbRaw.toLowerCase();
  let raw: Record<string, unknown>;
  if (verb === "ls" || verb === "list") raw = { op: "ls", path: a ?? "" };
  else if (verb === "cat" || verb === "get" || verb === "read") raw = { op: "cat", path: a };
  else if (verb === "rm" || verb === "del" || verb === "delete") raw = { op: "rm", path: a };
  else if (verb === "mkdir") raw = { op: "mkdir", path: a };
  else if (verb === "mv" || verb === "move" || verb === "rename") raw = { op: "mv", from: a, to: b };
  else if (verb === "put" || verb === "write") {
    // Content: the lines after the command, else the rest of the first line.
    const inline = first.split(/\s+/).slice(3).length ? first.replace(/^\S+\s+\S+\s+\S+\s?/, "") : "";
    const content = rest ?? inline;
    if (!a || (rest == null && !inline)) return { kind: "help", error: "usage: /files <node> put <path>, then the file's content on the next lines" };
    raw = { op: "put", path: a, content };
  } else return { kind: "help", error: FILES_USAGE };
  const op = validateOp(raw);
  return typeof op === "string" ? { kind: "help", error: op } : { kind: "op", node, op };
}

/** One run as the API returns it (GET /api/v1/workspace/runs/<id>). */
export type RunView = {
  id: string;
  node: string;
  op: OpName;
  what: string;
  status: "queued" | "delivered" | "done" | "failed" | "expired" | "cancelled";
  created_at: string;
  done_at: string | null;
  result: {
    code: number | null;
    timed_out: boolean;
    duration_ms: number;
    stdout_bytes: number;
    stderr_bytes: number;
    truncated: boolean;
    error: string | null;
    backend: string | null;
    guest: string | null;
  } | null;
  error: string | null;
};

export type Chunk = { seq: number; s: "o" | "e"; d: string };

export const RUN_FINAL = new Set(["done", "failed", "expired", "cancelled"]);
