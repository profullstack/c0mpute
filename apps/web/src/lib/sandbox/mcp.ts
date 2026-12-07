// MCP tools for agent sandboxes (DIP 0052): a persistent /work on the network
// that an agent writes code into and runs commands in. Same rules as the API.

import type { Buyer } from "../exec/service";
import type { ProcessService } from "./processes";
import type { SandboxService } from "./service";
import { TOKEN_SCOPES, type TokenStore } from "./tokens";

/** Processes and tokens (DIP 0055); the tools answer "not available" without them. */
export type SandboxExtras = { processes?: ProcessService; tokens?: TokenStore };

const id = { type: "string", description: "The sandbox id (sbx_...) from sandbox_create or sandbox_list" };

export const SANDBOX_TOOLS = [
  {
    name: "sandbox_create",
    description:
      "Create a sandbox: an isolated Linux workspace on the c0mpute network whose /work persists between commands (no network unless network: true, 1 CPU, 512 MiB, all capabilities dropped). image: alpine (default), python, node or debian. files: [{path, content}] written before the first command. Without network /work is capped at 560,000 bytes gzipped; with network: true it can grow to 256 MiB (it reaches the container over HTTPS). Creating and files are free; each sandbox_exec is billed like exec ($0.001 + $0.0001/s).",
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
    name: "sandbox_process_start",
    description:
      "Start a long-running process in a sandbox (a dev server, a worker) that keeps running after the call returns, with /work as it is now. port: the port it listens on, for an HTTPS preview URL on the apps gateway. 1 vCPU / 1 GiB, $0.002 per minute ($0.12/hour) while it runs, billed in 5-minute blocks, up to max_minutes (default 60, at most 1440). A port needs a sandbox created with network: true. Answers not_implemented when no host on the network is taking sandbox processes.",
    inputSchema: {
      type: "object",
      properties: { id, command: { type: "string" }, port: { type: "number" }, max_minutes: { type: "number" } },
      required: ["id", "command"],
    },
    annotations: { title: "Start a sandbox process", readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: "sandbox_process_list",
    description: "A sandbox's processes: state, preview URL, paid minutes and cost.",
    inputSchema: { type: "object", properties: { id }, required: ["id"] },
    annotations: { title: "Sandbox processes", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "sandbox_process_logs",
    description: "The last lines (tail, default 200) of a sandbox process's stdout and stderr.",
    inputSchema: { type: "object", properties: { id, process: { type: "string", description: "The process id (sbp_...)" }, tail: { type: "number" } }, required: ["id", "process"] },
    annotations: { title: "Sandbox process logs", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "sandbox_process_stop",
    description: "Stop a sandbox process (billing stops; paid blocks are not refunded).",
    inputSchema: { type: "object", properties: { id, process: { type: "string" } }, required: ["id", "process"] },
    annotations: { title: "Stop a sandbox process", readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  },
  {
    name: "sandbox_token_create",
    description: `Mint a short-lived token (Bearer c0sbt_...) that works only on this sandbox's API endpoints, for the scopes named (${TOKEN_SCOPES.join(", ")}), for ttl_s seconds (30 to 3600, default 900). Hand it to another agent so it can use the sandbox without access to the account. Shown once.`,
    inputSchema: {
      type: "object",
      properties: { id, scopes: { type: "array", items: { type: "string", enum: [...TOKEN_SCOPES] } }, ttl_s: { type: "number" }, label: { type: "string" } },
      required: ["id", "scopes"],
    },
    annotations: { title: "Sandbox token", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "sandbox_delete",
    description: "Delete a sandbox and its files.",
    inputSchema: { type: "object", properties: { id }, required: ["id"] },
    annotations: { title: "Delete a sandbox", readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  },
] as const;

export const SANDBOX_TOOL_NAMES = new Set<string>(SANDBOX_TOOLS.map((t) => t.name));

export async function sandboxTool(name: string, args: Record<string, unknown>, user: Buyer, svc: SandboxService, extras: SandboxExtras = {}): Promise<{ text: string; isError?: boolean }> {
  try {
    const sid = String(args.id ?? "");
    if (name.startsWith("sandbox_process_")) {
      if (!extras.processes) return { text: "sandbox processes are not available on this server", isError: true };
      const p = extras.processes;
      const s = await svc.load(user, sid);
      if (name === "sandbox_process_start") {
        const r = await p.start(user, s, { cmd: args.command, port: args.port, max_minutes: args.max_minutes });
        return { text: `process ${r.id} ${r.state}${r.preview_url ? ` · preview ${r.preview_url}` : ""} · $${r.usd_per_minute}/min, up to ${r.max_minutes} min` };
      }
      if (name === "sandbox_process_list") {
        const list = await p.list(s);
        if (!list.length) return { text: "no processes in this sandbox (sandbox_process_start)" };
        return { text: list.map((r) => `${r.id} · ${r.state}${r.port ? ` · port ${r.port}` : ""}${r.preview_url ? ` · ${r.preview_url}` : ""} · ${r.paid_minutes} min, $${r.cost_usd} · ${r.cmd.slice(0, 80)}${r.error ? ` · ${r.error}` : ""}`).join("\n") };
      }
      const pid = String(args.process ?? "");
      if (name === "sandbox_process_logs") {
        const l = await p.logs(s, pid, args.tail == null ? 200 : Number(args.tail));
        return { text: [l.stdout, l.stderr && `stderr:\n${l.stderr}`, `[${l.state}]`].filter(Boolean).join("\n") };
      }
      if (name === "sandbox_process_stop") {
        const r = await p.stop(s, pid);
        return { text: `process ${r.id} ${r.state} · ${r.paid_minutes} paid min, $${r.cost_usd}` };
      }
    }
    if (name === "sandbox_token_create") {
      if (!extras.tokens) return { text: "sandbox tokens are not available on this server", isError: true };
      const s = await svc.load(user, sid);
      const t = await extras.tokens.create(user, s.id, { scopes: args.scopes, ttl_s: args.ttl_s, label: args.label });
      return { text: `${t.token}\n[token ${t.id} for ${t.sandbox} · ${t.scopes.join(", ")} · expires ${t.expires_at} · send it as Authorization: Bearer <token> to /api/v1/sandboxes/${t.sandbox}/...]` };
    }
    if (name === "sandbox_create") {
      const s = await svc.create(user, { image: args.image, name: args.name, network: args.network, files: args.files });
      return { text: `sandbox ${s.id} (${s.image}${s.network ? ", network on" : ""}) with ${s.files} file(s) in /work. Run commands with sandbox_exec {"id": "${s.id}", "command": "..."}.` };
    }
    if (name === "sandbox_list") {
      const list = await svc.list(user);
      if (!list.length) return { text: "no sandboxes yet (sandbox_create)" };
      return { text: list.map((s) => `${s.id}${s.name ? ` ${s.name}` : ""} · ${s.image} · ${s.files ?? "?"} files, ${s.bytes ?? s.snapshot_bytes} bytes · ${s.runs} runs, $${s.cost_usd}${s.busy ? " · busy" : ""}`).join("\n") };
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
