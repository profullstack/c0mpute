import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import type { Sql } from "../chat/store";
import type { ParsedReply } from "../chat/tools";
import { connectionsKey, openSecret, sealSecret, secretAad, stripSecrets, scrub, ConnectionsKeyError } from "./crypto";
import { filterTools, fromMcpName, matchesPattern, mcpName, publicTool, toolByName, toolEnabled, TOOLS, FREE_CALLS_PER_DAY } from "./catalog";
import { oauthEnabled, PROVIDERS, providerStatus } from "./providers";
import { assertPublic, checkUrl, safeFetch, ToolNetError } from "./net";
import { connectionBase, requestUrl, ToolError } from "./executors";
import { createToolStore, publicConnection } from "./store";
import { executeTool, availableTools, type ServiceDeps } from "./service";
import { chargeCall, planPayment, KIND } from "./billing";
import { runToolLoop } from "./loop";
import { handleSessionRpc } from "./mcp";
import { firewallCheck } from "./firewall";
import { authorizeUrl, needsRefresh } from "./oauth";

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
// Fixture credentials, built at runtime so secret scanners do not flag them.
const fake = (n: string) => ["fixture", "cred", n].join("-");
const TOKEN = fake("token123");
const noEnv = (_: string) => "";
const publicLookup = async () => ["140.82.112.5"];

// ── crypto ────────────────────────────────────────────────────────────────
describe("connection secrets", () => {
  test("AES-256-GCM round trip bound to owner, row and column", () => {
    const s = sealSecret(key, fake("supersecret"), secretAad("sub1", "conn_a", "secret"));
    expect(s).not.toContain("supersecret");
    expect(openSecret(key, s, secretAad("sub1", "conn_a", "secret"))).toBe(fake("supersecret"));
    expect(openSecret(key, s, secretAad("sub2", "conn_a", "secret"))).toBeNull();
    expect(openSecret(key, s, secretAad("sub1", "conn_b", "secret"))).toBeNull();
    expect(openSecret(randomBytes(32), s, secretAad("sub1", "conn_a", "secret"))).toBeNull();
  });
  test("no key: refuses to seal or open", () => {
    expect(() => sealSecret(null, "x", "a")).toThrow(ConnectionsKeyError);
    expect(connectionsKey("")).toBeNull();
    expect(connectionsKey(key.toString("hex"))?.equals(key)).toBe(true);
  });
  test("audit args never keep credential-looking keys", () => {
    expect(stripSecrets({ q: "x", token: "abc", nested: { api_key: "k", Authorization: "Bearer z" } })).toEqual({ q: "x", token: "[secret]", nested: { api_key: "[secret]", Authorization: "[secret]" } });
    expect(scrub(`bad token ${fake("abcdef")} refused`, [fake("abcdef")])).toBe("bad token [secret] refused");
  });
});

