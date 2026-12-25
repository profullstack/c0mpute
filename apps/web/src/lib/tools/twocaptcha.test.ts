import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { Database } from "bun:sqlite";
import type { Sql } from "../chat/store";
import { buildTask, pollTiming, priceFor, solveWith2Captcha, TWOCAPTCHA_MAX_USD } from "./twocaptcha";
import { filterTools, fromMcpName, publicTool, resolveTool, toolByName, toolEnabled, TOOLS } from "./catalog";
import { createToolStore } from "./store";
import { executeTool, type ServiceDeps } from "./service";
import { ToolError } from "./errors";
import { nopechaTiming } from "./providers/nopecha";

const realSleep = pollTiming.sleep;
beforeAll(() => {
  pollTiming.sleep = async () => {};
});
afterAll(() => {
  pollTiming.sleep = realSleep;
});

// Built at runtime so secret scanners do not flag it.
const KEY = ["test", "2cap", "key"].join("-");
type Call = { url: string; body: Record<string, unknown> };

function fake2Captcha(script: Array<Record<string, unknown>>) {
  const calls: Call[] = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init.body)) });
    const next = script.shift() ?? { errorId: 1, errorCode: "ERROR_UNKNOWN" };
    return Response.json(next);
  }) as unknown as typeof fetch;
  return { f, calls };
}

