// `/connect shell [node|off]` in the web chat: which of the person's own nodes
// runs the `$(cmd)` they type, inside that node's workspace VM (the same path
// as `/run <node> <cmd>`, docs/workspaces.md: never on the node's host). Kept
// in the browser (localStorage), sent as `shell_node` with each chat request;
// the server resolves it against the account's own nodes (resolveNode) and the
// node refuses anything without VM isolation.

export type ShellConnect = { node: string | null; off: boolean };
/** One node as GET /api/v1/connect lists it (the fields this needs). */
export type ShellNode = {
  node: string;
  label: string | null;
  online: boolean;
  workspace: { listening: boolean; ready: boolean; backend: string | null; reason: string | null };
};

/** `/connect shell`, `/connect shell dev2`, `/connect shell off`; null for anything else. */
export function parseShellConnect(text: string): ShellConnect | null {
  const m = /^\/connect\s+shell(?:\s+(\S+))?\s*$/i.exec(String(text ?? "").trim());
  if (!m) return null;
  const arg = m[1] ?? null;
  if (arg && /^(off|none|sandbox|network)$/i.test(arg)) return { node: null, off: true };
  return { node: arg, off: false };
}

/** A request's `shell_node`: a node id or name as /run takes it, else null. */
export function shellNodeOf(raw: unknown): string | null {
  return typeof raw === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(raw) ? raw : null;
}

/**
 * Does `want` name `name` by its leading dotted parts? `apps` and `apps.buffalo`
 * both name `apps.buffalo.profullstack.com` (2026-12-02: `/connect shell
 * apps.buffalo` said "no node", only `apps` or the full name worked).
 */
export const dottedPrefix = (name: string, want: string) => {
  const n = name.toLowerCase();
  const w = want.toLowerCase().replace(/\.+$/, "");
  return !!w && (n === w || n.startsWith(`${w}.`));
};

/** The node `want` names, the way /run resolves it: id, label, or the label's leading dotted parts. */
export function pickShellNode(nodes: ShellNode[], want: string): ShellNode | null {
  const w = want.trim().toLowerCase();
  const exact = nodes.filter((n) => [n.node, n.label].filter(Boolean).some((s) => String(s).toLowerCase() === w));
  if (exact.length === 1) return exact[0];
  const prefix = nodes.filter((n) => dottedPrefix(n.label ?? "", w));
  return prefix.length === 1 ? prefix[0] : null;
}

/** How a node gets to run commands (shown when it cannot yet). */
export const WORKSPACE_HOWTO =
  "A node runs your commands only inside a VM (devvm or Kata), never on its host: it needs c0mpute v0.3.160+ and VM isolation (`c0mpute workspace status` on the node says which, or why not). See docs/workspaces.md.";

/** The `/connect shell` reply: the list with the chosen one starred. */
export function shellNodesText(nodes: ShellNode[], chosen: string | null): string {
  if (!nodes.length) return "no node on this account yet: link one with `c0mpute node link` on it.";
  const w = Math.max(...nodes.map((n) => (n.label ?? n.node).length), 8);
  return nodes
    .map((n) => {
      const ws = n.workspace.ready ? `ready (${n.workspace.backend ?? "vm"})` : !n.online ? "offline" : `not ready: ${n.workspace.reason ?? "no workspace (needs v0.3.160+)"}`;
      return `${n.node === chosen ? "*" : " "} ${(n.label ?? n.node).padEnd(w)}  ${n.node}  ${ws}`;
    })
    .join("\n");
}