// ── registry ──────────────────────────────────────────────────────────────
describe("tool catalog", () => {
  test("every tool is provider.action with an object schema and a price", () => {
    const names = new Set<string>();
    for (const t of TOOLS) {
      expect(t.name).toMatch(/^[a-z0-9-]+\.[a-z0-9_]+$/);
      expect(t.name.startsWith(`${t.provider}.`)).toBe(true);
      expect((t.parameters as { type: string }).type).toBe("object");
      if (t.tags.includes("exec") || t.free || t.tags.includes("billed-as-chat")) {
        // mosh.*: $0 here because the exec service bills every run itself (kind exec.run);
        // network tools are free (or, c0mpute.ask, billed like a chat turn).
        expect(t.price_usd).toBe(0);
      } else {
        expect(t.price_usd).toBeGreaterThan(0);
        expect(t.price_usd).toBeLessThan(0.01);
      }
      expect(names.has(t.name)).toBe(false);
      names.add(t.name);
    }
    for (const n of ["github.list_repos", "github.get_issue", "github.create_issue", "github.comment_issue", "github.search_code", "slack.post_message", "slack.list_channels", "notion.search", "notion.create_page", "google.gmail_search", "google.gmail_send", "google.calendar_list_events", "http.request", "nichedb.search", "threatcrush.reputation", "r4ck.search", "readm3.read_url", "web.fetch", "captcha.solve", "crawl.screenshot"]) {
      expect(toolByName(n)).toBeDefined();
    }
  });
  test("instant tools are cost plus 20%", () => {
    expect(toolByName("nichedb.search")!.price_usd).toBe(0.0012);
    expect(toolByName("readm3.read_url")!.price_usd).toBe(0.0024);
    expect(toolByName("github.create_issue")!.price_usd).toBe(0.001);
    expect(toolByName("crawl.screenshot")!.price_usd).toBe(0.0048);
    expect(FREE_CALLS_PER_DAY).toBe(25);
  });
  test("patterns, providers and tags filter", () => {
    expect(matchesPattern("github.list_repos", "github.*")).toBe(true);
    expect(matchesPattern("github.list_repos", "github")).toBe(true);
    expect(matchesPattern("nichedb.search", "*.search")).toBe(true);
    expect(matchesPattern("github.search_code", "*.search")).toBe(false);
    expect(matchesPattern("slack.post_message", "github.*")).toBe(false);
    expect(filterTools(TOOLS, { providers: ["slack"] }).map((t) => t.name)).toEqual(["slack.post_message", "slack.list_channels", "slack.read_history", "slack.list_users", "slack.add_reaction"]);
    expect(filterTools(TOOLS, { patterns: ["github.*"], tags: ["write"] }).map((t) => t.name)).toEqual(["github.create_issue", "github.comment_issue", "github.create_pull_request"]);
  });
  test("google and captcha are coming soon until configured; OAuth gated on env", () => {
    expect(toolEnabled(toolByName("google.gmail_search")!, noEnv)).toBe(false);
    expect(publicTool(toolByName("google.gmail_send")!, noEnv).status).toBe("coming soon");
    const env = (n: string) => (n.startsWith("C0MPUTE_GOOGLE_OAUTH_") ? "x" : "");
    expect(oauthEnabled(PROVIDERS.google, env)).toBe(true);
    expect(toolEnabled(toolByName("google.gmail_search")!, env)).toBe(true);
    expect(providerStatus(PROVIDERS.github, noEnv)).toMatchObject({ oauth: "coming soon", connectable: true });
    expect(providerStatus(PROVIDERS.google, noEnv)).toMatchObject({ oauth: "coming soon", connectable: false });
    expect(() => authorizeUrl("google", noEnv, "https://c0mpute.com", { state: "s", challenge: "c" })).toThrow();
    const u = new URL(authorizeUrl("google", env, "https://c0mpute.com", { state: "s", challenge: "c" }));
    expect(u.searchParams.get("redirect_uri")).toBe("https://c0mpute.com/api/v1/google/oauth/callback");
    expect(u.searchParams.get("code_challenge_method")).toBe("S256");
    expect(needsRefresh(Date.now() + 30_000)).toBe(true);
    expect(needsRefresh(Date.now() + 3_600_000)).toBe(false);
  });
  test("crawl.screenshot needs a gateway and posts to /v1/screenshot", async () => {
    const t = toolByName("crawl.screenshot")!;
    expect(toolEnabled(t, noEnv)).toBe(false);
    const env = (n: string) => (n === "C0MPUTE_CAPTCHA_URL" ? "http://100.64.0.9:8818" : n === "C0MPUTE_CAPTCHA_TOKEN" ? TOKEN : "");
    expect(toolEnabled(t, env)).toBe(true);
    const { executorFor } = await import("./executors");
    let seen: { url: string; body: Record<string, unknown>; auth: string | null } | null = null;
    const fetchFake = (async (url: string, init: RequestInit) => {
      seen = { url, body: JSON.parse(String(init.body)), auth: new Headers(init.headers).get("authorization") };
      return new Response(JSON.stringify({ v: 1, ok: true, final_url: "https://example.com/", status: 200, title: "Example", format: "jpeg", width: 1440, height: 900, sha256: "ab", image_base64: "AAAA", job_id: "j" }), { status: 200 });
    }) as unknown as typeof fetch;
    const ctx = { env, net: { fetch: fetchFake, lookup: publicLookup } };
    const r = (await executorFor("crawl.screenshot")!({ url: "https://example.com", format: "jpg", quality: 70, adult: true }, ctx)) as Record<string, unknown>;
    expect(seen!.url).toBe("http://100.64.0.9:8818/v1/screenshot");
    expect(seen!.body).toEqual({ url: "https://example.com/", format: "jpeg", quality: 70, adult: true });
    expect(seen!.auth).toBe(`Bearer ${TOKEN}`);
    expect(r.status).toBe(200);
    expect(Object.keys(r).at(-1)).toBe("image_base64");
    const facts = (await executorFor("crawl.screenshot")!({ url: "https://example.com", include_image: false }, ctx)) as Record<string, unknown>;
    expect(facts.image_base64).toBeUndefined();
    await expect(executorFor("crawl.screenshot")!({ url: "http://127.0.0.1/" }, ctx)).rejects.toThrow();
  });
  test("MCP names swap dots for underscores and back", () => {
    expect(mcpName("github.list_repos")).toBe("github_list_repos");
    expect(fromMcpName("http_request")?.name).toBe("http.request");
  });
});