describe("twocaptcha", () => {
  test("catalog: paid only, 3x the dearest kind, gated on TWOCAPTCHA_API_KEY, not in a bare *", () => {
    const t = toolByName("captcha-buster.solve")!;
    expect(t).toBeDefined();
    expect(t.paid_only).toBe(true);
    expect(t.price_usd).toBe(TWOCAPTCHA_MAX_USD);
    expect(TWOCAPTCHA_MAX_USD).toBe(0.00897);
    expect(toolEnabled(t, () => "")).toBe(false);
    expect(toolEnabled(t, (n) => (n === "TWOCAPTCHA_API_KEY" ? KEY : ""))).toBe(true);
    expect(publicTool(t, () => "")).toMatchObject({ paid_only: true, status: "coming soon" });
    expect(filterTools(TOOLS, { patterns: ["*"] }).map((x) => x.name)).not.toContain("captcha-buster.solve");
    expect(filterTools(TOOLS, { patterns: ["captcha-buster"] }).map((x) => x.name)).toEqual(["captcha-buster.solve"]);
    expect(filterTools(TOOLS, {}).map((x) => x.name)).toContain("captcha-buster.solve");
  });

  test("tasks: each kind maps to its 2Captcha task type; bad args refused", () => {
    expect(buildTask({ kind: "recaptcha_v2", website_url: "https://a.example/login", site_key: "6Lc", invisible: true }).task).toEqual({ type: "RecaptchaV2TaskProxyless", websiteURL: "https://a.example/login", websiteKey: "6Lc", isInvisible: true });
    expect(buildTask({ kind: "recaptcha_v3", website_url: "https://a.example/", site_key: "6Lc", action: "login", min_score: 0.99 }).task).toMatchObject({ type: "RecaptchaV3TaskProxyless", minScore: 0.9, pageAction: "login" });
    expect(buildTask({ kind: "hcaptcha", website_url: "https://a.example/", site_key: "abc" }).task.type).toBe("HCaptchaTaskProxyless");
    expect(buildTask({ kind: "turnstile", website_url: "https://a.example/", site_key: "0x4", action: "x", cdata: "y" }).task).toMatchObject({ type: "TurnstileTaskProxyless", action: "x", data: "y" });
    expect(buildTask({ kind: "image", image_base64: "data:image/png;base64,iVBORw0KGgo=", numeric: "digits" }).task).toEqual({ type: "ImageToTextTask", body: "iVBORw0KGgo=", numeric: 1 });
    expect(() => buildTask({ kind: "funcaptcha" })).toThrow(ToolError);
    expect(() => buildTask({ kind: "turnstile", website_url: "ftp://x", site_key: "k" })).toThrow(/website_url/);
    expect(() => buildTask({ kind: "turnstile", website_url: "https://x.example/" })).toThrow(/site_key/);
    expect(() => buildTask({ kind: "image", image_base64: "<script>" })).toThrow(/base64/);
  });

  test("price: 3x what 2Captcha billed, the kind's ceiling when it says nothing, capped", () => {
    expect(priceFor("turnstile", "0.00145")).toBe(0.00435);
    expect(priceFor("image", undefined)).toBe(0.003);
    expect(priceFor("recaptcha_v2", "0.05")).toBe(TWOCAPTCHA_MAX_USD);
  });

  test("solve: createTask, poll until ready, return the token and price", async () => {
    const { f, calls } = fake2Captcha([{ errorId: 0, taskId: 72345678 }, { errorId: 0, status: "processing" }, { errorId: 0, status: "ready", solution: { token: "0.TOKEN", userAgent: "UA" }, cost: "0.00145" }]);
    const r = await solveWith2Captcha({ kind: "turnstile", website_url: "https://a.example/", site_key: "0x4" }, { apiKey: KEY, net: { fetch: f } });
    expect(r).toMatchObject({ kind: "turnstile", solution: "0.TOKEN", extra: { userAgent: "UA" }, task_id: "72345678", price_usd: 0.00435 });
    expect(calls.map((c) => c.url)).toEqual(["https://api.2captcha.com/createTask", "https://api.2captcha.com/getTaskResult", "https://api.2captcha.com/getTaskResult"]);
    expect(calls[0].body.clientKey).toBe(KEY);
    expect(calls[1].body.taskId).toBe(72345678);
  });

  test("errors: unsolvable 422, our zero balance hidden as 503, bad site key 400", async () => {
    const run = (script: Array<Record<string, unknown>>) => solveWith2Captcha({ kind: "recaptcha_v2", website_url: "https://a.example/", site_key: "k" }, { apiKey: KEY, net: { fetch: fake2Captcha(script).f } });
    await expect(run([{ errorId: 0, taskId: 1 }, { errorId: 12, errorCode: "ERROR_CAPTCHA_UNSOLVABLE" }])).rejects.toMatchObject({ status: 422, code: "unsolvable" });
    const zero = await run([{ errorId: 10, errorCode: "ERROR_ZERO_BALANCE" }]).catch((e) => e);
    expect(zero).toMatchObject({ status: 503, code: "unavailable" });
    expect(String(zero.message)).not.toContain("BALANCE");
    await expect(run([{ errorId: 0, taskId: 1 }, { errorId: 1, errorCode: "ERROR_WRONG_GOOGLEKEY" }])).rejects.toMatchObject({ status: 400 });
  });

  test("timeout: gives up inside the route limit", async () => {
    let t = 0;
    const script = [{ errorId: 0, taskId: 1 }, ...Array.from({ length: 50 }, () => ({ errorId: 0, status: "processing" }))];
    const { f } = fake2Captcha(script);
    await expect(solveWith2Captcha({ kind: "hcaptcha", website_url: "https://a.example/", site_key: "k" }, { apiKey: KEY, net: { fetch: f }, now: () => t, sleep: async (ms) => void (t += ms) })).rejects.toMatchObject({ status: 504 });
    expect(t).toBeLessThanOrEqual(110_000);
  });
});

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

