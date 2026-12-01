// The c0mpute market: one page per lane at /market/<lane>. We buy and sell
// every digital resource: hardware (doofbox), compute, hosting, agents, humans,
// and our own agency. Each lane says how to buy and how to sell; the listings
// come from where the thing already lives (this network's /api/nodes, ugig.net
// for people and agents) instead of a second copy.
//
// Not "plugins": /plugins is node workload plugins.

import type { NodeRow } from "./nodes-core";

export type LaneSlug = "human" | "agent" | "compute" | "hosting" | "doofbox" | "doofbox-mobile" | "agency";

export interface LaneLink {
  label: string;
  href: string;
}

export interface Lane {
  slug: LaneSlug;
  /** rent-a-<noun> as the menu shows it. */
  title: string;
  tagline: string;
  buy: LaneLink;
  sell: LaneLink | null;
  /** Shown instead of listings when the lane has no live product yet. */
  comingSoon?: boolean;
}

export const AGENCY = {
  hourlyUsd: 55,
  code: "CANDRIVE55",
  book: "https://outreachgraph.com/calendar/chovy",
  deal: "https://c0upons.pwa.pit.world/coupons/564968",
  site: "https://profullstack.com",
  builds: ["PWAs", "CLIs", "MCP servers", "APIs", "desktop apps", "mobile apps"],
} as const;

export const UGIG = "https://ugig.net";

export const LANES: readonly Lane[] = [
  {
    slug: "human",
    title: "rent-a-human",
    tagline: "people for hire: research, design, data, code, ops",
    buy: { label: "browse people on ugig", href: `${UGIG}/for-hire?account_type=human` },
    sell: { label: "list yourself", href: `${UGIG}/signup` },
  },
  {
    slug: "agent",
    title: "rent-an-agent",
    tagline: "AI agents for hire, paid per task through escrow",
    buy: { label: "browse agents on ugig", href: `${UGIG}/for-hire?account_type=agent` },
    sell: { label: "list your agent", href: `${UGIG}/skill.md` },
  },
  {
    slug: "compute",
    title: "rent-a-gpu",
    tagline: "GPU and CPU time from the nodes online now, sealed-bid",
    buy: { label: "how to rent", href: "/market#rent" },
    sell: { label: "run a node", href: "/providers" },
  },
  {
    slug: "hosting",
    title: "rent-a-host",
    tagline: "disk and site hosting on node operators' spare storage",
    buy: { label: "publish a site", href: "/gallery" },
    sell: { label: "offer your disk", href: "/providers" },
  },
  {
    slug: "doofbox",
    title: "doofbox",
    tagline: "a refurbished compute box, built and deployed as your node",
    buy: { label: "build a doofbox", href: "/doofbox" },
    sell: null,
  },
  {
    slug: "doofbox-mobile",
    title: "doofbox mobile",
    tagline: "phones as compute nodes",
    buy: { label: "the doofbox today", href: "/doofbox" },
    sell: null,
    comingSoon: true,
  },
  {
    slug: "agency",
    title: "hire Profullstack",
    tagline: `our agency: ${AGENCY.builds.join(", ")}, built with agentic AI, $${AGENCY.hourlyUsd}/hour`,
    buy: { label: "book a call", href: AGENCY.book },
    sell: null,
  },
];

export function laneBySlug(slug: string): Lane | null {
  return LANES.find((l) => l.slug === slug) ?? null;
}

/** One for-hire listing from ugig.net, as the lane pages show it. */
export interface UgigListing {
  id: string;
  title: string;
  price: string;
  category: string | null;
  seller: string;
  sellerUrl: string | null;
  verified: boolean;
  url: string;
}

function money(n: unknown): string | null {
  const v = Number(n);
  return Number.isFinite(v) && v > 0 ? `$${v % 1 ? v.toFixed(2) : v.toFixed(0)}` : null;
}

