// MCP tools for agent sandboxes (DIP 0052): a persistent /work on the network
// that an agent writes code into and runs commands in. Same rules as the API.

import type { Buyer } from "../exec/service";
import type { SandboxService } from "./service";

const id = { type: "string", description: "The sandbox id (sbx_...) from sandbox_create or sandbox_list" };

export const SANDBOX_TOOLS = [
  {
    name: "sandbox_create",
    description:
      "Create a sandbox: an isolated Linux workspace on the c0mpute network whose /work persists between commands (no network unless network: true, 1 CPU, 512 MiB, all capabilities dropped). image: alpine (default), python, node or debian. files: [{path, content}] written before the first command. Creating and files are free; each sandbox_exec is billed like exec ($0.001 + $0.0001/s).",
    inputSchema: {
      type: "object",
      properties: {
        image: { type: "string", enum: ["alpine", "python", "node", "debian"] },
        name: { type: "string" },
        network: { type: "boolean" },
        files: { type: "array", items: { type: "object", properties: { path: { type: "string" }, content: { type: "string" }, executable: { type: "boolean" } }, required: ["path", "content"] } },
      },
    },
    annotations: { title: "Create a sandbox", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "sandbox_exec",
    description:
      "Run a shell command in a sandbox's /work with the files earlier commands left there: stdout, stderr, exit code, and whether the new state was kept. Default limit 60 s (timeout_secs up to 600); max_usd caps the charge (default $0.01). One command at a time per sandbox.",
    inputSchema: {
      type: "object",
      properties: { id, command: { type: "string" }, stdin: { type: "string" }, timeout_secs: { type: "number" }, max_usd: { type: "number" } },
      required: ["id", "command"],
    },
    annotations: { title: "Run in a sandbox", readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  {
    name: "sandbox_files",
    description: "Files in a sandbox's /work, without running anything (free): op ls {path?}, read {path} (up to 1 MiB), write {path, content}, rm {path}.",
    inputSchema: {
      type: "object",
      properties: { id, op: { type: "string", enum: ["ls", "read", "write", "rm"] }, path: { type: "string" }, content: { type: "string" }, executable: { type: "boolean" } },
      required: ["id", "op"],
    },
    annotations: { title: "Sandbox files", readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  },
  {
    name: "sandbox_list",
    description: "Your sandboxes: id, image, file count and size, runs and what they cost. Idle sandboxes are deleted after 30 days.",
    inputSchema: { type: "object", properties: {} },
    annotations: { title: "My sandboxes", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "sandbox_delete",
    description: "Delete a sandbox and its files.",
    inputSchema: { type: "object", properties: { id }, required: ["id"] },
    annotations: { title: "Delete a sandbox", readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  },
] as const;

export const SANDBOX_TOOL_NAMES = new Set<string>(SANDBOX_TOOLS.map((t) => t.name));

export async function sandboxTool(name: string, args: Record<string, unknown>, user: Buyer, svc: SandboxService): Promise<{ text: string; isError?: boolean }> {
  try {
    const sid = String(args.id ?? "");
    if (name === "sandbox_create") {
      const s = await svc.create(user, { image: args.image, name: args.name, network: args.network, files: args.files });
      return { text: `sandbox ${s.id} (${s.image}${s.network ? ", network on" : ""}) with ${s.files} file(s) in /work. Run commands with sandbox_exec {"id": "${s.id}", "command": "..."}.` };
    }
    if (name === "sandbox_list") {
      const list = await svc.list(user);
      if (!list.length) return { text: "no sandboxes yet (sandbox_create)" };
      return { text: list.map((s) => `${s.id}${s.name ? ` ${s.name}` : ""} · ${s.image} · ${s.files} files, ${s.bytes} bytes · ${s.runs} runs, $${s.cost_usd}${s.busy ? " · busy" : ""}`).join("\n") };
    }
    if (name === "sandbox_delete") {
      await svc.remove(user, sid);
      return { text: `deleted ${sid}` };
    }
    if (name === "sandbox_exec") {
      let r = await svc.exec(user, sid, { cmd: args.command, stdin: args.stdin, timeout_secs: args.timeout_secs, max_usd: args.max_usd }, 240_000);
      if (r.status === "running") r = await svc.runStatus(user, sid, r.id);
      if (r.status === "running") return { text: `still running as ${r.id}; check later with sandbox_list or the API GET /api/v1/sandboxes/${sid}/runs/${r.id}` };
      const tail = [
        r.status === "done" ? `exit ${r.exit_code}` : `failed: ${r.error}`,
        r.status === "done" && !r.state_saved ? `state NOT kept: ${r.error}` : null,
        r.stdout_truncated ? "stdout cut at 128 KiB" : null,
        `$${r.cost_usd}`,
      ].filter(Boolean);
      return { text: [r.stdout, r.stderr && `stderr:\n${r.stderr}`, `[${tail.join(" · ")}]`].filter(Boolean).join("\n"), isError: r.status !== "done" };
    }
    if (name === "sandbox_files") {
      const op = String(args.op ?? "");
      if (op === "write") {
        const r = await svc.putFiles(user, sid, { files: [{ path: args.path, content: args.content, executable: args.executable }] });
        return { text: `wrote ${r.written[0]!.path} (${r.written[0]!.size} bytes)` };
      }
      if (op === "rm") {
        const r = await svc.removeFile(user, sid, String(args.path ?? ""));
        return { text: `removed ${r.path} (${r.removed} entr${r.removed === 1 ? "y" : "ies"})` };
      }
      const f = (await svc.files(user, sid, args.path == null ? null : String(args.path))) as Record<string, unknown>;
      if (f.type === "file") return { text: f.encoding === "utf8" ? String(f.content) : `(binary, ${f.size} bytes, base64)\n${f.content}` };
      if (f.type === "symlink") return { text: `${f.path} -> ${f.target}` };
      const entries = (f.entries as { path: string; type: string; size: number }[]) ?? [];
      return { text: entries.length ? entries.map((e) => `${e.type === "dir" ? "d" : e.type === "symlink" ? "l" : "-"} ${String(e.size).padStart(8)} ${e.path}`).join("\n") : `${f.path} is empty` };
    }
    return { text: `unknown tool: ${name}`, isError: true };
  } catch (e) {
    return { text: e instanceof Error ? e.message : String(e), isError: true };
  }
}
