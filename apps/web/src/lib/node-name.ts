// A node's public name on c0mpute.com/nodes. Shared by the fleet actions and
// the leaderboard; no server-only imports.

/**
 * A node's public name, the rule the node applies (capabilities.rs
 * `sanitize_node_name`): a handle (`profullstack`) or a DNS-style name
 * (`inference.vienna.profullstack.com`). `{host}` is expanded by the node to
 * its own hostname, so one command can name a whole fleet.
 */
export function cleanNodeName(raw: string): string | null {
  const n = raw.trim().replace(/\.$/, "").toLowerCase();
  if (n.includes("{host}")) {
    const probe = n.replaceAll("{host}", "h");
    return probe.length <= 96 && cleanNodeName(probe) ? n : null;
  }
  if (!n.includes(".")) return /^[a-z0-9_-]{1,32}$/.test(n) ? n : null;
  if (n.length > 96) return null;
  return n.split(".").every((l) => /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/.test(l)) ? n : null;
}

/** Who a node name belongs to: the last two labels of a DNS-style name, or a plain handle (capabilities.rs `node_group`). */
export function nodeGroup(name: string): string {
  const labels = name.split(".");
  return labels.length <= 2 ? name : labels.slice(-2).join(".");
}
