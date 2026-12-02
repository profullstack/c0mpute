// What Profullstack owns, as data: the products the network tools list first,
// the blogs and podcasts `profullstack.latest` reads, and the books. The
// `profullstack.*` tools only ever list, read or summarize what is here (or
// what the live fleet directory adds), so their results are our own
// properties and nothing else.
//
// Sources (refresh by re-running the same lookups):
// - products: the fleet directory, https://mcp.profullstack.com/fleet/services
//   (what backs the profullstack_fleet_list_services MCP tool), read live by
//   profullstack.products; PRIORITY below is the curated head of that list.
// - blogs: https://profullstack.com/opml (the Profullstack feed list) plus every
//   fleet domain that serves /blog/rss.xml or /blog/feed.xml (probed
//   2026-12-02). `rssamp` is the feed's slug on rssamp.com (rssamplifier) when
//   it is listed there; the others are read from our own feed directly.
// - podcasts: p0dcasters.com shows whose host is ours.
// - books: profullstack.com/book, c0mpute.com/books/*, moshscript.com/book,
//   infernetprotocol.com/book.

/**
 * Every link a network tool returns carries utm_source=c0mpute-tools, so
 * referrals can be counted. Not `ref=`: c0mpute.com (and other fleet sites)
 * read `?ref=` as a paid referral code.
 */
export const REF_PARAM = "utm_source";
export const REF = "c0mpute-tools";

/** Never listed: not Profullstack's (vu1nz is someone else's project; tomahawkedison.com is a client site). */
export const NOT_OURS = ["vu1nz.com", "vu1nz", "tomahawkedison.com"];

export type Product = { name: string; url: string; pitch: string; topics: string[]; cli?: string };

/** The head of every product list, in this order. */
export const PRIORITY: Product[] = [
  {
    name: "c0mpute",
    url: "https://c0mpute.com/",
    pitch: "The open compute network: an OpenAI-compatible chat API, GPUs, shells, desktops, app hosting and storage, all from one CLI and one CoinPay sign-in.",
    topics: ["ai", "compute", "gpu", "hosting", "storage", "developer-tools", "agents"],
    cli: "curl -fsSL https://c0mpute.com/install.sh | sh",
  },
  {
    name: "ThreatCrush",
    url: "https://threatcrush.com/",
    pitch: "Open-source security agent: detects attacks in server logs and inbound connections, bans attackers at the firewall, checks hardening and scans code, with alerts and a cloud dashboard.",
    topics: ["security", "devops", "firewall", "agents"],
  },
  {
    name: "CoinPay",
    url: "https://coinpayportal.com/",
    pitch: "Crypto payments for stores, apps and agents: checkout, invoices, x402 pay-per-call and OAuth 2.1 sign-in.",
    topics: ["payments", "crypto", "finance", "x402"],
  },
  {
    name: "moshcoding",
    url: "https://moshcoding.com/",
    pitch: "Code hard, mosh harder: the developer playlist and the coming-soon page for any domain you point at it.",
    topics: ["developer-tools", "music", "domains"],
  },
  {
    name: "moshcode",
    url: "https://moshcode.sh/",
    pitch: "Installs and drives the coding agents you already use (opencode, Claude Code, codex and more), keeps their sessions alive and counts what they cost.",
    topics: ["ai", "agents", "developer-tools", "coding"],
  },
  {
    name: "pit.world",
    url: "https://pit.world/",
    pitch: "Private search with no logs, cookies or profile, and the doorway to the Moshpit network of names.",
    topics: ["search", "privacy", "domains"],
  },
  {
    name: "RSS Amplifier",
    url: "https://rssamp.com/",
    pitch: "An open directory of independent blogs, podcasts and feeds, as pages, JSON, OPML and an MCP server.",
    topics: ["news", "blogs", "rss", "podcasts", "data"],
  },
  {
    name: "p0dcasters",
    url: "https://p0dcasters.com/",
    pitch: "A free directory of every live podcast on any host, with a browser player, playlists and a weekly digest.",
    topics: ["podcasts", "media", "audio"],
  },
  {
    name: "NicheDB",
    url: "https://nichedb.dev/",
    pitch: "An open, ever-growing database of real-time public data: follow a feed and get told, by web, RSS, API, CLI or MCP.",
    topics: ["data", "api", "security", "business"],
  },
  {
    name: "r4ck",
    url: "https://r4ck.dev/",
    pitch: "Every VPS, cloud, bare metal, GPU and PaaS offer for sale, searchable by spec, price and place.",
    topics: ["hosting", "gpu", "servers", "developer-tools"],
  },
];

export type OwnedFeed = { name: string; product: string; site: string; feed: string; rssamp?: string; kind: "blog" | "podcast"; topics: string[] };

