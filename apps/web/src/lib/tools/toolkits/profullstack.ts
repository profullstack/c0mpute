// Executors for the `profullstack` toolkit (specs in ./specs.ts): our
// products, books, blogs and podcast, and summaries of them. Everything
// returned is a Profullstack property (owned.ts decides what is ours), every
// link carries ?utm_source=c0mpute-tools, and reads are cached briefly so the tools
// stay fast and light on our own sites.

import { createHash } from "node:crypto";
import { ToolError, type ExecCtx } from "../executors";
import { safeFetch, ToolNetError } from "../net";
import { BOOKS, isOwnedUrl, matchesTopic, NOT_OURS, OWNED_FEEDS, OWNED_PODCASTS, PRIORITY, REF, REF_PARAM, withRef, type OwnedFeed } from "./owned";

type Args = Record<string, unknown>;

// ── small helpers ───────────────────────────────────────────────────────
const CACHE = new Map<string, { at: number; v: unknown }>();
const FEED_TTL_MS = 10 * 60_000;
const FLEET_TTL_MS = 60 * 60_000;

/** Tests: start from an empty cache. */
export function clearNetworkCache() {
  CACHE.clear();
}

async function cached<T>(key: string, ttl: number, fn: () => Promise<T>): Promise<T> {
  const hit = CACHE.get(key);
  if (hit && Date.now() - hit.at < ttl) return hit.v as T;
  const v = await fn();
  CACHE.set(key, { at: Date.now(), v });
  if (CACHE.size > 500) CACHE.delete(CACHE.keys().next().value as string);
  return v;
}

async function getText(ctx: ExecCtx, url: string, timeoutMs = 8000, maxBytes = 1024 * 1024): Promise<string> {
  try {
    const r = await safeFetch(url, { headers: { accept: "application/json, application/rss+xml, application/atom+xml, text/xml, */*" } }, { ...ctx.net, trusted: true, signal: ctx.signal, timeoutMs, maxBytes });
    if (r.status >= 400) throw new ToolError(`${new URL(url).host} answered HTTP ${r.status}`, 502, "upstream");
    return r.text;
  } catch (e) {
    if (e instanceof ToolNetError) throw new ToolError(e.message, 502, "upstream");
    throw e;
  }
}
async function getJson<T = Record<string, unknown>>(ctx: ExecCtx, url: string, timeoutMs = 8000): Promise<T> {
  const t = await getText(ctx, url, timeoutMs);
  try {
    return JSON.parse(t) as T;
  } catch {
    throw new ToolError(`${new URL(url).host} returned something that is not JSON`, 502, "upstream");
  }
}

const ENT: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'", "#x27": "'" };
export const decode = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    const k = e.toLowerCase();
    if (ENT[k]) return ENT[k];
    if (k.startsWith("#x")) return String.fromCodePoint(parseInt(k.slice(2), 16) || 32);
    if (k.startsWith("#")) return String.fromCodePoint(Number(k.slice(1)) || 32);
    return m;
  });
