import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { Sql } from "../chat/store";
import { MARKETER_TOOLS, marketerTool } from "./mcp";
import { fit, handoffLink, linkFacets } from "./networks";
import { cleanText, createMarketerService, maxRunUsd, MarketerError, OutOfBalance, parseJsonObject, runMoney, type Charger, type LlmMessage } from "./service";
import { createMarketerStore } from "./store";

function memSql(): Sql {
  const db = new Database(":memory:");
  return {
    all: async (q, p = []) => db.query(q).all(...(p as never[])) as Record<string, unknown>[],
    run: async (q, p = []) => {
      db.query(q).run(...(p as never[]));
    },
  };
}

const buyer = { id: "u1", coinpay_sub: "cp_sub_1" };
const PRICE = { input_per_m_usd: 0.03, output_per_m_usd: 0.12 };
const BSKY = { handle: "me.bsky.social", app_password: "abcd-efgh-ijkl-mnop" };

type Opts = { balance?: number | null; funds?: number; admin?: boolean; page?: boolean; llmFails?: "balance" | "garbage"; price?: typeof PRICE | null; bskyFails?: boolean; fallbackPosts?: boolean; fallbackPrice?: typeof PRICE | null };
const FALLBACK_COST = 0.00055;
const FALLBACK_LINE = "fallback: anthropic claude-haiku-5-5, 1800 tokens (1500 in, 300 out) at list price, $0.000550";

function setup(o: Opts = {}) {
  let t = Date.parse("2026-12-01T00:00:00Z");
  const charges: { subject: string; idem_key: string; kind: string; cost_usd: number }[] = [];
  const seen = new Set<string>();
  let funds = o.funds ?? 100;
  let bal = o.balance === undefined ? 50 : o.balance;
  const charge: Charger = async (subject, body) => {
    if (seen.has(body.idem_key)) return { charged: true, balance_usd: funds };
    if (funds < body.cost_usd) return { charged: false, reason: "insufficient_balance", balance_usd: funds };
    seen.add(body.idem_key);
    funds -= body.cost_usd;
    charges.push({ subject, ...body });
    return { charged: true, balance_usd: funds };
  };
  const llmCalls: { subject: string; messages: LlmMessage[]; max: number }[] = [];
  const posted: { url: string; body: string }[] = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = String(init?.body ?? "");
    const j = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
    if (url.endsWith("createSession")) return o.bskyFails ? j({ error: "AuthenticationRequired", message: "Invalid identifier or password" }, 401) : j({ accessJwt: "jwt", did: "did:plc:me", handle: "me.bsky.social" });
    if (url.endsWith("createRecord")) {
      posted.push({ url, body });
      return j({ uri: `at://did:plc:me/app.bsky.feed.post/rk${posted.length}` });
    }
    if (url.includes("getPosts")) return j({ posts: [{ likeCount: 4, repostCount: 1, replyCount: 2 }] });
    return j({ error: "unexpected" }, 404);
  }) as typeof fetch;

  const svc = createMarketerService({
    store: createMarketerStore(memSql()),
    charge,
    balance: async () => bal,
    isAdmin: async () => o.admin === true,
    llm: async (subject, messages, max) => {
      llmCalls.push({ subject, messages, max });
      // Simulate the run taking 90 s of wall-clock time.
      t += 45_000;
      if (o.llmFails === "balance") throw new OutOfBalance("your balance cannot pay for inference");
      const sys = messages[0]!.content;
      if (sys.includes("factual brief")) return { text: "<think>hm</think>Acme sells widgets — fast ones.", model: "qwen3:4b", prompt_tokens: 3000, completion_tokens: 200 };
      if (o.llmFails === "garbage") return { text: "I cannot do that", model: "qwen3:4b", prompt_tokens: 1000, completion_tokens: 10 };
      if (o.fallbackPosts)
        return {
          text: '{"posts": [{"network": "bluesky", "text": "Acme widgets are fast. https://acme.example"}]}',
          model: "claude-haiku-5-5",
          prompt_tokens: 1500,
          completion_tokens: 300,
          provider: "anthropic",
          cost_usd: FALLBACK_COST,
          cost_line: FALLBACK_LINE,
        };
      return {
        text: '```json\n{"posts": [{"network": "bluesky", "text": "Acme widgets are fast. https://acme.example"}, {"network": "x", "text": "Fast widgets — from Acme https://acme.example"}]}\n```',
        model: "qwen3:4b",
        prompt_tokens: 1500,
        completion_tokens: 300,
      };
    },
    price: async () => (o.price === undefined ? PRICE : o.price),
    models: ["qwen3:4b"],
    fallbackPrice: o.fallbackPrice ?? null,
    readPage: async () => (o.page === false ? null : { title: "Acme", description: "widgets", text: "Acme makes widgets." }),
    checkUrl: (u) => (/^https:\/\/[a-z0-9.-]+\.[a-z]{2,}(\/|$)/.test(u) ? new URL(u).href : null),
    fetch: fakeFetch,
    sealer: { seal: (p, aad) => `sealed:${aad}:${Buffer.from(p).toString("base64")}`, open: (s, aad) => (s.startsWith(`sealed:${aad}:`) ? Buffer.from(s.split(":").pop()!, "base64").toString() : null) },
    hostUsdPerHour: 0.02,
    topUpUrl: "https://c0mpute.com/checkout",
    now: () => new Date(t),
  });
  return { svc, charges, llmCalls, posted, advance: (ms: number) => (t += ms), funds: () => funds, setBalance: (n: number | null) => (bal = n) };
}