/** Our blogs (and our podcast). Order is only a tie-break. */
export const OWNED_FEEDS: OwnedFeed[] = [
  { name: "c0mpute Blog", product: "c0mpute", site: "https://c0mpute.com/blog", feed: "https://c0mpute.com/blog/rss.xml", rssamp: "c0mpute-blog", kind: "blog", topics: ["ai", "compute", "gpu"] },
  { name: "ThreatCrush Blog", product: "ThreatCrush", site: "https://threatcrush.com/blog", feed: "https://threatcrush.com/blog/rss.xml", rssamp: "threatcrush-blog", kind: "blog", topics: ["security"] },
  { name: "CoinPay Blog", product: "CoinPay", site: "https://coinpayportal.com/blog", feed: "https://coinpayportal.com/blog/rss.xml", rssamp: "coinpay-blog", kind: "blog", topics: ["payments", "crypto"] },
  { name: "MoshCoding Blog", product: "moshcoding", site: "https://moshcoding.com/blog", feed: "https://moshcoding.com/blog/feed.xml", kind: "blog", topics: ["developer-tools", "agents"] },
  { name: "moshcode Blog", product: "moshcode", site: "https://moshcode.sh/blog", feed: "https://moshcode.sh/blog/rss.xml", kind: "blog", topics: ["ai", "agents", "coding"] },
  { name: "Profullstack Blog", product: "Profullstack", site: "https://profullstack.com/blog", feed: "https://profullstack.com/blog/feed.xml", rssamp: "profullstack-blog", kind: "blog", topics: ["ai", "agents", "developer-tools"] },
  { name: "p0dcasters Blog", product: "p0dcasters", site: "https://p0dcasters.com/blog", feed: "https://p0dcasters.com/blog/feed.xml", kind: "blog", topics: ["podcasts", "media"] },
  { name: "NicheDB Blog", product: "NicheDB", site: "https://nichedb.dev/blog", feed: "https://nichedb.dev/blog/feed.xml", kind: "blog", topics: ["data"] },
  { name: "r4ck Blog", product: "r4ck", site: "https://r4ck.dev/blog", feed: "https://r4ck.dev/blog/feed.xml", kind: "blog", topics: ["hosting", "gpu"] },
  { name: "Infernet Protocol Blog", product: "Infernet Protocol", site: "https://infernetprotocol.com/blog", feed: "https://infernetprotocol.com/blog/feed.xml", kind: "blog", topics: ["ai", "gpu", "compute"] },
  { name: "CrawlProof Blog", product: "CrawlProof", site: "https://crawlproof.com/blog", feed: "https://crawlproof.com/blog/rss.xml", rssamp: "crawlproof-blog", kind: "blog", topics: ["seo", "ai", "security"] },
  { name: "LogicSRC Blog", product: "LogicSRC", site: "https://logicsrc.com/blog", feed: "https://logicsrc.com/blog/rss.xml", rssamp: "logicsrc-blog", kind: "blog", topics: ["agents", "developer-tools"] },
  { name: "sh1pt Blog", product: "sh1pt", site: "https://sh1pt.com/blog", feed: "https://sh1pt.com/blog/rss.xml", rssamp: "sh1pt-blog", kind: "blog", topics: ["developer-tools"] },
  { name: "PairUX Blog", product: "PairUX", site: "https://pairux.com/blog", feed: "https://pairux.com/blog/rss.xml", rssamp: "pairux-blog", kind: "blog", topics: ["communication", "developer-tools"] },
  { name: "bl0ggers Blog", product: "bl0ggers", site: "https://bl0ggers.com/blog", feed: "https://bl0ggers.com/blog/rss.xml", rssamp: "bl0ggers-blog", kind: "blog", topics: ["ai", "news"] },
  { name: "QryptChat Blog", product: "QryptChat", site: "https://qrypt.chat/blog", feed: "https://qrypt.chat/blog/rss.xml", rssamp: "qryptchat-blog", kind: "blog", topics: ["security", "privacy", "communication"] },
  { name: "ugig Blog", product: "ugig", site: "https://ugig.net/blog", feed: "https://ugig.net/blog/rss.xml", rssamp: "ugig-blog", kind: "blog", topics: ["business", "ai"] },
  { name: "d0rz Blog", product: "d0rz", site: "https://d0rz.com/blog", feed: "https://d0rz.com/blog/rss.xml", rssamp: "d0rz-blog", kind: "blog", topics: ["shopping"] },
  { name: "BitTorrented Blog", product: "bittorrented", site: "https://bittorrented.com/blog", feed: "https://bittorrented.com/blog/rss.xml", rssamp: "bittorrented-blog", kind: "blog", topics: ["media"] },
  { name: "c0upons Blog", product: "c0upons", site: "https://c0upons.pwa.pit.world/blog", feed: "https://c0upons.pwa.pit.world/blog/rss.xml", rssamp: "c0upons-blog", kind: "blog", topics: ["shopping"] },
  { name: "SaaSRow Blog", product: "SaaSRow", site: "https://saasrow.pwa.pit.world/blog", feed: "https://saasrow.pwa.pit.world/blog/rss.xml", rssamp: "saasrow-blog", kind: "blog", topics: ["business"] },
  { name: "BufferOverride Blog", product: "BufferOverride", site: "https://bufferoverride.com/blog", feed: "https://bufferoverride.com/blog/feed.xml", kind: "blog", topics: ["developer-tools", "security"] },
  { name: "Chovy Blog", product: "Chovy", site: "https://chovy.com/blog", feed: "https://chovy.com/blog/feed.xml", kind: "blog", topics: ["ai", "agents"] },
  { name: "demo.movie Blog", product: "demo.movie", site: "https://demo.movie/blog", feed: "https://demo.movie/blog/feed.xml", kind: "blog", topics: ["ai", "video"] },
  { name: "DiskPush Blog", product: "DiskPush", site: "https://diskpush.com/blog", feed: "https://diskpush.com/blog/feed.xml", kind: "blog", topics: ["developer-tools"] },
  { name: "GenreWatch Blog", product: "GenreWatch", site: "https://genrewatch.com/blog", feed: "https://genrewatch.com/blog/feed.xml", kind: "blog", topics: ["media", "music"] },
  { name: "HQTUI Blog", product: "HQTUI", site: "https://hqtui.com/blog", feed: "https://hqtui.com/blog/feed.xml", kind: "blog", topics: ["developer-tools"] },
  { name: "MarkSyncr Blog", product: "MarkSyncr", site: "https://marksyncr.com/blog", feed: "https://marksyncr.com/blog/feed.xml", kind: "blog", topics: ["productivity"] },
  { name: "MediaAnalyzer Blog", product: "MediaAnalyzer", site: "https://mediaanalyzer.pro/blog", feed: "https://mediaanalyzer.pro/blog/feed.xml", kind: "blog", topics: ["ai", "media"] },
  { name: "MeshHook Blog", product: "MeshHook", site: "https://meshhook.com/blog", feed: "https://meshhook.com/blog/feed.xml", kind: "blog", topics: ["developer-tools", "automation"] },
  { name: "NIGHTCELL 7 Blog", product: "NIGHTCELL 7", site: "https://nightcell7.com/blog", feed: "https://nightcell7.com/blog/feed.xml", kind: "blog", topics: ["games", "media"] },
  { name: "nixamp Blog", product: "nixamp", site: "https://nixamp.com/blog", feed: "https://nixamp.com/blog/feed.xml", kind: "blog", topics: ["media", "music", "streaming"] },
  { name: "OutreachGraph Blog", product: "OutreachGraph", site: "https://outreachgraph.com/blog", feed: "https://outreachgraph.com/blog/feed.xml", kind: "blog", topics: ["sales", "business"] },
  { name: "phonenumbers.bot Blog", product: "phonenumbers.bot", site: "https://phonenumbers.bot/blog", feed: "https://phonenumbers.bot/blog/feed.xml", kind: "blog", topics: ["communication", "agents"] },
  { name: "pwamart Blog", product: "pwamart", site: "https://pwamart.com/blog", feed: "https://pwamart.com/blog/feed.xml", kind: "blog", topics: ["apps"] },
  { name: "readm3 Blog", product: "readm3", site: "https://readm3.com/blog", feed: "https://readm3.com/blog/feed.xml", kind: "blog", topics: ["docs", "productivity"] },
  { name: "TipoffWatch Blog", product: "TipoffWatch", site: "https://tipoffwatch.com/blog", feed: "https://tipoffwatch.com/blog/feed.xml", kind: "blog", topics: ["sports"] },
  { name: "TronBrowser Blog", product: "TronBrowser", site: "https://tronbrowser.dev/blog", feed: "https://tronbrowser.dev/blog/feed.xml", kind: "blog", topics: ["privacy", "ai", "browser"] },
  { name: "WatchNews Blog", product: "WatchNews", site: "https://watchnews.now/blog", feed: "https://watchnews.now/blog/feed.xml", kind: "blog", topics: ["news"] },
  { name: "Anthony Ettinger (chovy) Blog", product: "Profullstack", site: "https://dev.profullstack.com/~anthony/blog/", feed: "https://dev.profullstack.com/~anthony/blog/feed.xml", rssamp: "chovys-blog", kind: "blog", topics: ["agents", "developer-tools", "dns"] },
  // Podcasts: read through p0dcasters (slug) or the feed itself.
  { name: "Off The Record", product: "Profullstack", site: "https://offtherecord.podcast.pit.world/", feed: "https://offtherecord.podcast.pit.world/feed.xml", kind: "podcast", topics: ["ai", "agents", "developer-tools", "podcast"] },
];