const plain = (s: string) =>
  decode(s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/<[^>]+>/g, " "))
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
const str = (v: unknown, max = 200) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);
const num = (v: unknown, def: number, min: number, max: number) => (typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.floor(v))) : def);
const hostOf = (u: string) => {
  try {
    return new URL(u).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
};

// ── feeds ───────────────────────────────────────────────────────────────
export type FeedItem = { id: string; title: string; url: string; summary: string; published_at: string | null; source: string; product: string; kind: "blog" | "podcast" };

const feedKey = (f: OwnedFeed) => f.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const itemId = (f: OwnedFeed, url: string) => `${feedKey(f)}:${createHash("sha256").update(url).digest("base64url").slice(0, 10)}`;
const isoOf = (v: unknown): string | null => {
  if (typeof v === "number") return new Date(v < 1e12 ? v * 1000 : v).toISOString();
  if (typeof v !== "string" || !v.trim()) return null;
  const t = Date.parse(v.trim());
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};

/** RSS 2.0 or Atom items: enough of a parser for our own feeds. */
export function parseFeed(xml: string): { title: string; url: string; summary: string; published: string | null }[] {
  const out: { title: string; url: string; summary: string; published: string | null }[] = [];
  const blocks = xml.match(/<(item|entry)[\s>][\s\S]*?<\/\1>/g) ?? [];
  const tag = (b: string, names: string[]) => {
    for (const n of names) {
      const m = b.match(new RegExp(`<${n}(?:\\s[^>]*)?>([\\s\\S]*?)</${n}>`, "i"));
      if (m) return m[1];
    }
    return "";
  };
  for (const b of blocks.slice(0, 100)) {
    let url = plain(tag(b, ["link"]));
    if (!/^https?:\/\//.test(url)) {
      const alt = b.match(/<link[^>]*rel=["']alternate["'][^>]*href=["']([^"']+)["']/i) ?? b.match(/<link[^>]*href=["']([^"']+)["']/i);
      url = alt ? decode(alt[1]) : plain(tag(b, ["guid", "id"]));
    }
    if (!/^https?:\/\//.test(url)) continue;
    out.push({ title: plain(tag(b, ["title"])) || url, url, summary: cut(plain(tag(b, ["description", "summary", "itunes:summary", "content:encoded", "content"])), 400), published: isoOf(plain(tag(b, ["pubDate", "published", "updated", "dc:date"]))) });
  }
  return out;
}

async function readFeed(ctx: ExecCtx, f: OwnedFeed): Promise<FeedItem[]> {
  return cached(`feed:${f.feed}`, FEED_TTL_MS, async () => {
    let rows: { title: string; url: string; summary: string; published: string | null }[] = [];
    const pod = f.kind === "podcast" ? OWNED_PODCASTS.find((p) => p.feed === f.feed) : undefined;
    if (pod) {
      try {
        const d = await getJson<{ episodes?: Record<string, unknown>[] }>(ctx, `https://p0dcasters.com/api/episodes/${encodeURIComponent(pod.slug)}`, 10_000);
        rows = (d.episodes ?? []).map((e) => ({ title: String(e.title ?? ""), url: String(e.link ?? e.audio ?? ""), summary: cut(plain(String(e.description ?? "")), 400), published: isoOf(e.pubdate) }));
      } catch {
        rows = [];
      }
    } else if (f.rssamp) {
      try {
        const d = await getJson<{ items?: Record<string, unknown>[] }>(ctx, `https://rssamp.com/api/feeds/${encodeURIComponent(f.rssamp)}`);
        rows = (d.items ?? []).map((i) => ({ title: plain(String(i.title ?? "")), url: String(i.url ?? i.guid ?? ""), summary: cut(plain(String(i.summary ?? "")), 400), published: isoOf(i.publishedAt) }));
      } catch {
        rows = [];
      }
    }
    if (!rows.length) rows = parseFeed(await getText(ctx, f.feed));
    return rows
      .filter((r) => /^https?:\/\//.test(r.url) && isOwnedUrl(r.url))
      .map((r) => ({ id: itemId(f, r.url), title: r.title, url: r.url, summary: r.summary, published_at: r.published, source: f.name, product: f.product, kind: f.kind }));
  });
}

/** Read several feeds at once, at most `width` at a time; a feed that fails is skipped. */
async function readFeeds(ctx: ExecCtx, feeds: OwnedFeed[], width = 8): Promise<{ items: FeedItem[]; failed: string[] }> {
  const items: FeedItem[] = [];
  const failed: string[] = [];
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(width, feeds.length) }, async () => {
      while (i < feeds.length) {
        const f = feeds[i++];
        try {
          items.push(...(await readFeed(ctx, f)));
        } catch {
          failed.push(f.name);
        }
      }
    }),
  );
  return { items, failed };
}

const byDate = (a: FeedItem, b: FeedItem) => String(b.published_at ?? "").localeCompare(String(a.published_at ?? ""));
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");

/** The owned feeds for a product name / topic / kind filter. */
export function selectFeeds(o: { product?: string; topic?: string; kind?: string }): OwnedFeed[] {
  const p = o.product ? norm(o.product.replace(/\b(blog|podcast)\b/gi, "")) : "";
  return OWNED_FEEDS.filter(
    (f) =>
      (!o.kind || f.kind === o.kind) &&
      (!p || norm(f.product).includes(p) || norm(f.name).includes(p) || p.includes(norm(f.product)) || hostOf(f.site).replace(/\./g, "").includes(p)) &&
      matchesTopic(o.topic, { topics: f.topics, text: `${f.name} ${f.product}` }),
  );
}

const shown = (i: FeedItem) => ({ ...i, url: withRef(i.url) });

// ── fleet directory ─────────────────────────────────────────────────────
type FleetService = { domain: string; name: string; category: string; url: string; description: string };

async function fleet(ctx: ExecCtx): Promise<FleetService[]> {
  return cached("fleet", FLEET_TTL_MS, async () => {
    const d = await getJson<{ services?: Record<string, unknown>[] }>(ctx, "https://mcp.profullstack.com/fleet/services", 8000);
    return (d.services ?? [])
      .map((s) => ({ domain: String(s.domain ?? ""), name: decode(String(s.name ?? "")), category: String(s.category ?? ""), url: String(s.url ?? ""), description: decode(String(s.description ?? "")) }))
      .filter((s) => s.domain && /^https:\/\//.test(s.url) && !NOT_OURS.some((n) => s.domain === n || s.domain.endsWith(`.${n}`) || s.url.includes(n)));
  });
}

// ── executors ───────────────────────────────────────────────────────────
export const PROFULLSTACK_EXECUTORS: Record<string, (a: Args, ctx: ExecCtx) => Promise<unknown>> = {
  async "profullstack.products"(a, ctx) {
    const topic = str(a.topic, 40)?.toLowerCase();
    const limit = num(a.limit, 20, 1, 80);
    const head = PRIORITY.filter((p) => matchesTopic(topic, { topics: p.topics, text: `${p.name} ${p.pitch}` })).map((p) => ({ name: p.name, pitch: p.pitch, url: withRef(p.url), topics: p.topics, featured: true, ...(p.cli ? { install: p.cli } : {}) }));
    const seen = new Set(PRIORITY.map((p) => hostOf(p.url)));
    let rest: { name: string; pitch: string; url: string; topics: string[]; featured: boolean }[] = [];
    let note: string | undefined;
    try {
      const all = await fleet(ctx);
      const fleetHosts = new Set(all.map((s) => hostOf(s.url)));
      rest = all
        .filter((s) => !seen.has(hostOf(s.url)) && matchesTopic(topic, { topics: [s.category], text: `${s.name} ${s.category} ${s.description}` }))
        .map((s) => ({ name: s.name, pitch: cut(s.description, 200), url: withRef(s.url, fleetHosts), topics: [s.category], featured: false }));
    } catch {
      note = "the full fleet directory did not answer; only the featured products are listed";
    }
    const rows = [...head, ...rest].slice(0, limit);
    return {
      owner: "Profullstack, Inc. (these are our own products)",
      topic: topic ?? null,
      count: rows.length,
      products: rows,
      more: withRef("https://profullstack.com/"),
      ...(note ? { note } : {}),
    };
  },
  async "profullstack.books"(a) {
    const topic = str(a.topic, 40)?.toLowerCase();
    const rows = BOOKS.filter((b) => matchesTopic(topic, { topics: b.topics, text: `${b.title} ${b.subtitle} ${b.about}` }));
    return { owner: "Profullstack, Inc. (our own books)", books: (rows.length ? rows : BOOKS).map((b) => ({ ...b, url: withRef(b.url) })) };
  },
  async "profullstack.latest"(a, ctx) {
    const kind = a.kind === "blog" || a.kind === "podcast" ? a.kind : undefined;
    const product = str(a.product, 60);
    const topic = str(a.topic, 40);
    const limit = num(a.limit, 10, 1, 40);
    let feeds = selectFeeds({ product, topic, kind });
    let note: string | undefined;
    if (!feeds.length) {
      note = `no blog of ours matches ${[product && `product "${product}"`, topic && `topic "${topic}"`].filter(Boolean).join(" and ")}; showing the newest across all our blogs`;
      feeds = selectFeeds({ kind });
    }
    const { items, failed } = await readFeeds(ctx, feeds);
    if (!items.length && failed.length) throw new ToolError(`none of our feeds answered just now (${failed.slice(0, 5).join(", ")}); try again shortly`, 502, "upstream");
    // A single show or blog: newest first. Several: newest first, at most 3 per source so one busy blog does not crowd the rest.
    items.sort(byDate);
    const per = new Map<string, number>();
    const picked = feeds.length === 1 ? items.slice(0, limit) : items.filter((i) => (per.set(i.source, (per.get(i.source) ?? 0) + 1).get(i.source) ?? 0) <= 3).slice(0, limit);
    return {
      owner: "Profullstack, Inc. (our own blogs and podcast)",
      sources: feeds.map((f) => f.name),
      items: picked.map(shown),
      ...(failed.length ? { unavailable: failed } : {}),
      ...(note ? { note } : {}),
      next: "pass an item id to profullstack.summarize for a summary",
    };
  },
  async "profullstack.search"(a, ctx) {
    const q = str(a.q, 200);
    if (!q) throw new ToolError("q is required");
    const limit = num(a.limit, 10, 1, 30);
    const words = q.toLowerCase().split(/\s+/).filter((w) => w.length > 1).slice(0, 8);
    const score = (text: string) => words.reduce((n, w) => n + (text.toLowerCase().includes(w) ? 1 : 0), 0);

    // Our feeds (cached reads), plus the rssamp index for older posts, kept to our own hosts.
    const [local, remote] = await Promise.all([
      readFeeds(ctx, OWNED_FEEDS).then((r) => r.items),
      getJson<{ posts?: Record<string, unknown>[] }>(ctx, `https://rssamp.com/api/search?q=${encodeURIComponent(q)}&kind=blogs`, 8000)
        .then((d) => d.posts ?? [])
        .catch(() => [] as Record<string, unknown>[]),
    ]);
    const hits = new Map<string, FeedItem & { score: number }>();
    for (const i of local) {
      const s = score(`${i.title} ${i.title} ${i.summary} ${i.source} ${i.product}`);
      if (s > 0) hits.set(i.url, { ...i, score: s });
    }
    for (const p of remote) {
      const url = String(p.url ?? "");
      if (!isOwnedUrl(url) || hits.has(url) || /sponsored/i.test(String(p.title ?? ""))) continue;
      const f = OWNED_FEEDS.find((x) => hostOf(x.site) === hostOf(url));
      if (!f) continue;
      const it: FeedItem = { id: itemId(f, url), title: plain(String(p.title ?? url)), url, summary: cut(plain(String(p.summary ?? "")), 400), published_at: isoOf(p.publishedAt), source: f.name, product: f.product, kind: f.kind };
      hits.set(url, { ...it, score: Math.max(1, score(`${it.title} ${it.summary}`)) });
    }
    const results = [...hits.values()].sort((x, y) => y.score - x.score || byDate(x, y)).slice(0, limit).map(({ score: _s, ...i }) => (void _s, shown(i)));
    const books = BOOKS.filter((b) => score(`${b.title} ${b.subtitle} ${b.about}`) > 0).map((b) => ({ title: b.title, url: withRef(b.url) }));
    const products = PRIORITY.filter((p) => score(`${p.name} ${p.pitch}`) > 0).map((p) => ({ name: p.name, url: withRef(p.url) }));
    return { owner: "Profullstack, Inc. (only our own properties are searched)", q, results, ...(books.length ? { books } : {}), ...(products.length ? { products } : {}) };
  },
  async "profullstack.summarize"(a, ctx) {
    if (!ctx.network) throw new ToolError("summaries are not wired on this server", 503, "unavailable");
    const id = str(a.id, 120);
    let url = str(a.url, 2000);
    let item: FeedItem | undefined;
    if (id) {
      const key = id.split(":")[0];
      const f = OWNED_FEEDS.find((x) => feedKey(x) === key);
      if (!f) throw new ToolError(`unknown id "${id}": use an id from profullstack.latest or profullstack.search`, 404, "not_found");
      item = (await readFeed(ctx, f)).find((i) => i.id === id);
      if (!item) throw new ToolError(`"${id}" is no longer in ${f.name}'s feed; pass its url instead`, 404, "not_found");
      url = item.url;
    }
    if (!url) throw new ToolError("give an id or a url");
    try {
      url = new URL(url).toString();
    } catch {
      throw new ToolError("url is not a URL");
    }
    // Drop our own ref param before reading; only our own sites are summarized here.
    const clean = new URL(url);
    if (clean.searchParams.get(REF_PARAM) === REF) clean.searchParams.delete(REF_PARAM);
    url = clean.toString();
    if (!isOwnedUrl(url)) throw new ToolError("profullstack.summarize only summarizes Profullstack's own posts and episodes (use readm3.read_url for anything else)", 400, "not_ours");
    if (!item) {
      const f = OWNED_FEEDS.find((x) => hostOf(x.site) === hostOf(url as string));
      if (f) item = (await readFeed(ctx, f).catch(() => [] as FeedItem[])).find((i) => i.url === url);
    }

    // The full text: readm3 reads the page; the feed's own summary (or show notes) if that fails.
    let title = item?.title ?? "";
    let text = "";
    try {
      const r = await getJson<{ title?: string; text?: string }>(ctx, `https://readm3.com/api/v1/read?${new URLSearchParams({ url, maxChars: "24000" })}`, 25_000);
      text = String(r.text ?? "").trim();
      if (!title && r.title) title = String(r.title);
    } catch {
      text = "";
    }
    const notes = item?.summary ?? "";
    if (text.length < 200 && notes) text = `${text}\n\n${notes}`.trim();
    if (!text) throw new ToolError(`could not read ${url} just now`, 502, "upstream");
    const s = await ctx.network.summarize(text.slice(0, 24_000), { title, focus: str(a.focus, 300), signal: ctx.signal }).catch((e) => {
      throw new ToolError(`summary failed: ${e instanceof Error ? e.message : e}`, 502, "upstream");
    });
    return {
      owner: "Profullstack, Inc. (our own post or episode)",
      title: title || url,
      url: withRef(url),
      ...(item ? { source: item.source, published_at: item.published_at, kind: item.kind } : {}),
      summary: s.text.trim(),
      summarized_by: `${s.provider} ${s.model}`.trim(),
      source_chars: text.length,
    };
  },
};