// ── SSRF guard ────────────────────────────────────────────────────────────
describe("SSRF guard", () => {
  test("shape: https only, no credentials, no internal names or private literals", () => {
    expect(() => checkUrl("http://example.com")).toThrow(ToolNetError);
    expect(() => checkUrl("https://user:pw@example.com")).toThrow(ToolNetError);
    for (const u of ["https://localhost/", "https://127.0.0.1/", "https://10.0.0.5/", "https://169.254.169.254/latest", "https://[::1]/", "https://[::ffff:127.0.0.1]/", "https://metadata.google.internal/", "https://intranet/", "https://192.168.1.1/"]) {
      expect(() => checkUrl(u)).toThrow(ToolNetError);
    }
    expect(checkUrl("https://api.example.com/v1").href).toBe("https://api.example.com/v1");
  });
  test("DNS: a public name that resolves to a private address is refused", async () => {
    await expect(assertPublic(new URL("https://evil.example.com/"), async () => ["10.1.2.3"])).rejects.toThrow(/non-public/);
    await expect(assertPublic(new URL("https://evil.example.com/"), async () => ["93.184.216.34", "fd00::1"])).rejects.toThrow(/non-public/);
    await assertPublic(new URL("https://ok.example.com/"), async () => ["93.184.216.34"]);
  });
  test("a redirect to a private address or off the connection's origin is refused", async () => {
    const f = (async (u: string) => (u.startsWith("https://api.example.com/start") ? new Response(null, { status: 302, headers: { location: "https://127.0.0.1/admin" } }) : new Response("ok"))) as typeof fetch;
    await expect(safeFetch("https://api.example.com/start", {}, { fetch: f, lookup: publicLookup })).rejects.toThrow(/not a public host/);
    const g = (async () => new Response(null, { status: 302, headers: { location: "https://other.example.net/x" } })) as unknown as typeof fetch;
    await expect(safeFetch("https://api.example.com/start", {}, { fetch: g, lookup: publicLookup, allowOrigin: "https://api.example.com" })).rejects.toThrow(/outside this connection/);
  });
  test("http.request paths stay under the connection's API base", () => {
    expect(requestUrl("https://api.example.com/v2", "/users/me").href).toBe("https://api.example.com/v2/users/me");
    expect(requestUrl("https://api.github.com", "repos/a/b", { per_page: 5 }).href).toBe("https://api.github.com/repos/a/b?per_page=5");
    expect(() => requestUrl("https://api.example.com/v2", "https://evil.com/x")).toThrow(ToolError);
    expect(() => requestUrl("https://api.example.com/v2", "//evil.com/x")).toThrow(ToolError);
    expect(() => requestUrl("https://api.example.com/v2", "/../admin")).toThrow(ToolError);
    expect(() => requestUrl("https://api.example.com/v2", "/%2e%2e/admin")).toThrow(ToolError);
    expect(connectionBase("slack")).toBe("https://slack.com/api");
  });
  test("body size is capped", async () => {
    const f = (async () => new Response("x".repeat(5000))) as unknown as typeof fetch;
    const r = await safeFetch("https://big.example.com/", {}, { fetch: f, lookup: publicLookup, maxBytes: 100 });
    expect(r.truncated).toBe(true);
    expect(r.text.length).toBe(100);
  });
});