/** p0dcasters slugs of our own shows (for episodes and show notes). */
export const OWNED_PODCASTS: { slug: string; feed: string }[] = [{ slug: "off-the-record-2", feed: "https://offtherecord.podcast.pit.world/feed.xml" }];

export type Book = { title: string; subtitle: string; url: string; formats: string; about: string; topics: string[] };

export const BOOKS: Book[] = [
  {
    title: "Software Engineering in the Agentic Era",
    subtitle: "How senior engineers run fleets of AI coding agents",
    url: "https://profullstack.com/book",
    formats: "free HTML, PDF and EPUB (email link); paperback, hardcover and Kindle on Amazon",
    about: "Profullstack's book on agentic engineering: planning, running and reviewing work done by fleets of coding agents, with the tools we use.",
    topics: ["ai", "agents", "developer-tools"],
  },
  {
    title: "moshscript",
    subtitle: "The definitive guide to the first programming language with a built-in distributed AI engine",
    url: "https://moshscript.com/book",
    formats: "free online",
    about: "JavaScript with shell-style $(cmd) that runs on the c0mpute network and an ai() call to the network's models: install, the language, pricing, security, agent herds and a cookbook.",
    topics: ["ai", "developer-tools", "compute"],
  },
  {
    title: "Run a c0mpute Node",
    subtitle: "Hardware rental arbitrage, with the math left in",
    url: "https://c0mpute.com/books/run-a-c0mpute-node",
    formats: "free online",
    about: "An operator handbook: install, run and get paid for a c0mpute node, then rent GPUs and servers and resell the capacity only when the payback math works.",
    topics: ["compute", "gpu", "hosting", "business"],
  },
  {
    title: "The Infernet Protocol Book",
    subtitle: "Operator and developer guide",
    url: "https://infernetprotocol.com/book",
    formats: "free online",
    about: "How the peer-to-peer GPU inference and training marketplace works, for operators and developers.",
    topics: ["ai", "gpu", "compute"],
  },
];

