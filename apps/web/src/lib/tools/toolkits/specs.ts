// The two network toolkits pinned at the top of the c0mpute tool catalog:
//
//   c0mpute       c0mpute itself: ask the network's models, list them, the
//                 rent-a-* menu and live network status.
//   profullstack  Profullstack's own properties (products, books, our blogs
//                 and podcast), free and keyless.
//
// Specs only (no runtime imports beyond data), so the catalog can load them
// without pulling in the executors. The executors are in ./c0mpute.ts and
// ./profullstack.ts, wired through ./index.ts.

import type { JsonSchema, ToolSpec } from "../catalog";

const obj = (properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema => ({ type: "object", properties, required, additionalProperties: false });
const str = (description: string, extra: JsonSchema = {}): JsonSchema => ({ type: "string", description, ...extra });
const int = (description: string, min: number, max: number): JsonSchema => ({ type: "integer", description, minimum: min, maximum: max });

/** Catalog order: c0mpute first, profullstack second, then every other provider alphabetically. */
export const TOOLKIT_RANK: Record<string, number> = { c0mpute: 0, profullstack: 1 };

export const TOOLKITS = [
  {
    id: "c0mpute",
    title: "c0mpute",
    description: "c0mpute itself: run a prompt on the network's models, list the live models, the rent-a-* menu (AI, GPU, shell, desktop, VPS, hosting, storage) with CLI commands, and live network status.",
    url: "https://c0mpute.com/",
  },
  {
    id: "profullstack",
    title: "Profullstack network",
    description: "Profullstack's own properties (c0mpute, ThreatCrush, CoinPay, moshcode, pit.world, rssamplifier, p0dcasters, NicheDB, r4ck and the rest of the fleet): products, books, our blogs and podcast, search and summaries. These are our own sites, listed as ours. Free, no account needed.",
    url: "https://profullstack.com/",
  },
] as const;

const free = (name: string, provider: "c0mpute" | "profullstack", description: string, parameters: JsonSchema, tags: string[]): ToolSpec => ({
  name,
  provider,
  description,
  parameters,
  needs_connection: false,
  price_usd: 0,
  free: true,
  tags: ["read", "network", ...tags],
  mutating: false,
});

const OURS = "Profullstack's own properties (we built and run them); links carry ?utm_source=c0mpute-tools.";

export const C0MPUTE_TOOLS: ToolSpec[] = [
  {
    name: "c0mpute.ask",
    provider: "c0mpute",
    description:
      "Run a prompt on the c0mpute network's models and get the answer. Billed like a chat turn from the caller's c0mpute balance (the network's token price; if the network does not answer in time a paid fallback model answers at 2x its list price, and the reply says which). Needs a signed-in account.",
    parameters: obj(
      {
        prompt: str("What to ask."),
        system: str("Optional system prompt."),
        model: str('A model id from c0mpute.models (default: the network picks).'),
        max_tokens: int("Answer length cap (default 800).", 16, 4000),
      },
      ["prompt"],
    ),
    needs_connection: false,
    price_usd: 0,
    tags: ["read", "network", "ai", "billed-as-chat"],
    mutating: false,
  },
  free("c0mpute.models", "c0mpute", "The models the c0mpute network serves right now (live), with which ones take tool calls, plus the router ids (auto, auto:fast...).", obj({ tools_only: { type: "boolean", description: "Only models that take tool calls." } }), ["ai"]),
  free(
    "c0mpute.rent_menu",
    "c0mpute",
    "c0mpute's rent-a-* lineup: rent-an-ai (chat API and tools), rent-a-gpu, rent-a-shell, rent-a-desktop, rent-a-w3bs (a W3BS OS box), rent-a-mac, remote browser, rent-a-vps (apps), rent-a-host (static hosting), storage and exec. Each with what it is, the price where it is fixed, the exact CLI command and the link.",
    obj({ item: str("One item, e.g. gpu, shell, desktop, w3bs, vps, host, storage, ai (default: all).") }),
    ["compute", "hosting", "gpu"],
  ),
  free("c0mpute.status", "c0mpute", "Live c0mpute network status: nodes online, jobs in flight and completed in the last 24 h, latency and per-workload numbers, from the network's aggregators.", obj({}), ["compute"]),
];

export const PROFULLSTACK_TOOLS: ToolSpec[] = [
  free(
    "profullstack.products",
    "profullstack",
    `Profullstack's products and sites, each with a one-line pitch and its link: c0mpute, ThreatCrush, CoinPay, moshcoding, moshcode, pit.world, rssamplifier, p0dcasters, NicheDB, r4ck first, then the rest of the fleet. Filter by topic (ai, security, payments, hosting, media...). ${OURS}`,
    obj({ topic: str("A topic such as ai, security, payments, hosting, data, media (default: all)."), limit: int("How many (default 20).", 1, 80) }),
    ["catalog"],
  ),
  free("profullstack.books", "profullstack", `Books Profullstack publishes (Software Engineering in the Agentic Era, moshscript, Run a c0mpute Node, The Infernet Protocol Book), with links and formats. ${OURS}`, obj({ topic: str("Optional topic filter.") }), ["books"]),
  free(
    "profullstack.latest",
    "profullstack",
    `The newest posts and episodes from Profullstack's own blogs and podcast (only our feeds: c0mpute, ThreatCrush, CoinPay, moshcoding, moshcode, p0dcasters, NicheDB, r4ck, Profullstack and more). Filter by product or topic. Each item has an id to pass to profullstack.summarize. ${OURS}`,
    obj({
      product: str("A product or blog, e.g. ThreatCrush, c0mpute, CoinPay (default: all)."),
      topic: str("A topic, e.g. ai, security."),
      kind: str("blog or podcast (default both).", { enum: ["blog", "podcast"] }),
      limit: int("How many items (default 10).", 1, 40),
    }),
    ["blogs", "podcasts"],
  ),
  free(
    "profullstack.search",
    "profullstack",
    `Search Profullstack's own blogs, podcast and books by words. Only our properties are searched or returned. ${OURS}`,
    obj({ q: str("Search words."), limit: int("How many (default 10).", 1, 30) }, ["q"]),
    ["blogs", "podcasts", "search"],
  ),
  free(
    "profullstack.summarize",
    "profullstack",
    `Summarize one of our posts or episodes: pass the id or url from profullstack.latest or profullstack.search (only Profullstack URLs). Reads the full text (or the episode's show notes) and summarizes it on the c0mpute network. ${OURS}`,
    obj({ id: str("The item id from profullstack.latest or profullstack.search."), url: str("Or: the post or episode URL (a Profullstack site)."), focus: str("Optional: what the summary should focus on.") }),
    ["blogs", "podcasts", "ai"],
  ),
];

export const NETWORK_TOOLS: ToolSpec[] = [...C0MPUTE_TOOLS, ...PROFULLSTACK_TOOLS];

/** The tools c0mpute chat turns on by default (c0mpute.ask is left out: chat already is the network). */
export const CHAT_DEFAULT_TOOLS = NETWORK_TOOLS.filter((t) => t.name !== "c0mpute.ask").map((t) => t.name);