// ── service: executor, billing debit, firewall, ledger ──────────────────
type Charge = { subject: string; body: { idem_key: string; kind: string; cost_usd: number; provider: string } };
function deps(over: Partial<ServiceDeps> & { fetch?: typeof fetch; balance?: (s: string) => Promise<number | null> } = {}) {
  const charges: Charge[] = [];
  const store = createToolStore(memSql(), { key });
  const d: ServiceDeps = {
    store,
    env: noEnv,
    charge: async (subject, body) => {
      charges.push({ subject, body });
      return { charged: true, balance_usd: 4.99 };
    },
    balance: async () => 5,
    lookup: publicLookup,
    freePerDay: 2,
    ...over,
  };
  return { d, charges, store };
}
const nichedbFetch = (async (u: string) => {
  if (String(u).startsWith("https://nichedb.dev/api/v1/search")) return Response.json({ count: 1, items: [{ id: 1, title: "bun", summary: "a runtime", collection: "packages" }] });
  return new Response("nope", { status: 404 });
}) as unknown as typeof fetch;

describe("executeTool", () => {
  test("instant tool: free calls first, then a balance debit (usage-charge tools.call, house), ledger rows", async () => {
    const { d, charges, store } = deps({ fetch: nichedbFetch });
    const caller = { owner: "sub_1", subject: "sub_1", connections: true };
    const a = await executeTool(d, caller, { tool: "nichedb.search", args: { q: "bun" }, via: "api" });
    expect(a.ok && a.free).toBe(true);
    const b = await executeTool(d, caller, { tool: "nichedb.search", args: { q: "bun" }, via: "api" });
    expect(b.ok && b.free).toBe(true);
    const c = await executeTool(d, caller, { tool: "nichedb.search", args: { q: "bun" }, via: "api" });
    expect(c.ok).toBe(true);
    if (!c.ok) throw new Error("expected ok");
    expect(c.free).toBe(false);
    expect(c.cost_usd).toBe(0.0012);
    expect(charges).toHaveLength(1);
    expect(charges[0]).toMatchObject({ subject: "sub_1", body: { kind: KIND, cost_usd: 0.0012, provider: "house", idem_key: `tools:${c.call_id}` } });
    expect((c.result as { items: { title: string }[] }).items[0].title).toBe("bun");
    const rows = await store.calls("sub_1");
    expect(rows).toHaveLength(3);
    expect(rows.every((r) => r.status === "ok" && r.verdict === "off")).toBe(true);
  });
  test("no CoinPay and no free calls left: 402, nothing run or charged; a failed call gives its free call back", async () => {
    let hits = 0;
    const f = (async () => {
      hits++;
      return new Response("boom", { status: 500 });
    }) as unknown as typeof fetch;
    const { d, charges, store } = deps({ fetch: f, freePerDay: 1 });
    const caller = { owner: "c0mpute:u1", subject: null, connections: true };
    const fail1 = await executeTool(d, caller, { tool: "nichedb.search", args: { q: "x" }, via: "api" });
    expect(fail1.ok).toBe(false);
    expect(await store.freeUsed("c0mpute:u1", new Date().toISOString().slice(0, 10))).toBe(0);
    d.fetch = nichedbFetch;
    expect((await executeTool(d, caller, { tool: "nichedb.search", args: { q: "x" }, via: "api" })).ok).toBe(true);
    const refused = await executeTool(d, caller, { tool: "nichedb.search", args: { q: "x" }, via: "api" });
    expect(refused.ok).toBe(false);
    if (refused.ok) throw new Error("expected refusal");
    expect(refused.status).toBe(402);
    expect(charges).toHaveLength(0);
    expect(hits).toBe(1);
  });
  test("insufficient balance is refused before running", async () => {
    const { d } = deps({ fetch: nichedbFetch, freePerDay: 0, balance: async () => 0.0001 });
    const r = await executeTool(d, { owner: "sub_2", subject: "sub_2", connections: true }, { tool: "nichedb.search", args: { q: "x" }, via: "api" });
    expect(!r.ok && r.status).toBe(402);
  });
  test("linked-account tool: the credential goes in the header only, never into the result or ledger", async () => {
    const seen: { url: string; auth: string | null }[] = [];
    const f = (async (u: string, init: RequestInit) => {
      seen.push({ url: String(u), auth: new Headers(init.headers).get("authorization") });
      return Response.json([{ full_name: "me/repo", private: true, html_url: "https://github.com/me/repo", note: `token ${TOKEN} echoed` }]);
    }) as unknown as typeof fetch;
    const { d, store } = deps({ fetch: f });
    const c = await store.add({ owner: "sub_3", provider: "github", label: "gh", auth_kind: "token", secret: TOKEN });
    expect(JSON.stringify(publicConnection(c))).not.toContain(TOKEN);
    const r = await executeTool(d, { owner: "sub_3", subject: "sub_3", connections: true }, { tool: "github.list_repos", args: { token: "should-be-dropped" }, via: "api" });
    expect(r.ok).toBe(true);
    expect(seen[0].url).toStartWith("https://api.github.com/user/repos");
    expect(seen[0].auth).toBe(`Bearer ${TOKEN}`);
    expect(JSON.stringify(r)).not.toContain(TOKEN);
    const rows = await store.calls("sub_3");
    expect(JSON.stringify(rows)).not.toContain(TOKEN);
    // Another owner cannot use it.
    const other = await executeTool(d, { owner: "sub_4", subject: "sub_4", connections: true }, { tool: "github.list_repos", connection_id: c.id, via: "api" });
    expect(!other.ok && other.code).toBe("no_connection");
    // An app-held key cannot use linked accounts.
    const app = await executeTool(d, { owner: "sub_3", subject: "sub_3", connections: false }, { tool: "github.list_repos", via: "api" });
    expect(!app.ok && app.status).toBe(403);
    expect(await store.remove("sub_3", c.id)).toBe(true);
    expect(await store.secret("sub_3", c.id)).toBeNull();
  });
  test("at most 10 connections per provider per owner", async () => {
    const { store } = deps();
    for (let i = 0; i < 10; i++) await store.add({ owner: "sub_5", provider: "slack", label: `s${i}`, auth_kind: "token", secret: fake(`slack${i}`) });
    await expect(store.add({ owner: "sub_5", provider: "slack", label: "s10", auth_kind: "token", secret: fake("slack10") })).rejects.toThrow(/at most 10/);
  });
  test("availableTools: instant tools for everyone, linked tools only with a connection", () => {
    const names = (x: { name: string }[]) => x.map((t) => t.name);
    const none = names(availableTools(TOOLS, noEnv, [], true));
    expect(none).toContain("nichedb.search");
    expect(none).not.toContain("github.list_repos");
    expect(none).not.toContain("http.request");
    expect(none).not.toContain("captcha.solve");
    const conn = [{ provider: "github", status: "active" }] as never;
    expect(names(availableTools(TOOLS, noEnv, conn, true))).toContain("github.create_issue");
    expect(names(availableTools(TOOLS, noEnv, conn, false))).not.toContain("github.create_issue");
  });
});

