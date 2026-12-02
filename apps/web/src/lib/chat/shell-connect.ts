// `/connect shell [node|off]` in the web chat: which of the person's own nodes
// runs the `$(cmd)` they type (lib/mosh: MoshDeps.ownerExec). Kept in the
// browser (localStorage), sent as `shell_node` with each chat request; the
// server only ever runs it on a node linked (verified) to the account, and only
// when that node opted in with `[shell] owner_exec = true`.

export type ShellConnect = { node: string | null; off: boolean };
export type ShellNode = { peer_id: string; node: string; label: string | null; online: boolean; ready: boolean };

/** `/connect shell`, `/connect shell dev2`, `/connect shell off`; null for anything else. */
export function parseShellConnect(text: string): ShellConnect | null {
  const m = /^\/connect\s+shell(?:\s+(\S+))?\s*$/i.exec(String(text ?? "").trim());
  if (!m) return null;
  const arg = m[1] ?? null;
  if (arg && /^(off|none|sandbox|network)$/i.test(arg)) return { node: null, off: true };
  return { node: arg, off: false };
}

/** The node `want` names: its label (case-insensitive), short id, or full peer id. */
export function pickShellNode(nodes: ShellNode[], want: string): ShellNode | null {
  const w = want.trim().toLowerCase();
  return (
    nodes.find((n) => n.peer_id.toLowerCase() === w) ??
    nodes.find((n) => n.node.toLowerCase() === w) ??
    nodes.find((n) => (n.label ?? "").toLowerCase() === w) ??
    // "dev2" for "apps.buffalo.profullstack.com"-style labels: a unique prefix.
    (() => {
      const hits = nodes.filter((n) => (n.label ?? "").toLowerCase().startsWith(w));
      return hits.length === 1 ? hits[0] : null;
    })()
  );
}

/** How a node opts in (shown when it is not ready). */
export const OWNER_EXEC_HOWTO =
  'On that node, add to ~/.config/c0mpute/config.toml:\n\n  [shell]\n  owner_exec = true\n\nthen restart its worker (c0mpute worker restart). Commands run as the worker\'s user with sh -c, 30 s at most, and each one is logged on the node.';

/** The `/connect shell` reply: the list with the chosen one starred. */
export function shellNodesText(nodes: ShellNode[], chosen: string | null): string {
  if (!nodes.length) return "no verified node on this account yet: link one with `c0mpute node link` on it.";
  const w = Math.max(...nodes.map((n) => (n.label ?? n.node).length), 8);
  return nodes
    .map((n) => `${n.peer_id === chosen ? "*" : " "} ${(n.label ?? n.node).padEnd(w)}  ${n.node}  ${n.ready ? "ready" : n.online ? "online, owner_exec off" : "offline"}`)
    .join("\n");
}
