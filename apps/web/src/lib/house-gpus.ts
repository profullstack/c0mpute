// The GPUs c0mpute itself rents and runs on the network, for the /nodes board.
//
// A node's advert says only `gpu:nvidia`, never the card (a model string
// fingerprints an operator's machine, so the board does not ask for it). These
// are our own cards, so we name them. They are also rented on demand: an idle
// card is stopped and drops off the aggregator's online list, and the board
// would then show no sign that it exists. Listing them here keeps them visible
// as "on demand" while they are stopped.
import type { NodeRow } from "./nodes-core";

export interface HouseGpu {
  /** The node's short peer id, as on the board. */
  id: string;
  /** The name shown while the node is stopped and sends no advert. */
  name: string;
  card: string;
  vram_gb: number;
}

export const HOUSE_GPUS: HouseGpu[] = [
  { id: "sdNT3kCN", name: "rtx3060.vast.profullstack.com", card: "NVIDIA GeForce RTX 3060", vram_gb: 12 },
  { id: "kZUf2hTU", name: "p4000.vast.profullstack.com", card: "NVIDIA Quadro P4000", vram_gb: 8 },
];

export function isGpu(n: Pick<NodeRow, "class">): boolean {
  return n.class.startsWith("gpu");
}

/** "NVIDIA GeForce RTX 3060 · 12 GB" for one of our cards, null for anyone else's node. */
export function cardLabel(id: string, house: HouseGpu[] = HOUSE_GPUS): string | null {
  const g = house.find((h) => h.id === id);
  return g ? `${g.card} · ${g.vram_gb} GB` : null;
}

/** The board's order with GPU nodes moved to the top; order within each group is kept. */
export function gpuFirst(nodes: NodeRow[]): NodeRow[] {
  return [...nodes.filter(isGpu), ...nodes.filter((n) => !isGpu(n))];
}

export interface GpuRow {
  id: string;
  name: string | null;
  /** Card model and memory, known only for our own cards. */
  card: string | null;
  /** The advert row when the node is online; null for one of our cards that is stopped. */
  node: NodeRow | null;
}

/**
 * Every GPU the board can speak for: each GPU-class node online now, busiest
 * first, then our own rented cards that are stopped right now.
 */
export function gpuRows(nodes: NodeRow[], house: HouseGpu[] = HOUSE_GPUS): GpuRow[] {
  const online = nodes
    .filter(isGpu)
    .sort((a, b) => (b.jobs_24h?.jobs ?? 0) - (a.jobs_24h?.jobs ?? 0))
    .map((n) => ({ id: n.id, name: n.name ?? null, card: cardLabel(n.id, house), node: n }));
  const seen = new Set(nodes.map((n) => n.id));
  const stopped = house
    .filter((h) => !seen.has(h.id))
    .map((h) => ({ id: h.id, name: h.name, card: `${h.card} · ${h.vram_gb} GB`, node: null }));
  return [...online, ...stopped];
}
