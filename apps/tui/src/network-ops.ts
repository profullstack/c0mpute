/**
 * Network operator slash commands, IRC style: /kick, /ban, /unban, /bans.
 * Only c0mpute.com network operators (admin accounts) may run them; /help
 * lists them only for operators. Same API as `c0mpute op` and the MCP
 * network_* tools.
 */

export type OpCommand =
  | { action: "kick"; node: string; reason: string | null; cooldown_s?: number }
  | { action: "ban"; node: string; reason: string | null; duration?: string }
  | { action: "unban"; node: string }
  | { action: "bans"; all: boolean };

export const OPERATOR_HELP: [string, string][] = [
  ["/kick <node> [reason] [--cooldown 60]", "drop a node from the network now; it reconnects by itself after the cooldown (operators)"],
  ["/ban <node> [reason] [--for 7d]", "refuse a node network-wide until /unban or expiry: no connections, no jobs (operators)"],
  ["/unban <node>", "lift a node's ban or kick (operators)"],
  ["/bans [all]", "the ban list: who, why, when, until (operators)"],
];

const NODE = /^(?:[1-9A-HJ-NP-Za-km-z]{8}|12D3KooW[1-9A-HJ-NP-Za-km-z]{44,46})$/;

/** Parse `/kick …`, `/ban …`, `/unban …`, `/bans …`; null when it is none of them; a string is a usage error. */
export function parseOpCommand(text: string): OpCommand | string | null {
  const m = /^\/(kick|ban|unban|bans)(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!m) return null;
  const action = m[1]!.toLowerCase();
  const words = (m[2] ?? "").trim().split(/\s+/).filter(Boolean);
  if (action === "bans") return { action: "bans", all: words[0] === "all" || words[0] === "--all" };
  const usage = action === "kick" ? OPERATOR_HELP[0]![0] : action === "ban" ? OPERATOR_HELP[1]![0] : OPERATOR_HELP[2]![0];
  const node = words.shift();
  if (!node || !NODE.test(node)) return `usage: ${usage} (node: the 8-character id from c0mpute.com/nodes, or a peer id)`;
  if (action === "unban") return { action: "unban", node };
  let cooldown: number | undefined;
  let duration: string | undefined;
  const rest: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    if (action === "kick" && w === "--cooldown") {
      const n = Number(words[++i]);
      if (!Number.isFinite(n) || n < 1 || n > 3600) return "usage: --cooldown <1-3600 seconds>";
      cooldown = n;
    } else if (action === "ban" && (w === "--for" || w === "--duration")) {
      const d = words[++i];
      if (!d || !/^\d+[smhdw]?$/i.test(d)) return "usage: --for <30m|12h|7d|2w>";
      duration = d;
    } else rest.push(w);
  }
  const reason = rest.join(" ").trim() || null;
  if (action === "kick") return { action: "kick", node, reason, ...(cooldown !== undefined ? { cooldown_s: cooldown } : {}) };
  return { action: "ban", node, reason, ...(duration !== undefined ? { duration } : {}) };
}

/** The request each command makes. */
export function opRequest(c: OpCommand): { path: string; method: string; body?: unknown } {
  switch (c.action) {
    case "kick":
      return { path: "/api/v1/network/kick", method: "POST", body: { node: c.node, reason: c.reason, ...(c.cooldown_s ? { cooldown_s: c.cooldown_s } : {}) } };
    case "ban":
      return { path: "/api/v1/network/bans", method: "POST", body: { node: c.node, reason: c.reason, ...(c.duration ? { duration: c.duration } : {}) } };
    case "unban":
      return { path: "/api/v1/network/bans", method: "DELETE", body: { node: c.node } };
    case "bans":
      return { path: c.all ? "/api/v1/network/bans?all=1" : "/api/v1/network/bans", method: "GET" };
  }
}

type BanRow = { node?: string; kind?: string; reason?: string | null; by?: string; created_at?: string; expires_at?: string | null; state?: string };

export function banLine(b: BanRow): string {
  const until = b.expires_at ? `until ${b.expires_at}` : "until unbanned";
  const state = b.state && b.state !== "active" ? ` [${b.state}]` : "";
  return `${(b.node ?? "").padEnd(8)} ${(b.kind ?? "").padEnd(4)} ${b.reason || "-"}  by ${b.by ?? "?"} at ${b.created_at ?? "?"}  ${until}${state}`;
}

/** What to show for a successful answer. */
export function opResultText(c: OpCommand, body: Record<string, unknown> | null): string {
  const ban = (body?.ban ?? {}) as BanRow;
  switch (c.action) {
    case "kick":
      return `kicked ${ban.node ?? c.node}: every node drops it within ~30 s; it may reconnect after ${Number(body?.cooldown_s ?? 60)}s`;
    case "ban":
      return `banned: ${banLine(ban)}`;
    case "unban":
      return `unbanned ${c.node} (${Number(body?.lifted ?? 0)} lifted)`;
    case "bans": {
      const rows = (Array.isArray(body?.bans) ? body!.bans : []) as BanRow[];
      return rows.length ? rows.map(banLine).join("\n") : "no bans";
    }
  }
}
