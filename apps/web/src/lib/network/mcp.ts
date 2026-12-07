// MCP tools for network operators: kick, ban, unban and list bans, the same
// actions as /api/v1/network/*, audit-logged as "mcp". Listed for everyone,
// refused for anyone who is not a network operator.

export type NetworkMcpDeps = {
  isOperator: () => Promise<boolean>;
  kick: (body: { node?: unknown; reason?: unknown; cooldown_s?: unknown }) => Promise<{ ok: boolean; error?: string; [k: string]: unknown }>;
  ban: (body: { node?: unknown; reason?: unknown; duration?: unknown }) => Promise<{ ok: boolean; error?: string; [k: string]: unknown }>;
  unban: (body: { node?: unknown }) => Promise<{ ok: boolean; error?: string; [k: string]: unknown }>;
  bans: (all: boolean) => Promise<{ ok: boolean; error?: string; [k: string]: unknown }>;
};

const node = { type: "string", description: "The 8-character node id from c0mpute.com/nodes, or a full peer id (12D3KooW...)" };
const reason = { type: "string", description: "Why (audit log and ban list)" };

export const NETWORK_TOOLS = [
  {
    name: "network_kick",
    description:
      "Network operators only (c0mpute.com admins). Kick a node off the c0mpute network, IRC style: every node drops it within ~30 s and refuses it for cooldown_s (default 60), then it reconnects by itself and re-registers (capability ad, DM key). Audit-logged.",
    inputSchema: { type: "object", properties: { node, reason, cooldown_s: { type: "number", description: "Seconds before it may reconnect (1-3600, default 60)" } }, required: ["node"] },
    annotations: { title: "Kick a node", readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  {
    name: "network_ban",
    description:
      "Network operators only. Ban a node from the c0mpute network: every node closes and refuses its connections, gateways ignore its bids (no job awards) and c0mpute.com/nodes marks it banned, until network_unban or the duration runs out (30m, 12h, 7d, 2w; none = until unbanned). Audit-logged.",
    inputSchema: { type: "object", properties: { node, reason, duration: { type: "string", description: "30m, 12h, 7d, 2w; leave out for until unbanned" } }, required: ["node"] },
    annotations: { title: "Ban a node", readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  {
    name: "network_unban",
    description: "Network operators only. Lift every live ban and kick on a node. Audit-logged.",
    inputSchema: { type: "object", properties: { node }, required: ["node"] },
    annotations: { title: "Unban a node", readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: "network_bans",
    description: "Network operators only. The network ban list: node, kind (ban or kick), reason, who, when, expiry. all: true includes lifted and expired entries.",
    inputSchema: { type: "object", properties: { all: { type: "boolean" } } },
    annotations: { title: "Network bans", readOnlyHint: true, openWorldHint: false },
  },
] as const;

export const NETWORK_TOOL_NAMES = new Set<string>(NETWORK_TOOLS.map((t) => t.name));

export async function networkTool(name: string, args: Record<string, unknown>, deps: NetworkMcpDeps): Promise<{ text: string; isError?: boolean }> {
  if (!(await deps.isOperator())) return { text: "network operators only (c0mpute.com admin accounts)", isError: true };
  const r =
    name === "network_kick"
      ? await deps.kick({ node: args.node, reason: args.reason, cooldown_s: args.cooldown_s })
      : name === "network_ban"
        ? await deps.ban({ node: args.node, reason: args.reason, duration: args.duration })
        : name === "network_unban"
          ? await deps.unban({ node: args.node })
          : await deps.bans(args.all === true);
  if (!r.ok) return { text: r.error ?? "failed", isError: true };
  const { ok: _ok, ...rest } = r;
  void _ok;
  return { text: JSON.stringify(rest) };
}
