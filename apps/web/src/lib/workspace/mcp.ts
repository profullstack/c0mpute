// MCP tools for workspaces: list your nodes, and files and commands in your
// workspace VM on one of them (never its host). Same rules as the API.

export type WorkspaceMcpDeps = {
  connectList: (userId: string) => Promise<{ text: string } & Record<string, unknown>>;
  start: (userId: string, body: Record<string, unknown>, actor: string) => Promise<{ status: number; body: unknown }>;
  view: (userId: string, id: string, after: number) => Promise<{ run: { status: string; result: unknown; error: string | null } & Record<string, unknown>; chunks: { seq: number; s: string; d: string }[] } | null>;
  /** Waits between polls (tests pass 0). */
  sleep?: (ms: number) => Promise<void>;
};

const node = { type: "string", description: "One of your nodes: its 8-char id, label or name (connect_list)" };
const wait = { type: "number", description: "Seconds to wait for it to finish (default 60, max 300); 0 returns the run id at once" };

export const WORKSPACE_TOOLS = [
  {
    name: "connect_list",
    description:
      "Your nodes (online or last seen, version, and whether each takes workspace requests: devvm, Kata, or why not), the hosted apps on them, and your hosting sites. Same as /connect list in c0mpute chat.",
    inputSchema: { type: "object", properties: {} },
    annotations: { title: "My nodes and sites", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "workspace_files",
    description:
      "Files in your workspace on one of your nodes: a VM on that node (devvm or a Kata container), never its host, with its own filesystem rooted at /workspace. op: ls {path?}, cat {path} (up to 1 MiB), put {path, content} (up to 1 MiB), rm {path}, mv {from, to}, mkdir {path}. Paths stay inside the workspace (no ..). A node without VM isolation refuses.",
    inputSchema: {
      type: "object",
      properties: {
        node,
        op: { type: "string", enum: ["ls", "cat", "put", "rm", "mv", "mkdir"] },
        path: { type: "string" },
        content: { type: "string", description: "put: the file's text" },
        from: { type: "string" },
        to: { type: "string" },
        wait_seconds: wait,
      },
      required: ["node", "op"],
    },
    annotations: { title: "Workspace files", readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  },
  {
    name: "workspace_run",
    description:
      "Run a shell command in your workspace VM on one of your nodes (devvm or a Kata container on that node; never its host): stdout, stderr and the exit code. Default limit 60 s (timeout_secs up to the node's limit, 600 s), 1 MiB of output, no network unless the node's operator allows it. Audit-logged.",
    inputSchema: {
      type: "object",
      properties: { node, command: { type: "string" }, timeout_secs: { type: "number" }, wait_seconds: wait },
      required: ["node", "command"],
    },
    annotations: { title: "Run in my workspace", readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  {
    name: "workspace_run_status",
    description: "A workspace request's status and its output after seq `after` (from workspace_run or workspace_files with wait_seconds 0).",
    inputSchema: { type: "object", properties: { id: { type: "string" }, after: { type: "number" } }, required: ["id"] },
    annotations: { title: "Workspace run status", readOnlyHint: true, openWorldHint: false },
  },
] as const;

export const WORKSPACE_TOOL_NAMES = new Set<string>(WORKSPACE_TOOLS.map((t) => t.name));

const FINAL = new Set(["done", "failed", "expired", "cancelled"]);

/** A run as text: output, then a status line. */
export function runText(v: { run: { id?: unknown; status: string; result: unknown; error: string | null }; chunks: { s: string; d: string }[] }): string {
  const out = v.chunks.filter((c) => c.s !== "e").map((c) => c.d).join("");
  const err = v.chunks.filter((c) => c.s === "e").map((c) => c.d).join("");
  const r = (v.run.result ?? {}) as Record<string, unknown>;
  const where = [r.backend, r.guest ? `guest ${r.guest}` : null].filter(Boolean).join(", ");
  const status = !FINAL.has(v.run.status)
    ? `still ${v.run.status}: workspace_run_status {"id": "${v.run.id}"}`
    : v.run.error
      ? `failed: ${v.run.error}`
      : `exit ${r.code ?? "?"}${r.timed_out ? " (timed out)" : ""}${r.truncated ? " (output cut at 1 MiB)" : ""}${where ? ` · ran in ${where}` : ""}`;
  return [out && out, err && `stderr:\n${err}`, `[${status}]`].filter(Boolean).join("\n");
}

export async function workspaceTool(name: string, args: Record<string, unknown>, userId: string, deps: WorkspaceMcpDeps): Promise<{ text: string; isError?: boolean }> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  if (name === "connect_list") return { text: (await deps.connectList(userId)).text };
  if (name === "workspace_run_status") {
    const v = await deps.view(userId, String(args.id ?? ""), Number(args.after) || 0);
    return v ? { text: runText(v), isError: v.run.status === "failed" || v.run.status === "expired" } : { text: "no such run on your account", isError: true };
  }
  const body: Record<string, unknown> =
    name === "workspace_run" ? { node: args.node, op: "exec", cmd: args.command, timeout_secs: args.timeout_secs } : { node: args.node, op: args.op, path: args.path, content: args.content, from: args.from, to: args.to };
  const r = await deps.start(userId, body, "mcp");
  const b = r.body as { run?: { id?: string }; error?: { message?: string } };
  if (r.status !== 202 || !b.run?.id) return { text: b.error?.message ?? `HTTP ${r.status}`, isError: true };
  const id = b.run.id;
  const waitS = Math.min(Math.max(args.wait_seconds == null ? 60 : Number(args.wait_seconds) || 0, 0), 300);
  const until = Date.now() + waitS * 1000;
  let v = await deps.view(userId, id, 0);
  const chunks: { seq: number; s: string; d: string }[] = [...(v?.chunks ?? [])];
  while (v && !FINAL.has(v.run.status) && Date.now() < until) {
    await sleep(700);
    const next = await deps.view(userId, id, chunks.length ? chunks[chunks.length - 1].seq : 0);
    if (!next) break;
    chunks.push(...next.chunks);
    v = next;
  }
  if (!v) return { text: `queued as ${id}`, isError: false };
  return { text: runText({ run: { ...v.run, id }, chunks }), isError: v.run.status === "failed" || v.run.status === "expired" };
}