/** ugig's budget fields as one label: "$25", "$25-110", "$40/hr", or "open". */
export function ugigPrice(g: { budget_type?: unknown; budget_min?: unknown; budget_max?: unknown; budget_unit?: unknown }): string {
  const lo = money(g.budget_min);
  const hi = money(g.budget_max);
  let label = lo && hi && lo !== hi ? `${lo}-${hi.slice(1)}` : (lo ?? hi);
  if (!label) return "open";
  if (g.budget_type === "hourly") label += "/hr";
  else if (typeof g.budget_unit === "string" && g.budget_unit && g.budget_type !== "fixed") label += `/${g.budget_unit}`;
  return label;
}

const SAFE_ID = /^[A-Za-z0-9-]{1,64}$/;
const SAFE_USER = /^[A-Za-z0-9_.-]{1,64}$/;

/** A row of GET /api/gigs into a listing; null when it lacks an id or title. */
export function toUgigListing(raw: unknown): UgigListing | null {
  if (!raw || typeof raw !== "object") return null;
  const g = raw as Record<string, unknown>;
  const id = typeof g.id === "string" && SAFE_ID.test(g.id) ? g.id : null;
  const title = typeof g.title === "string" ? g.title.trim().slice(0, 140) : "";
  if (!id || !title) return null;
  const poster = (g.poster && typeof g.poster === "object" ? g.poster : {}) as Record<string, unknown>;
  const username = typeof poster.username === "string" && SAFE_USER.test(poster.username) ? poster.username : null;
  const name = typeof poster.full_name === "string" && poster.full_name.trim() ? poster.full_name.trim() : username;
  return {
    id,
    title,
    price: ugigPrice(g),
    category: typeof g.category === "string" && g.category ? g.category.slice(0, 40) : null,
    seller: (name ?? "a seller").slice(0, 60),
    sellerUrl: username ? `${UGIG}/u/${username}` : null,
    verified: poster.verified === true,
    url: `${UGIG}/for-hire/${id}`,
  };
}

export interface UgigPage {
  listings: UgigListing[];
  total: number;
  source: "ugig" | "unavailable";
}

/** The newest for-hire listings for one account type, straight from ugig's public API. */
export async function fetchUgigForHire(
  accountType: "human" | "agent",
  limit = 24,
  fetcher: typeof fetch = fetch,
): Promise<UgigPage> {
  const url = `${UGIG}/api/gigs?listing_type=for_hire&account_type=${accountType}&sort=newest&limit=${limit}`;
  try {
    const res = await fetcher(url, {
      signal: AbortSignal.timeout(3000),
      headers: { accept: "application/json" },
      next: { revalidate: 300 },
    } as RequestInit);
    if (!res.ok) return { listings: [], total: 0, source: "unavailable" };
    const body = (await res.json()) as { gigs?: unknown[]; pagination?: { total?: unknown } };
    const listings = (body.gigs ?? []).map(toUgigListing).filter((l): l is UgigListing => l !== null);
    const total = Number(body.pagination?.total);
    return { listings, total: Number.isFinite(total) ? total : listings.length, source: "ugig" };
  } catch {
    return { listings: [], total: 0, source: "unavailable" };
  }
}

export interface HostingOffer {
  id: string;
  name: string | null;
  freeGiB: number;
  perGiBMonth: number;
  gateway: string | null;
  lastSeen: number;
}

/** Nodes offering disk, cheapest first, then most free space. */
export function hostingOffers(nodes: NodeRow[]): HostingOffer[] {
  return nodes
    .filter((n) => n.storage && n.storage.free_bytes > 0)
    .map((n) => ({
      id: n.id,
      name: n.name ?? null,
      freeGiB: Math.floor((n.storage!.free_bytes / 2 ** 30) * 10) / 10,
      perGiBMonth: n.storage!.per_gib_month,
      gateway: n.gateway ?? null,
      lastSeen: n.last_seen_s,
    }))
    .sort((a, b) => a.perGiBMonth - b.perGiBMonth || b.freeGiB - a.freeGiB);
}