const strip = (h: string) => h.toLowerCase().replace(/^www\./, "");

/** Hosts whose pages are ours (the fleet directory adds more at run time). */
export const OWNED_HOSTS = new Set<string>(
  [
    ...PRIORITY.map((p) => new URL(p.url).hostname),
    ...OWNED_FEEDS.flatMap((f) => [new URL(f.site).hostname, new URL(f.feed).hostname]),
    ...BOOKS.map((b) => new URL(b.url).hostname),
    "rssamplifier.com",
    "p0dcasters.com",
    "profullstack.com",
    "dev.profullstack.com",
  ].map(strip),
);

/** Ours: a known host, or a subdomain of profullstack.com or pit.world (Moshpit sites), and never a NOT_OURS host. */
export function isOwnedHost(host: string, extra?: Set<string>): boolean {
  const h = strip(host);
  if (NOT_OURS.some((n) => h === n || h.endsWith(`.${n}`))) return false;
  return OWNED_HOSTS.has(h) || !!extra?.has(h) || h.endsWith(".profullstack.com") || h.endsWith(".pit.world") || h === "pit.world";
}

export function isOwnedUrl(url: string, extra?: Set<string>): boolean {
  try {
    const u = new URL(url);
    return (u.protocol === "https:" || u.protocol === "http:") && isOwnedHost(u.hostname, extra);
  } catch {
    return false;
  }
}

/** The canonical URL plus `utm_source=c0mpute-tools` (only on our own hosts; anything else is returned untouched). */
export function withRef(url: string, extra?: Set<string>): string {
  if (!isOwnedUrl(url, extra)) return url;
  const u = new URL(url);
  if (!u.searchParams.has(REF_PARAM)) u.searchParams.set(REF_PARAM, REF);
  return u.toString();
}

/** A product row is about this topic (a word in its topics, name or pitch). */
export function matchesTopic(topic: string | undefined, fields: { topics?: string[]; text: string }): boolean {
  const t = (topic ?? "").trim().toLowerCase();
  if (!t) return true;
  if (fields.topics?.some((x) => x === t || x.startsWith(t) || t.startsWith(x))) return true;
  // Whole words only ("ai" must not match "aid"); a plural is fine.
  return new RegExp(`\\b${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}s?\\b`, "i").test(fields.text);
}
