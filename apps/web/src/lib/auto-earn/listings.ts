// What a node's Auto Earn report says it has on sale outside c0mpute. The
// report is the node's own JSON, so every field is checked before it is used.

export type NodeState = { offers?: unknown };
export type Listing = { node: string; market: string; resource: string; ask_micros: number; since: number };
type Reported = { node: string; stale: boolean; state?: NodeState | null };

/**
 * Real offers of nodes that still report: on sale, or `sold` (a buyer is using it now).
 * Practice (shadow) offers and stale nodes are left out.
 */
export function listings(nodes: Reported[]): { selling: Listing[]; rented: number } {
  const selling: Listing[] = [];
  let rented = 0;
  for (const n of nodes) {
    if (n.stale || !n.state) continue;
    if (!Array.isArray(n.state.offers)) continue;
    for (const o of n.state.offers as Record<string, unknown>[]) {
      if (!o || o.shadow !== false || typeof o.market !== "string") continue;
      if (o.state === "sold") rented++;
      if (o.state !== "for_sale") continue;
      selling.push({ node: n.node, market: o.market, resource: String(o.resource ?? ""), ask_micros: Number(o.ask_micros) || 0, since: Number(o.since) || 0 });
    }
  }
  return { selling, rented };
}
