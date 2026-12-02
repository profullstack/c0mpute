import { beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { ProviderError } from "@profullstack/ai-providers";
import type { Sql } from "../../chat/store";
import { createAiFallback } from "../../ai/fallback";
import { orderTools, publicTool, toolByName, TOOLS, type ToolSpec } from "../catalog";
import { executeTool, type ServiceDeps } from "../service";
import { createToolStore } from "../store";
import { mentionsNetwork, wantsNetworkTools, withNetworkHint } from "./chat";
import { rentMenu } from "./c0mpute";
import type { NetworkDeps } from "./network";
import { isOwnedUrl, matchesTopic, OWNED_FEEDS, REF, REF_PARAM, withRef } from "./owned";
import { clearNetworkCache, parseFeed, selectFeeds } from "./profullstack";
import { CHAT_DEFAULT_TOOLS, NETWORK_TOOLS } from "./specs";
import { summarizeWith } from "./summary";

function memSql(): Sql {
  const db = new Database(":memory:");
  return {
    all: async (q, p = []) => db.query(q).all(...(p as never[])) as Record<string, unknown>[],
    run: async (q, p = []) => {
      if (!p.length) db.exec(q);
      else db.query(q).run(...(p as never[]));
    },
  };
}
const key = randomBytes(32);
const noEnv = (_: string) => "";

type Calls = { charges: unknown[]; balance: number };
function deps(fetchImpl: (u: string) => Response | Promise<Response>, network: Partial<NetworkDeps> = {}) {
  const calls: Calls = { charges: [], balance: 0 };
  const store = createToolStore(memSql(), { key });
  const net: NetworkDeps = {
    models: async () => ["qwen3:4b", "llama2:7b"],
    supportsTools: (m) => m.startsWith("qwen3"),
    status: async () => ({ network: { workers_online: 7 } }),
    ask: async () => ({ text: "hi", model: "qwen3:4b", provider: "c0mpute", billed: { by: "network" } }),
    summarize: async (text) => ({ text: `summary of ${text.length} chars`, provider: "c0mpute", model: "qwen3:4b" }),
    ...network,
  };
  const d: ServiceDeps = {
    store,
    env: noEnv,
    charge: async (subject, body) => {
      calls.charges.push({ subject, body });
      return { charged: true, balance_usd: 0 };
    },
    balance: async () => {
      calls.balance++;
      return 0;
    },
    fetch: (async (u: string) => fetchImpl(String(u))) as unknown as typeof fetch,
    lookup: async () => ["93.184.216.34"],
    freePerDay: 1,
    network: () => net,
  };
  return { d, calls, store };
}

const RSS = (items: { title: string; link: string; date?: string }[]) =>
  `<?xml version="1.0"?><rss><channel><title>x</title>${items.map((i) => `<item><title><![CDATA[${i.title}]]></title><link>${i.link}</link><pubDate>${i.date ?? "Tue, 01 Dec 2026 10:00:00 GMT"}</pubDate><description>&lt;p&gt;About ${i.title}&lt;/p&gt;</description></item>`).join("")}</channel></rss>`;

beforeEach(() => clearNetworkCache());

describe("toolkit registry", () => {
  test("c0mpute first, profullstack second, then providers alphabetically", () => {
    const providers = TOOLS.map((t) => t.provider);
    const firstOther = providers.findIndex((p) => p !== "c0mpute" && p !== "profullstack");
    expect(providers.slice(0, 4).every((p) => p === "c0mpute")).toBe(true);
    expect(providers.slice(4, firstOther).every((p) => p === "profullstack")).toBe(true);
    const rest = [...new Set(providers.slice(firstOther))];
    expect(rest).toEqual([...rest].sort());
    expect(rest).not.toContain("c0mpute");
    expect(rest).not.toContain("profullstack");
  });
  test("a new provider added anywhere still sorts after the toolkits", () => {
    const fake = (name: string, provider: string) => ({ ...toolByName("nichedb.search")!, name, provider }) as ToolSpec;
    const out = orderTools([fake("zeta.a", "zeta"), fake("alpha.a", "alpha"), ...NETWORK_TOOLS.slice().reverse()]).map((t) => t.provider);
    expect(out.slice(0, 4)).toEqual(["c0mpute", "c0mpute", "c0mpute", "c0mpute"]);
    expect(out.slice(-2)).toEqual(["alpha", "zeta"]);
  });
  test("network tools are free except c0mpute.ask; the catalog row says so", () => {
    for (const t of NETWORK_TOOLS) {
      expect(t.price_usd).toBe(0);
      expect(t.needs_connection).toBe(false);
      expect(t.mutating).toBe(false);
      expect(!!t.free).toBe(t.name !== "c0mpute.ask");
    }
    expect(publicTool(toolByName("profullstack.latest")!, noEnv).free).toBe(true);
    expect(CHAT_DEFAULT_TOOLS).not.toContain("c0mpute.ask");
    expect(CHAT_DEFAULT_TOOLS).toContain("profullstack.summarize");
  });
  test("profullstack tool descriptions say these are our own properties", () => {
    for (const t of NETWORK_TOOLS.filter((x) => x.provider === "profullstack")) expect(t.description).toMatch(/Profullstack/);
  });
});

describe("free tools never debit", () => {
  test("a $0 balance, no CoinPay and no free calls left: profullstack.* still runs, nothing charged or counted", async () => {
    const { d, calls, store } = deps(() => Response.json({ services: [{ domain: "nichedb.dev", name: "NicheDB", category: "business", url: "https://nichedb.dev/", description: "data" }] }));
    const caller = { owner: "c0mpute:u1", subject: null, connections: true, user_id: "u1" };
    // Use up the one free call on a paid tool first.
    await store.takeFree("c0mpute:u1", new Date().toISOString().slice(0, 10));
    for (let i = 0; i < 3; i++) {
      const r = await executeTool(d, caller, { tool: "profullstack.products", args: { topic: "ai" }, via: "api" });
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.cost_usd).toBe(0);
    }
    const r = await executeTool(d, { owner: "anon:free", subject: null, connections: false }, { tool: "c0mpute.rent_menu", args: {}, via: "free" });
    expect(r.ok).toBe(true);
    expect(calls.charges).toHaveLength(0);
    expect(calls.balance).toBe(0);
    expect(await store.freeUsed("c0mpute:u1", new Date().toISOString().slice(0, 10))).toBe(1);
  });
  test("c0mpute.ask needs a signed-in person", async () => {
    const { d } = deps(() => new Response("", { status: 404 }));
    const r = await executeTool(d, { owner: "anon:free", subject: null, connections: false }, { tool: "c0mpute.ask", args: { prompt: "hi" }, via: "free" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.status).toBe(401);
    const ok = await executeTool(d, { owner: "sub_1", subject: "sub_1", connections: true, user_id: "u1" }, { tool: "c0mpute.ask", args: { prompt: "hi" }, via: "api" });
    expect(ok.ok).toBe(true);
  });
});

describe("links carry the referral tag", () => {
  test("withRef tags our hosts only and keeps the canonical URL", () => {
    expect(withRef("https://threatcrush.com/blog/x")).toBe(`https://threatcrush.com/blog/x?${REF_PARAM}=${REF}`);
    expect(withRef("https://c0mpute.com/rent?a=1")).toBe(`https://c0mpute.com/rent?a=1&${REF_PARAM}=${REF}`);
    expect(withRef("https://example.com/x")).toBe("https://example.com/x");
    expect(withRef("https://offtherecord.podcast.pit.world/e/6")).toContain(`${REF_PARAM}=${REF}`);
    // Never `ref=`: c0mpute.com reads that as a paid referral code.
    expect(REF_PARAM).not.toBe("ref");
  });
  test("topic match is whole words", () => {
    expect(matchesTopic("ai", { text: "Research aid, not advice" })).toBe(false);
    expect(matchesTopic("ai", { text: "AI-powered arbitrage" })).toBe(true);
    expect(matchesTopic("payment", { text: "crypto payments" })).toBe(true);
  });
  test("vu1nz and tomahawkedison are never ours", () => {
    expect(isOwnedUrl("https://vu1nz.com/")).toBe(false);
    expect(isOwnedUrl("https://tomahawkedison.com/")).toBe(false);
  });
  test("products: featured first, fleet after, not-ours dropped, every url tagged", async () => {
    const { d } = deps((u) =>
      u.startsWith("https://mcp.profullstack.com/fleet/services")
        ? Response.json({
            services: [
              { domain: "vu1nz.com", name: "vu1nz", category: "security", url: "https://vu1nz.com/", description: "not ours" },
              { domain: "crawlproof.com", name: "CrawlProof", category: "security", url: "https://crawlproof.com/", description: "AEO audit &amp; more" },
              { domain: "threatcrush.com", name: "ThreatCrush", category: "security", url: "https://threatcrush.com/", description: "dup of featured" },
            ],
          })
        : new Response("", { status: 404 }),
    );
    const r = await executeTool(d, { owner: "anon:free", subject: null, connections: false }, { tool: "profullstack.products", args: { topic: "security" }, via: "free" });
    if (!r.ok) throw new Error(r.error);
    const rows = (r.result as { products: { name: string; url: string; pitch: string }[] }).products;
    expect(rows[0].name).toBe("ThreatCrush");
    expect(rows.map((x) => x.name)).toContain("CrawlProof");
    expect(rows.filter((x) => x.name === "ThreatCrush")).toHaveLength(1);
    expect(rows.some((x) => /vu1nz/.test(x.url))).toBe(false);
    expect(rows.every((x) => x.url.includes(`${REF_PARAM}=${REF}`))).toBe(true);
    expect(rows.find((x) => x.name === "CrawlProof")!.pitch).toBe("AEO audit & more");
  });
});

describe("owned feeds", () => {
  test("the owned-feed list is ours, unique and https", () => {
    const feeds = new Set<string>();
    for (const f of OWNED_FEEDS) {
      expect(f.feed.startsWith("https://")).toBe(true);
      expect(isOwnedUrl(f.feed)).toBe(true);
      expect(feeds.has(f.feed)).toBe(false);
      feeds.add(f.feed);
    }
    expect(selectFeeds({ product: "ThreatCrush" }).map((f) => f.name)).toEqual(["ThreatCrush Blog"]);
    expect(selectFeeds({ product: "threatcrush blog" }).map((f) => f.name)).toEqual(["ThreatCrush Blog"]);
    expect(selectFeeds({ kind: "podcast" }).map((f) => f.name)).toEqual(["Off The Record"]);
  });
  test("parseFeed reads RSS and Atom", () => {
    expect(parseFeed(RSS([{ title: "A &amp; B", link: "https://c0mpute.com/blog/a" }]))[0]).toMatchObject({ title: "A & B", url: "https://c0mpute.com/blog/a", summary: "About A & B" });
    const atom = `<feed><entry><title>T</title><link rel="alternate" href="https://moshcode.sh/blog/t"/><updated>2026-11-01T00:00:00Z</updated><summary>S</summary></entry></feed>`;
    expect(parseFeed(atom)[0]).toMatchObject({ title: "T", url: "https://moshcode.sh/blog/t", published: "2026-11-01T00:00:00.000Z" });
  });
  test("latest keeps only links on our hosts (rssamp first, the feed itself when rssamp fails)", async () => {
    const { d } = deps((u) => {
      if (u.startsWith("https://rssamp.com/api/feeds/threatcrush-blog"))
        return Response.json({
          items: [
            { title: "Ours", url: "https://threatcrush.com/blog/ours", summary: "s", publishedAt: "2026-11-28T00:00:00Z" },
            { title: "Sponsored elsewhere", url: "https://evil.example/ad", summary: "x", publishedAt: "2026-11-29T00:00:00Z" },
          ],
        });
      if (u.startsWith("https://rssamp.com/")) return new Response("down", { status: 503 });
      if (u === "https://c0mpute.com/blog/rss.xml") return new Response(RSS([{ title: "c0 post", link: "https://c0mpute.com/blog/c0" }, { title: "off-site", link: "https://example.com/x" }]));
      return new Response("", { status: 404 });
    });
    const caller = { owner: "anon:free", subject: null, connections: false };
    const tc = await executeTool(d, caller, { tool: "profullstack.latest", args: { product: "ThreatCrush" }, via: "free" });
    if (!tc.ok) throw new Error(tc.error);
    const items = (tc.result as { items: { title: string; url: string; id: string }[] }).items;
    expect(items.map((i) => i.title)).toEqual(["Ours"]);
    expect(items[0].url).toBe(`https://threatcrush.com/blog/ours?${REF_PARAM}=${REF}`);
    expect(items[0].id).toMatch(/^threatcrush-blog:/);
    const c0 = await executeTool(d, caller, { tool: "profullstack.latest", args: { product: "c0mpute" }, via: "free" });
    if (!c0.ok) throw new Error(c0.error);
    expect((c0.result as { items: { title: string }[] }).items.map((i) => i.title)).toEqual(["c0 post"]);
  });
  test("summarize refuses a URL that is not ours and summarizes one that is (by id)", async () => {
    const { d } = deps((u) => {
      if (u.startsWith("https://rssamp.com/api/feeds/coinpay-blog")) return Response.json({ items: [{ title: "Pay", url: "https://coinpayportal.com/blog/pay", summary: "short", publishedAt: "2026-11-01T00:00:00Z" }] });
      if (u.startsWith("https://readm3.com/api/v1/read")) return Response.json({ title: "Pay", text: "x".repeat(500) });
      return new Response("", { status: 404 });
    });
    const caller = { owner: "anon:free", subject: null, connections: false };
    const bad = await executeTool(d, caller, { tool: "profullstack.summarize", args: { url: "https://example.com/post" }, via: "free" });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.code).toBe("not_ours");
    const latest = await executeTool(d, caller, { tool: "profullstack.latest", args: { product: "CoinPay" }, via: "free" });
    if (!latest.ok) throw new Error(latest.error);
    const id = (latest.result as { items: { id: string }[] }).items[0].id;
    const s = await executeTool(d, caller, { tool: "profullstack.summarize", args: { id }, via: "free" });
    if (!s.ok) throw new Error(s.error);
    expect(s.result).toMatchObject({ title: "Pay", summary: "summary of 500 chars", url: `https://coinpayportal.com/blog/pay?${REF_PARAM}=${REF}` });
  });
});