describe("firewall hook", () => {
  test("off by default; block stops the call before it runs", async () => {
    let ran = 0;
    const f = (async (u: string, init: RequestInit) => {
      if (String(u).includes("threatcrush")) {
        const b = JSON.parse(String(init.body));
        expect(b.context.source).toBe("c0mpute");
        return Response.json({ verdict: "block", reasons: ["no repo writes"], rule_ids: ["r1"], redacted: null, latency_ms: 3 });
      }
      ran++;
      return Response.json({ number: 1 });
    }) as unknown as typeof fetch;
    const { d, store } = deps({ fetch: f, env: (n) => (n === "THREATCRUSH_FIREWALL_KEY" ? "tc_platform" : "") });
    await store.add({ owner: "sub_6", provider: "github", label: "gh", auth_kind: "token", secret: fake("gh6") });
    await store.saveSettings("sub_6", { firewall: true });
    const r = await executeTool(d, { owner: "sub_6", subject: "sub_6", connections: true }, { tool: "github.create_issue", args: { owner: "a", repo: "b", title: "t" }, via: "api" });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected block");
    expect(r.error).toBe("blocked by policy: no repo writes");
    expect(ran).toBe(0);
    expect((await store.calls("sub_6"))[0].verdict).toBe("block");
  });
  test("fail-open for reads, fail-closed for writes when ThreatCrush is down", async () => {
    const down = (async () => new Response("", { status: 503 })) as unknown as typeof fetch;
    const s = { firewall: true, fail_reads: "open" as const, fail_writes: "closed" as const };
    const read = await firewallCheck(s, { direction: "call", tool: "nichedb.search", mutating: false, payload: {}, owner: "o", session: "s" }, { url: "https://threatcrush.com/x", key: "k", fetch: down });
    expect(read).toMatchObject({ verdict: "allow", via: "fail-open" });
    const write = await firewallCheck(s, { direction: "call", tool: "github.create_issue", mutating: true, payload: {}, owner: "o", session: "s" }, { url: "https://threatcrush.com/x", key: "k", fetch: down });
    expect(write).toMatchObject({ verdict: "block", via: "fail-closed" });
    const nokey = await firewallCheck(s, { direction: "call", tool: "nichedb.search", mutating: false, payload: {}, owner: "o", session: "s" }, { url: "https://threatcrush.com/x", key: null });
    expect(nokey.via).toBe("fail-open");
    const off = await firewallCheck({ ...s, firewall: false }, { direction: "call", tool: "x", mutating: true, payload: {}, owner: "o", session: "s" }, { url: "", key: null });
    expect(off.via).toBe("off");
  });
});