const err = async (p: Promise<unknown>) => p.then(() => null, (e: MarketerError) => [e.status, e.code]);
const body = (x: Record<string, unknown> = {}) => ({ urls: ["https://acme.example"], bluesky: BSKY, handoff: ["x"], ...x });

describe("money", () => {
  test("the renter pays 2x cost: the tokens to the network, the rest as the fee", () => {
    const m = runMoney({ prompt_tokens: 4500, completion_tokens: 500, price: PRICE, seconds: 90, hostUsdPerHour: 0.02 });
    expect(m.inference_usd).toBeCloseTo(0.000195, 9);
    expect(m.host_usd).toBeCloseTo(0.0005, 9);
    expect(m.cost_usd).toBeCloseTo(0.000695, 9);
    expect(m.fee_usd).toBeCloseTo(0.001195, 9);
    expect(m.inference_usd + m.fee_usd).toBeCloseTo(2 * m.cost_usd, 9);
    expect(maxRunUsd(PRICE, 0.02)).toBeGreaterThan(m.total_usd);
  });

  test("a paid fallback is its own cost, marked up 2x inside the fee (the network billed nothing for it)", () => {
    const m = runMoney({ prompt_tokens: 3200, completion_tokens: 200, price: PRICE, seconds: 90, hostUsdPerHour: 0.02, fallbackUsd: FALLBACK_COST });
    expect(m.fallback_usd).toBeCloseTo(FALLBACK_COST, 9);
    expect(m.cost_usd).toBeCloseTo(m.inference_usd + FALLBACK_COST + m.host_usd, 9);
    expect(m.fee_usd).toBeCloseTo(2 * m.cost_usd - m.inference_usd, 9);
    // What the renter pays (network tokens + fee) is 2x everything, fallback included.
    expect(m.inference_usd + m.fee_usd).toBeCloseTo(2 * (m.inference_usd + FALLBACK_COST + m.host_usd), 9);
    // A dearer paid fallback raises the cap check's worst case.
    expect(maxRunUsd(PRICE, 0.02, { input_per_m_usd: 1, output_per_m_usd: 5 })).toBeGreaterThan(maxRunUsd(PRICE, 0.02));
  });
});

describe("text helpers", () => {
  test("drop think blocks, fences and em dashes; read the JSON", () => {
    expect(cleanText("<think>x</think>A — B – C")).toBe("A, B - C");
    expect(parseJsonObject('sure:\n```json\n{"posts": []}\n```')).toEqual({ posts: [] });
    expect(parseJsonObject("no json")).toBeNull();
  });
  test("fit cuts at a word and never leaves half a link", () => {
    expect(fit("short", 300)).toBe("short");
    const t = fit(`${"word ".repeat(20)}https://example.com/very/long/path`, 110);
    expect([...t].length).toBeLessThanOrEqual(110);
    expect(t).not.toContain("https://exa");
  });
  test("Bluesky link facets use UTF-8 byte offsets", () => {
    const f = linkFacets("héllo https://a.example/x.");
    expect(f).toHaveLength(1);
    expect(f[0]!.index).toEqual({ byteStart: 7, byteEnd: 26 });
    expect(f[0]!.features[0]!.uri).toBe("https://a.example/x");
  });
  test("hand-off links open the composer", () => {
    expect(handoffLink("x", "hi there", "https://a.example", "t")).toBe("https://x.com/intent/post?text=hi%20there");
    expect(handoffLink("hackernews", "x", "https://a.example", "Title")).toContain("submitlink?u=https%3A%2F%2Fa.example&t=Title");
  });
});