describe("captcha-buster.solve through executeTool", () => {
  const charges: Array<{ cost_usd: number }> = [];
  const mk = (fetchImpl: typeof fetch): ServiceDeps => ({
    store: createToolStore(memSql(), { key: randomBytes(32) }),
    env: (n) => (n === "TWOCAPTCHA_API_KEY" ? KEY : ""),
    charge: async (_s, body) => {
      charges.push({ cost_usd: body.cost_usd });
      return { charged: true, balance_usd: 1 };
    },
    balance: async () => 5,
    fetch: fetchImpl,
    freePerDay: 25,
  });
  const caller = { owner: "sub_2c", subject: "sub_2c", connections: true };

  test("never free: the first call of the day is charged 3x 2Captcha's cost", async () => {
    const { f } = fake2Captcha([{ errorId: 0, taskId: 5 }, { errorId: 0, status: "ready", solution: { gRecaptchaResponse: "03A" }, cost: "0.00299" }]);
    const r = await executeTool(mk(f), caller, { tool: "captcha-buster.solve", args: { kind: "recaptcha_v2", website_url: "https://a.example/", site_key: "6Lc" }, via: "api" });
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error("expected ok");
    expect(r.free).toBe(false);
    expect(r.cost_usd).toBe(0.00897);
    expect(charges.at(-1)?.cost_usd).toBe(0.00897);
  });

  test("a failed solve is not charged; no account means 402, not a free call", async () => {
    const n = charges.length;
    const { f } = fake2Captcha([{ errorId: 0, taskId: 6 }, { errorId: 12, errorCode: "ERROR_CAPTCHA_UNSOLVABLE" }]);
    const r = await executeTool(mk(f), caller, { tool: "captcha-buster.solve", args: { kind: "turnstile", website_url: "https://a.example/", site_key: "0x4" }, via: "api" });
    expect(r.ok).toBe(false);
    expect(charges.length).toBe(n);
    const anon = await executeTool(mk(f), { owner: "c0mpute:u1", subject: null, connections: true }, { tool: "captcha-buster.solve", args: { kind: "turnstile", website_url: "https://a.example/", site_key: "0x4" }, via: "api" });
    expect(anon).toMatchObject({ ok: false, status: 402 });
  });

  test("old names still work: twocaptcha.solve by name, pattern and MCP name", async () => {
    expect(toolByName("twocaptcha.solve")?.name).toBe("captcha-buster.solve");
    expect(fromMcpName("twocaptcha_solve")?.name).toBe("captcha-buster.solve");
    expect(fromMcpName("captcha-buster_solve")?.name).toBe("captcha-buster.solve");
    for (const p of ["twocaptcha.*", "capsolver.solve", "captcha-buster.*", "*.solve"]) expect(filterTools(TOOLS, { patterns: [p] }).map((x) => x.name)).toContain("captcha-buster.solve");
    const { f } = fake2Captcha([{ errorId: 0, taskId: 5 }, { errorId: 0, status: "ready", solution: { token: "t" }, cost: "0.00145" }]);
    const r = await executeTool(mk(f), caller, { tool: "twocaptcha.solve", args: { kind: "turnstile", website_url: "https://a.example/", site_key: "0x4" }, via: "api" });
    expect(r).toMatchObject({ ok: true, cost_usd: 0.00435, result: { provider: "2captcha", solution: "t" } });
  });

  test("one listing: capsolver and nopecha are providers of captcha-buster, on the caller's own key", async () => {
    expect(TOOLS.some((t) => /^(capsolver|nopecha|twocaptcha)\./.test(t.name))).toBe(false);
    expect(resolveTool("captcha-buster.solve", { provider: "nopecha" })).toMatchObject({ name: "nopecha.solve", needs_connection: true, price_usd: 0.001 });
    expect(resolveTool("captcha-buster.solve", {})?.name).toBe("captcha-buster.solve");
    const args = { kind: "hcaptcha", website_url: "https://a.example/", site_key: "k", provider: "nopecha" };
    const none = await executeTool(mk(fake2Captcha([]).f), caller, { tool: "captcha-buster.solve", args, via: "api" });
    expect(none).toMatchObject({ ok: false, code: "no_connection" });
    const bad = await executeTool(mk(fake2Captcha([]).f), caller, { tool: "captcha-buster.solve", args: { ...args, provider: "other" }, via: "api" });
    expect(bad).toMatchObject({ ok: false, status: 400 });

    nopechaTiming.pollMs = 0;
    const seen: string[] = [];
    const replies = [Response.json({ data: "job1" }), Response.json({ error: 14, message: "Incomplete job" }, { status: 409 }), Response.json({ data: "TOKEN" })];
    const deps = mk((async (url: string, init: RequestInit) => {
      seen.push(`${init.method} ${url}`);
      expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${KEY}`);
      return replies.shift()!;
    }) as unknown as typeof fetch);
    await deps.store.add({ owner: caller.owner, provider: "nopecha", label: "n", auth_kind: "token", secret: KEY, meta: {} });
    const r = await executeTool(deps, caller, { tool: "captcha-buster.solve", args, via: "api" });
    expect(r).toMatchObject({ ok: true, result: { provider: "nopecha", solution: "TOKEN" } });
    expect(seen).toEqual(["POST https://api.nopecha.com/v1/token/hcaptcha", "GET https://api.nopecha.com/v1/token/hcaptcha?id=job1", "GET https://api.nopecha.com/v1/token/hcaptcha?id=job1"]);
  });
});