describe("billing helpers", () => {
  test("planPayment and chargeCall", async () => {
    const counts = new Map<string, number>();
    const free = {
      takeFree: async (o: string, d: string) => {
        const n = (counts.get(o + d) ?? 0) + 1;
        counts.set(o + d, n);
        return n;
      },
      untakeFree: async (o: string, d: string) => void counts.set(o + d, (counts.get(o + d) ?? 1) - 1),
      freeUsed: async (o: string, d: string) => counts.get(o + d) ?? 0,
    };
    expect((await planPayment({ owner: "o", subject: "s", price: 0.001, free, balance: async () => 1, freePerDay: 1 })).kind).toBe("free");
    expect((await planPayment({ owner: "o", subject: "s", price: 0.001, free, balance: async () => 1, freePerDay: 1 })).kind).toBe("paid");
    expect((await planPayment({ owner: "o", subject: null, price: 0.001, free, balance: async () => 1, freePerDay: 1 })).kind).toBe("refused");
    const c = await chargeCall(async () => ({ charged: false, reason: "insufficient_balance", balance_usd: 0 }), { subject: "s", callId: "call_1", tool: "t", price: 0.001, owner: "o" });
    expect(c).toMatchObject({ charged: false, note: "insufficient_balance" });
    const e = await chargeCall(async () => {
      throw new Error("down");
    }, { subject: "s", callId: "call_1", tool: "t", price: 0.001, owner: "o" });
    expect(e.charged).toBe(false);
  });
});

// ── the chat tool loop ───────────────────────────────────────────────────
const reply = (content: string | null, calls: { name: string; args: unknown }[] = []): ParsedReply => ({
  content,
  calls: calls.map((c, i) => ({ id: `call_${i}`, type: "function" as const, function: { name: c.name, arguments: JSON.stringify(c.args) } })),
  attempted: false,
});