describe("rent a marketer", () => {
  test("checks the account, URLs, networks, cap and balance", async () => {
    const { svc } = setup();
    expect(await err(svc.create({ id: "u2", coinpay_sub: null }, body()))).toEqual([402, "no_account"]);
    expect(await err(svc.create(buyer, body({ urls: [] })))).toEqual([400, "bad_request"]);
    expect(await err(svc.create(buyer, body({ urls: ["http://acme.example"] })))).toEqual([400, "bad_request"]);
    expect(await err(svc.create(buyer, body({ urls: ["https://a.example", "https://b.example", "https://c.example", "https://d.example"] })))).toEqual([400, "bad_request"]);
    expect(await err(svc.create(buyer, body({ cadence: "hourly" })))).toEqual([400, "bad_request"]);
    expect(await err(svc.create(buyer, body({ cap_usd: 0.1 })))).toEqual([400, "bad_request"]);
    expect(await err(svc.create(buyer, body({ bluesky: { handle: "me.bsky.social", app_password: "my main password" } })))).toEqual([400, "bad_request"]);
    expect(await err(svc.create(buyer, { urls: ["https://acme.example"] }))).toEqual([400, "bad_request"]);
    expect(await err(svc.create(buyer, body({ handoff: ["myspace"] })))).toEqual([400, "bad_request"]);
    expect(await err(setup({ balance: 0.05 }).svc.create(buyer, body()))).toEqual([402, "insufficient_balance"]);
    expect(await err(setup({ bskyFails: true }).svc.create(buyer, body()))).toEqual([400, "sign_in_failed"]);
    // A house account needs no balance.
    expect((await setup({ balance: 0, admin: true }).svc.create(buyer, body())).status).toBe("active");
  });

  test("the view never carries the sign-ins; at most 3 at once", async () => {
    const { svc } = setup();
    const m = await svc.create(buyer, body({ goals: "reach indie devs" }));
    expect(m.status).toBe("active");
    expect(m.accounts).toEqual({ bluesky: "@me.bsky.social", x: "hand-off" });
    expect(m.networks).toEqual(["bluesky", "x"]);
    expect(JSON.stringify(m)).not.toContain("abcd-efgh");
    expect(JSON.stringify(m)).not.toContain("sealed");
    await svc.create(buyer, body());
    await svc.create(buyer, body());
    expect(await err(svc.create(buyer, body()))).toEqual([429, "too_many"]);
  });

  test("a run reads the site, writes, publishes, leaves a card and charges 2x cost once", async () => {
    const s = setup();
    const m = await s.svc.create(buyer, body());
    expect(await s.svc.tick()).toBe(1);
    expect(await s.svc.tick()).toBe(0); // not due again until tomorrow
    expect(s.llmCalls.map((c) => c.subject)).toEqual(["cp_sub_1", "cp_sub_1"]);
    expect(s.posted).toHaveLength(1);
    expect(JSON.parse(s.posted[0]!.body).record.text).toBe("Acme widgets are fast. https://acme.example");
    const v = await s.svc.get(buyer, m.id);
    const run = v.runs[0]!;
    expect(run.status).toBe("done");
    expect(run.posts.map((p) => [p.network, p.mode, p.url ?? p.link?.slice(0, 22)])).toEqual([
      ["bluesky", "auto", "https://bsky.app/profile/me.bsky.social/post/rk1"],
      ["x", "handoff", "https://x.com/intent/p"],
    ]);
    expect(run.posts[1]!.text).toBe("Fast widgets, from Acme https://acme.example");
    // 4500 in + 500 out at the posted price, 90 s of server time.
    expect(run.inference_usd).toBeCloseTo(0.000195, 9);
    expect(run.host_usd).toBeCloseTo(0.0005, 9);
    expect(run.fee_usd).toBeCloseTo(0.001195, 9);
    expect(run.paid_usd).toBeCloseTo(2 * run.cost_usd, 9);
    expect(s.charges).toEqual([{ subject: "cp_sub_1", idem_key: `mkt:${m.id}:run:${run.id}`, kind: "rent.marketer", cost_usd: run.fee_usd, meta: expect.anything() } as never]);
    expect(v.spent_usd).toBeCloseTo(run.paid_usd, 9);
    expect(v.cost_usd).toBeCloseTo(run.cost_usd, 9);
    expect(run.report).toContain("you paid");
    expect(run.report).not.toContain("—");
    expect(Date.parse(v.next_run_at!) - Date.parse(run.started_at)).toBe(86_400_000);

    // Tomorrow: the brief is reused (one model call), earlier posts' engagement is in the report.
    s.advance(86_400_000);
    expect(await s.svc.tick()).toBe(1);
    const v2 = await s.svc.get(buyer, m.id);
    expect(s.llmCalls).toHaveLength(3);
    expect(v2.runs[0]!.report).toContain("4 likes, 1 reposts, 2 replies");
    expect(v2.runs[1]!.posts[0]!.stats).toEqual({ likes: 4, reposts: 1, replies: 2 });
    expect(s.charges).toHaveLength(2);
  });

  test("a step answered by a paid fallback is a named cost line and is charged at 2x inside the fee", async () => {
    const s = setup({ fallbackPosts: true, fallbackPrice: { input_per_m_usd: 0.1, output_per_m_usd: 0.5 } });
    const m = await s.svc.create(buyer, body());
    await s.svc.tick();
    const run = (await s.svc.get(buyer, m.id)).runs[0]!;
    expect(run.status).toBe("done");
    // Only the brief ran on the network (3000 in + 200 out).
    expect(run.tokens).toEqual({ prompt: 3000, completion: 200 });
    expect(run.inference_usd).toBeCloseTo((3000 * 0.03 + 200 * 0.12) / 1e6, 9);
    expect(run.fallback_usd).toBeCloseTo(FALLBACK_COST, 9);
    expect(run.fallback).toBe(FALLBACK_LINE);
    expect(run.cost_usd).toBeCloseTo(run.inference_usd + FALLBACK_COST + run.host_usd, 9);
    expect(run.fee_usd).toBeCloseTo(2 * run.cost_usd - run.inference_usd, 9);
    expect(run.paid_usd).toBeCloseTo(2 * run.cost_usd, 9);
    expect(s.charges).toHaveLength(1);
    expect(s.charges[0]!.cost_usd).toBeCloseTo(run.fee_usd, 9);
    expect(run.report).toContain(FALLBACK_LINE);
  });

  test("nothing ran, nothing charged", async () => {
    const s = setup({ page: false });
    const m = await s.svc.create(buyer, body());
    await s.svc.tick();
    const v = await s.svc.get(buyer, m.id);
    expect(v.runs[0]!.status).toBe("skipped");
    expect(v.runs[0]!.fee_usd).toBe(0);
    expect(v.runs[0]!.report).toContain("Nothing ran, nothing charged.");
    expect(s.charges).toHaveLength(0);
    expect(s.llmCalls).toHaveLength(0);
    expect(v.spent_usd).toBe(0);
    expect(v.status).toBe("active");
  });

  test("a model that writes no usable posts is still billed for the tokens it used, and nothing is posted", async () => {
    const s = setup({ llmFails: "garbage" });
    const m = await s.svc.create(buyer, body());
    await s.svc.tick();
    const v = await s.svc.get(buyer, m.id);
    expect(v.runs[0]!.status).toBe("failed");
    expect(s.posted).toHaveLength(0);
    expect(s.charges).toHaveLength(1);
  });

  test("out of balance for inference or the fee pauses it", async () => {
    const a = setup({ llmFails: "balance" });
    const m = await a.svc.create(buyer, body());
    await a.svc.tick();
    const v = await a.svc.get(buyer, m.id);
    expect(v.status).toBe("paused");
    expect(a.charges).toHaveLength(0);

    const b = setup({ funds: 0 });
    const m2 = await b.svc.create(buyer, body());
    await b.svc.tick();
    const v2 = await b.svc.get(buyer, m2.id);
    expect(v2.status).toBe("paused");
    expect(v2.error).toContain("could not be charged");
    expect(v2.runs[0]!.charged).toBe(false);

    // A low balance at run time pauses it before anything runs.
    const c = setup();
    const m3 = await c.svc.create(buyer, body());
    c.setBalance(0.01);
    expect(await c.svc.tick()).toBe(0);
    const v3 = await c.svc.get(buyer, m3.id);
    expect(v3.status).toBe("paused");
    expect(v3.runs).toHaveLength(0);
    expect(c.llmCalls).toHaveLength(0);
  });

  test("the spend cap stops it before a run could cross it", async () => {
    const s = setup({ price: { input_per_m_usd: 2, output_per_m_usd: 2 } });
    const m = await s.svc.create(buyer, body({ cap_usd: 0.5 }));
    // Worst case at $2/M is ~$0.04 a run: run until the next one would not fit.
    for (let i = 0; i < 120; i++) {
      await s.svc.tick();
      s.advance(86_400_000);
    }
    const v = await s.svc.get(buyer, m.id);
    expect(v.status).toBe("capped");
    expect(v.spent_usd).toBeLessThanOrEqual(0.5);
    expect(await err(s.svc.control(buyer, m.id, { action: "resume" }))).toEqual([409, "at_cap"]);
    const raised = await s.svc.control(buyer, m.id, { action: "cap", cap_usd: 5 });
    expect(raised.status).toBe("active");
  });

  test("pause, resume, run now, hand-off done, stop deletes the sign-ins", async () => {
    const s = setup();
    const m = await s.svc.create(buyer, body());
    expect(await err(s.svc.get({ id: "u9", coinpay_sub: "x" }, m.id))).toEqual([404, "not_found"]);
    await s.svc.tick();
    expect(await err(s.svc.control(buyer, m.id, { action: "run" }))).toEqual([429, "slow_down"]);
    s.advance(11 * 60_000);
    const now = await s.svc.control(buyer, m.id, { action: "run" });
    expect(Date.parse(now.next_run_at!)).toBeLessThanOrEqual(Date.now() + 1e12);
    expect((await s.svc.control(buyer, m.id, { action: "pause" })).status).toBe("paused");
    expect(await s.svc.tick()).toBe(0);
    expect((await s.svc.control(buyer, m.id, { action: "resume" })).status).toBe("active");
    const v = await s.svc.get(buyer, m.id);
    const run = v.runs[0]!;
    const done = await s.svc.control(buyer, m.id, { action: "handoff_done", run: run.id, index: 1 });
    expect(done.runs[0]!.posts[1]!.done).toBe(true);
    expect(await err(s.svc.control(buyer, m.id, { action: "handoff_done", run: run.id, index: 0 }))).toEqual([404, "not_found"]);
    const stopped = await s.svc.control(buyer, m.id, { action: "stop" });
    expect(stopped.status).toBe("stopped");
    expect(await err(s.svc.control(buyer, m.id, { action: "explode" }))).toEqual([400, "bad_request"]);
  });

  test("a house account runs uncharged", async () => {
    const s = setup({ admin: true });
    await s.svc.create(buyer, body());
    await s.svc.tick();
    expect(s.charges).toHaveLength(0);
  });
});

describe("mcp", () => {
  test("rent_marketer needs confirm_charge", async () => {
    const s = setup();
    expect(MARKETER_TOOLS.map((t) => t.name)).toEqual(["rent_marketer", "list_marketers", "marketer_status", "marketer_control"]);
    const no = await marketerTool("rent_marketer", { urls: ["https://acme.example"], handoff: ["x"] }, buyer, s.svc);
    expect(no.isError).toBe(true);
    expect(no.text).toContain("2x");
    const yes = await marketerTool("rent_marketer", { urls: ["https://acme.example"], handoff: ["x"], confirm_charge: true }, buyer, s.svc);
    expect(yes.isError).toBeUndefined();
    const id = JSON.parse(yes.text).id;
    expect((await marketerTool("marketer_status", { id }, buyer, s.svc)).text).toContain(id);
    expect(JSON.parse((await marketerTool("list_marketers", {}, buyer, s.svc)).text)).toHaveLength(1);
    expect(JSON.parse((await marketerTool("marketer_control", { id, action: "pause" }, buyer, s.svc)).text).status).toBe("paused");
    for (const t of MARKETER_TOOLS) expect(t.description).not.toContain("—");
  });
});