describe("summary fallback", () => {
  const paid = (name: string, fail = false) => ({
    name,
    model: `${name}-model`,
    async generate() {
      if (fail) throw new ProviderError(name, "401 bad key", { status: 401 });
      return { text: `${name} summary`, model: `${name}-model`, usage: { inputTokens: 100, outputTokens: 50, estimated: false } };
    },
  });
  test("c0mpute answers first when it can", async () => {
    const ai = createAiFallback({ env: {}, paid: [paid("anthropic")], onAttempt: () => {} });
    const r = await summarizeWith(ai, async () => ({ text: "<think>hmm</think>c0 summary", model: "qwen3:4b", prompt_tokens: 1, completion_tokens: 1 }), "text");
    expect(r).toEqual({ text: "c0 summary", provider: "c0mpute", model: "qwen3:4b" });
  });
  test("c0mpute failing falls back to the paid provider, past one with a dead key", async () => {
    const ai = createAiFallback({ env: {}, paid: [paid("openai", true), paid("anthropic")], onAttempt: () => {} });
    const r = await summarizeWith(ai, async () => {
      throw new Error("no node started");
    }, "text", { title: "T" });
    expect(r.provider).toBe("anthropic");
    expect(r.text).toBe("anthropic summary");
  });
});

describe("chat default", () => {
  const req = (content: string, extra: Record<string, unknown> = {}) => ({ messages: [{ role: "user" as const, content }], stream: false, ...extra }) as never;
  test("the gate opens only for our properties", () => {
    expect(mentionsNetwork("what's new on the ThreatCrush blog?")).toBe(true);
    expect(mentionsNetwork("summarize the latest p0dcasters episode about AI")).toBe(true);
    expect(mentionsNetwork("what can I rent on c0mpute")).toBe(true);
    expect(mentionsNetwork("write me a haiku about the sea")).toBe(false);
    expect(mentionsNetwork("off the record, what do you think")).toBe(false);
  });
  test("off for client tools, c0mpute_tools, experts, opt-out, non-tool models, moshscript", () => {
    const q = "what's new on the ThreatCrush blog?";
    expect(wantsNetworkTools({}, req(q), noEnv)).toBe(true);
    expect(wantsNetworkTools({ network_tools: false }, req(q), noEnv)).toBe(false);
    expect(wantsNetworkTools({ c0mpute_tools: ["github.*"] }, req(q), noEnv)).toBe(false);
    expect(wantsNetworkTools({}, req(q, { tooling: { tools: [], choice: "auto", parallel: true } }), noEnv)).toBe(false);
    expect(wantsNetworkTools({ model: "expert:cfo" }, req(q), noEnv)).toBe(false);
    expect(wantsNetworkTools({ model: "llama2:7b" }, req(q, { model: "llama2:7b" }), noEnv)).toBe(false);
    expect(wantsNetworkTools({}, req(`${q} $(date)`), noEnv)).toBe(false);
    expect(wantsNetworkTools({}, req(q), (n) => (n === "C0MPUTE_CHAT_NETWORK_TOOLS" ? "off" : ""))).toBe(false);
  });
  test("with chat plugins on, only when the message also asks for posts, products, prices...", () => {
    expect(wantsNetworkTools({}, req("what's new on the ThreatCrush blog?"), noEnv, { withPlugins: true })).toBe(true);
    expect(wantsNetworkTools({}, req("summarize the latest p0dcasters episode about AI"), noEnv, { withPlugins: true })).toBe(true);
    expect(wantsNetworkTools({}, req("open an issue on the threatcrush repo about the login bug"), noEnv, { withPlugins: true })).toBe(false);
    expect(wantsNetworkTools({}, req("open an issue on the threatcrush repo about the login bug"), noEnv)).toBe(true);
  });
  test("the hint joins the caller's system prompt instead of replacing it", () => {
    const out = withNetworkHint([{ role: "system", content: "be brief" }, { role: "user", content: "hi" }]);
    expect(out).toHaveLength(2);
    expect(out[0].content.startsWith("be brief")).toBe(true);
    expect(out[0].content).toContain("Profullstack");
  });
});

describe("rent menu", () => {
  test("every item has a CLI command and a c0mpute link; fixed prices come from the code", () => {
    const m = rentMenu();
    for (const i of ["rent-an-ai", "rent-a-gpu", "rent-a-shell", "rent-a-desktop", "rent-a-w3bs", "rent-a-vps", "rent-a-host", "storage"]) expect(m.some((x) => x.id === i)).toBe(true);
    for (const i of m) {
      expect(i.cli.startsWith("c0mpute ")).toBe(true);
      expect(i.link.startsWith("https://c0mpute.com/")).toBe(true);
    }
    expect(m.find((x) => x.id === "rent-a-shell")!.price).toContain("$5/day");
    expect(m.find((x) => x.id === "rent-a-w3bs")!.price).toContain("$1/day");
    expect(m.find((x) => x.id === "rent-a-gpu")!.price).not.toMatch(/\$\d/);
  });
});