describe("runToolLoop", () => {
  const tooling = { tools: [{ name: "nichedb.search", parameters: { type: "object" } }, { name: "client_fn", parameters: { type: "object" } }], choice: "auto" as const, parallel: true };
  test("runs server tools, feeds results back, returns the final answer and a trace", async () => {
    const seen: string[][] = [];
    const steps = [reply(null, [{ name: "nichedb.search", args: { q: "bun" } }]), reply("bun is a runtime")];
    const r = await runToolLoop({
      messages: [{ role: "user", content: "what is bun?" }],
      tooling,
      serverTools: new Set(["nichedb.search"]),
      maxSteps: 8,
      step: async (m) => {
        seen.push(m.map((x) => x.content));
        return { reply: steps.shift()!, model: "qwen3:4b" };
      },
      final: async () => "unused",
      exec: async (name, args) => ({ text: JSON.stringify({ name, args, hit: "bun" }), ok: true, cost_usd: 0.0012, verdict: "off", call_id: "call_x", ms: 5 }),
    });
    expect(r.stopped).toBe("answer");
    expect(r.reply.content).toBe("bun is a runtime");
    expect(r.trace).toEqual([{ step: 1, tool: "nichedb.search", arguments: { q: "bun" }, ok: true, cost_usd: 0.0012, verdict: "off", call_id: "call_x", duration_ms: 5 }]);
    expect(r.cost_usd).toBe(0.0012);
    expect(seen[1].at(-2)).toContain("<tool_call>");
    expect(seen[1].at(-1)).toContain("<tool_response>");
  });
  test("a client tool call stops the loop and goes back to the client", async () => {
    const r = await runToolLoop({
      messages: [{ role: "user", content: "x" }],
      tooling,
      serverTools: new Set(["nichedb.search"]),
      maxSteps: 8,
      step: async () => ({ reply: reply(null, [{ name: "client_fn", args: { a: 1 } }]), model: "m" }),
      final: async () => "",
      exec: async () => {
        throw new Error("must not run");
      },
    });
    expect(r.stopped).toBe("client_tools");
    expect(r.reply.calls.map((c) => c.function.name)).toEqual(["client_fn"]);
  });
  test("max steps: the model is asked once more without tools", async () => {
    let n = 0;
    const r = await runToolLoop({
      messages: [{ role: "user", content: "loop" }],
      tooling,
      serverTools: new Set(["nichedb.search"]),
      maxSteps: 3,
      step: async () => {
        n++;
        return { reply: reply(null, [{ name: "nichedb.search", args: { q: String(n) } }]), model: "m" };
      },
      final: async (m) => (m.at(-1)!.content.includes("budget") ? "done anyway" : "?"),
      exec: async () => ({ text: "{}", ok: true, cost_usd: 0, verdict: "off", call_id: "c", ms: 1 }),
    });
    expect(n).toBe(3);
    expect(r.stopped).toBe("max_steps");
    expect(r.reply.content).toBe("done anyway");
    expect(r.trace).toHaveLength(3);
  });
});

// ── session MCP listing ──────────────────────────────────────────────────
describe("session MCP", () => {
  test("tools/list is exactly what this account can run; tools/call runs it", async () => {
    const { d, store } = deps({ fetch: nichedbFetch });
    const caller = { owner: "sub_7", subject: "sub_7", connections: true };
    const ctx = { caller, deps: d, filter: {}, session: "s1" };
    const list = (await handleSessionRpc({ id: 1, method: "tools/list" }, ctx)) as { result: { tools: { name: string; inputSchema: unknown; annotations: { readOnlyHint: boolean } }[] } };
    const names = list.result.tools.map((t) => t.name);
    expect(names).toContain("nichedb_search");
    expect(names).not.toContain("github_list_repos");
    await store.add({ owner: "sub_7", provider: "github", label: "gh", auth_kind: "token", secret: fake("gh7") });
    const list2 = (await handleSessionRpc({ id: 2, method: "tools/list" }, ctx)) as typeof list;
    expect(list2.result.tools.map((t) => t.name)).toContain("github_create_issue");
    expect(list2.result.tools.find((t) => t.name === "github_create_issue")!.annotations.readOnlyHint).toBe(false);
    const scoped = (await handleSessionRpc({ id: 3, method: "tools/list" }, { ...ctx, filter: { providers: ["github"] } })) as typeof list;
    expect(scoped.result.tools.every((t) => t.name.startsWith("github_"))).toBe(true);
    const call = (await handleSessionRpc({ id: 4, method: "tools/call", params: { name: "nichedb_search", arguments: { q: "bun" } } }, ctx)) as { result: { content: { text: string }[]; isError?: boolean } };
    expect(call.result.isError).toBeUndefined();
    expect(call.result.content[0].text).toContain("bun");
    const nope = (await handleSessionRpc({ id: 5, method: "tools/call", params: { name: "slack_post_message", arguments: {} } }, ctx)) as { error: { code: number } };
    expect(nope.error.code).toBe(-32602);
    expect(await handleSessionRpc({ method: "notifications/initialized" }, ctx)).toBeNull();
  });
});
