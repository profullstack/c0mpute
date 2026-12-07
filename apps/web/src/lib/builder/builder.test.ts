import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { Sql } from "../chat/store";
import { BUILDER_TOOLS, builderTool } from "./mcp";
import {
  applyEdits,
  browserBoundTests,
  BuilderError,
  CHECK_CMD,
  cleanFilePath,
  ensureTestTarget,
  loosePick,
  MAX_PLAN_FILES,
  MAX_TOKENS,
  namedFiles,
  createBuilderService,
  extractCode,
  isCutOff,
  joinContinuation,
  OutOfBalance,
  relativeRoots,
  wholeLines,
  runMoney,
  siteFiles,
  startUsd,
  staticProblems,
  WRITER,
  type Charger,
  type ExecJob,
  type ExecOutcome,
  type LlmMessage,
} from "./service";
import { createBuilderStore, type Deploy } from "./store";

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

const PLAN = JSON.stringify({
  title: "Tip Jar",
  summary: "Splits a bill. Works offline.",
  surfaces: ["web", "pwa"],
  files: [
    { path: "public/index.html", purpose: "the page" },
    { path: "public/js/tip.js", purpose: "tip math" },
    { path: "public/style.css", purpose: "styles" },
    { path: "test/tip.test.js", purpose: "unit tests" },
    { path: "../etc/passwd", purpose: "nope" },
    { path: "server.js", purpose: "not allowed in v1" },
  ],
});

const FILES: Record<string, string> = {
  "public/index.html": '<!doctype html><html><head><link rel="stylesheet" href="style.css"></head><body><script type="module" src="js/tip.js"></script></body></html>',
  "public/js/tip.js": "export const tip = (bill, pct) => (bill * pct) / 100;",
  "public/style.css": "body{font-family:sans-serif}",
  "test/tip.test.js": 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { tip } from "../public/js/tip.js";\ntest("tip", () => assert.equal(tip(100, 15), 15));',
  "README.md": "# Tip Jar\n\nnpm test",
};

type Opts = { balance?: number | null; funds?: number; admin?: boolean; llmFails?: "balance"; price?: typeof PRICE | null; exec?: "fail-once" | "fail" | "no-host"; brokenHtml?: boolean; deployFails?: boolean; fallbackPlan?: boolean; cutTest?: boolean } & {
  /** The plan the model answers with, in place of PLAN. */
  plan?: string;
  /** Raw answers to "which files?" calls, in order; after them the usual answers. */
  picks?: string[];
  /** File bodies on top of FILES. */
  files?: Record<string, string>;
  /** The answer to an "edit this file" call. */
  edits?: string;
  /** Checks fail for as long as this file is in the app. */
  failWhile?: string;
};

function setup(o: Opts = {}) {
  let t = Date.parse("2026-12-01T00:00:00Z");
  const charges: { subject: string; idem_key: string; kind: string; cost_usd: number }[] = [];
  const seen = new Set<string>();
  let funds = o.funds ?? 100;
  const bal = o.balance === undefined ? 50 : o.balance;
  const charge: Charger = async (subject, body) => {
    if (seen.has(body.idem_key)) return { charged: true, balance_usd: funds };
    if (funds < body.cost_usd) return { charged: false, reason: "insufficient_balance", balance_usd: funds };
    seen.add(body.idem_key);
    funds -= body.cost_usd;
    charges.push({ subject, ...body });
    return { charged: true, balance_usd: funds };
  };
  const llmCalls: { subject: string; messages: LlmMessage[]; max: number }[] = [];
  const execs: { owner: string; ref: string; job: ExecJob }[] = [];
  const deploys: { userId: string; site: string; files: { path: string; type: string; text: string }[] }[] = [];
  let execN = 0;
  let fixedHtml = !o.brokenHtml;
  const store = createBuilderStore(memSql());
  const svc = createBuilderService({
    store,
    charge,
    balance: async () => bal,
    isAdmin: async () => o.admin === true,
    llm: async (subject, messages, max) => {
      llmCalls.push({ subject, messages, max });
      t += 10_000;
      if (o.llmFails === "balance") throw new OutOfBalance("your balance cannot pay for inference");
      const sys = messages[0]!.content;
      const user = messages[1]!.content;
      if (sys.includes("planning a small app") && o.fallbackPlan)
        return { text: `\`\`\`json\n${PLAN}\n\`\`\``, model: "gpt-5-mini-2025-08-07", prompt_tokens: 800, completion_tokens: 900, provider: "openai", cost_usd: 0.002, cost_line: "fallback: openai gpt-5-mini-2025-08-07, 1700 tokens (800 in, 900 out) at list price, $0.002000" };
      if (sys.includes("planning a small app")) return { text: `<think>ok</think>\`\`\`json\n${o.plan ?? PLAN}\n\`\`\``, model: "qwen3:4b", prompt_tokens: 800, completion_tokens: 300 };
      if (sys.includes("Decide which files to write") && o.picks?.length) return { text: o.picks.shift()!, model: "qwen3:4b", prompt_tokens: 500, completion_tokens: 40 };
      if (sys.includes("changing one file")) return { text: o.edits ?? "I would rather not.", model: "qwen3:4b", prompt_tokens: 2500, completion_tokens: 80 };
      if (sys.includes("Decide which files to write")) {
        if (user.includes("change the owner asked for")) return { text: '{"files": [{"path": "public/js/tip.js", "purpose": "round to cents"}], "delete": []}', model: "qwen3:4b", prompt_tokens: 500, completion_tokens: 40 };
        fixedHtml = true;
        return { text: '{"files": [{"path": "public/index.html", "purpose": "fix the links"}]}', model: "qwen3:4b", prompt_tokens: 600, completion_tokens: 30 };
      }
      if (sys.includes("finishing one file")) {
        // The continuation repeats the last line it was shown, as models do.
        return { text: '```js\nimport { tip } from "../public/js/tip.js";\ntest("tip", () => assert.equal(tip(100, 15), 15));\n```', model: "qwen3:4b", prompt_tokens: 900, completion_tokens: 60 };
      }
      const path = /Write the complete file (\S+)/.exec(user)![1]!;
      if (o.cutTest && path === "test/tip.test.js") {
        // Out of output mid-file: the fence never closes and the last line is half written.
        return { text: '```js\nimport { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { tip } from "../public/js/tip.js";\ntest("tip", () => assert.eq', model: "qwen3:4b", prompt_tokens: 1000, completion_tokens: 6000, finish_reason: "length" };
      }
      let body = o.files?.[path] ?? FILES[path] ?? "x";
      if (path === "public/index.html" && !fixedHtml) body = '<!doctype html><script src="js/missing.js"></script>';
      return { text: `Here it is:\n\`\`\`${path.split(".").pop()}\n${body}\n\`\`\`\nDone.`, model: "qwen3:4b", prompt_tokens: 1000, completion_tokens: 200 };
    },
    price: async () => (o.price === undefined ? PRICE : o.price),
    models: ["qwen3:4b"],
    exec: async (owner, ref, job): Promise<ExecOutcome> => {
      execs.push({ owner, ref, job });
      execN++;
      t += 5_000;
      if (o.exec === "no-host") return { started: false, exit_code: null, stdout: "", stderr: "", duration_ms: 0, timed_out: false, error: "no_host: no exec host is online" };
      const has = (path: string) => (JSON.parse(job.stdin) as { path: string }[]).some((f) => f.path === path);
      const fail = o.exec === "fail" || (o.exec === "fail-once" && execN === 1) || (!!o.failWhile && has(o.failWhile));
      return { started: true, exit_code: fail ? 1 : 0, stdout: fail ? "not ok 1 - tip\n# fail 1" : "ok 1 - tip\n# pass 1", stderr: "", duration_ms: 3400, timed_out: false, error: null };
    },
    deploy: async (userId, site, files): Promise<Deploy> => {
      deploys.push({ userId, site, files });
      if (o.deployFails) throw new Error("no hosting node linked");
      return { site, push_id: "p_1", status: "queued", url: null, error: null };
    },
    deployStatus: async (_u, site) => (deploys.length ? { site, push_id: "p_1", status: "live", url: `https://gateway.c0mpute.com/s/abc/`, error: null } : null),
    hostUsdPerHour: 0.02,
    boxUsdPerHour: 0.01,
    topUpUrl: "https://c0mpute.com/checkout",
    now: () => new Date(t),
  });
  return { svc, store, charges, llmCalls, execs, deploys, advance: (ms: number) => (t += ms), funds: () => funds };
}

const err = async (p: Promise<unknown>) => p.then(() => null, (e: BuilderError) => [e.status, e.code]);
const DESC = "A tip calculator PWA: bill, tip percent, split between people.";

describe("money", () => {
  test("the renter pays exactly 2x every cost line: the tokens to the network, the rest as the fee", () => {
    const m = runMoney({ prompt_tokens: 10_000, completion_tokens: 2000, price: PRICE, model: "qwen3:4b", seconds: 360, hostUsdPerHour: 0.02, boxSeconds: 36, boxUsdPerHour: 0.01 });
    expect(m.inference_usd).toBeCloseTo(0.00054, 9);
    expect(m.host_usd).toBeCloseTo(0.002, 9);
    expect(m.box_usd).toBeCloseTo(0.0001, 9);
    expect(m.deploy_usd).toBe(0);
    expect(m.cost_usd).toBeCloseTo(0.00264, 9);
    expect(m.inference_usd + m.fee_usd).toBeCloseTo(2 * m.cost_usd, 9);
    expect(m.total_usd).toBeCloseTo(0.00528, 9);
    expect(m.lines.map((l) => l.item)).toEqual(["inference", "workspace", "containers", "deploy"]);
    expect(m.lines.reduce((n, l) => n + l.cost_usd, 0)).toBeCloseTo(m.cost_usd, 9);
    expect(startUsd(PRICE, 0.02)).toBeGreaterThan(0);
  });

  test("a paid fallback is its own named line and the fee charges it twice", () => {
    const m = runMoney({ prompt_tokens: 10_000, completion_tokens: 2000, price: PRICE, model: "qwen3:4b", seconds: 360, hostUsdPerHour: 0.02, boxSeconds: 36, boxUsdPerHour: 0.01, fallbackUsd: 0.002, fallbackDetail: "fallback: openai gpt-5-mini, 1700 tokens" });
    expect(m.lines.map((l) => l.item)).toEqual(["inference", "fallback", "workspace", "containers", "deploy"]);
    expect(m.lines[1]).toEqual({ item: "fallback", detail: "fallback: openai gpt-5-mini, 1700 tokens", cost_usd: 0.002 });
    expect(m.cost_usd).toBeCloseTo(0.00264 + 0.002, 9);
    expect(m.fee_usd).toBeCloseTo(2 * m.cost_usd - m.inference_usd, 9);
    expect(m.inference_usd + m.fee_usd).toBeCloseTo(2 * m.cost_usd, 9);
    // The cap bar rises with a dearer paid fallback.
    expect(startUsd(PRICE, 0.02, { input_per_m_usd: 1.25, output_per_m_usd: 10 })).toBeGreaterThan(startUsd(PRICE, 0.02));
  });
});

describe("helpers", () => {
  test("extractCode takes the fenced file, drops think blocks, survives a cut-off fence", () => {
    expect(extractCode("<think>hm</think>sure\n```js\nconst a = 1;\n```\nbye")).toBe("const a = 1;\n");
    expect(extractCode("```html\n<p>cut")).toBe("<p>cut\n");
    expect(extractCode("plain")).toBe("plain\n");
  });
  test("a cut-off answer is spotted, trimmed to whole lines and joined without the repeated seam", () => {
    expect(isCutOff("```js\nconst a = 1;\nconst b")).toBe(true);
    expect(isCutOff("<think>hm</think>```js\nconst a = 1;\n```\nDone.")).toBe(false);
    expect(isCutOff("const a = 1;")).toBe(false);
    expect(wholeLines("const a = 1;\nconst b = 2;\nconst c")).toBe("const a = 1;\nconst b = 2;\n");
    expect(wholeLines("const c")).toBe("");
    expect(joinContinuation("a\nb\nc\n", "b\nc\nd\ne\n")).toBe("a\nb\nc\nd\ne\n");
    expect(joinContinuation("a\nb\n", "c\nd")).toBe("a\nb\nc\nd\n");
    // Blank lines alone are not a repeat worth dropping.
    expect(joinContinuation("a\n\n", "\nb\n")).toBe("a\nb\n");
  });

  test("root references become relative, because hosting serves a site under /s/<id>/", () => {
    const r = relativeRoots([
      { path: "public/index.html", text: '<link rel="stylesheet" href="/app.css"><a href="/">home</a><a href="/#menu">menu</a><a href="//cdn.example/x.js">x</a><a href="https://example.com/">e</a><script type="module">import { a } from "/js/menu.js";\nnavigator.serviceWorker.register("/sw.js");</script>' },
      { path: "public/js/menu.js", text: 'import { b } from "/js/data.js";\nimport "/js/side.js";\nconst m = await import("/js/data.js");\nnavigator.serviceWorker.register("/sw.js");\nfetch("/data/menu.json");\n"a/b".split("/");\nfetch("/api/nope");' },
      { path: "public/js/data.js", text: "export const b = 1;" },
      { path: "public/js/side.js", text: "" },
      { path: "public/data/menu.json", text: "[]" },
      { path: "public/sw.js", text: 'const FILES = ["/", "/index.html", "/app.css"];' },
      { path: "public/app.css", text: 'body{background:url("/img/bg.svg")} a{background:url(data:image/png;base64,AA)}' },
      { path: "public/manifest.webmanifest", text: '{"name":"x","start_url":"/","scope":"/","icons":[{"src":"/icons/icon.svg"}]}' },
      { path: "test/menu.test.js", text: 'import { b } from "../public/js/data.js"; const p = "/app.css";' },
    ]);
    const get = (p: string) => r.files.find((f) => f.path === p)!.text;
    expect(get("public/index.html")).toBe('<link rel="stylesheet" href="app.css"><a href="./">home</a><a href="./#menu">menu</a><a href="//cdn.example/x.js">x</a><a href="https://example.com/">e</a><script type="module">import { a } from "./js/menu.js";\nnavigator.serviceWorker.register("sw.js");</script>');
    // Imports are relative to the module; register and fetch are relative to the page. A path that is no file of ours is left alone.
    expect(get("public/js/menu.js")).toBe('import { b } from "./data.js";\nimport "./side.js";\nconst m = await import("./data.js");\nnavigator.serviceWorker.register("sw.js");\nfetch("data/menu.json");\n"a/b".split("/");\nfetch("/api/nope");');
    expect(get("public/sw.js")).toBe('const FILES = ["/", "index.html", "app.css"];');
    expect(get("public/app.css")).toBe('body{background:url("img/bg.svg")} a{background:url(data:image/png;base64,AA)}');
    expect(JSON.parse(get("public/manifest.webmanifest"))).toEqual({ name: "x", start_url: "./", scope: "./", icons: [{ src: "icons/icon.svg" }] });
    expect(get("test/menu.test.js")).toContain('"/app.css"');
    expect(r.changed).toBeGreaterThan(10);
    // Already relative: nothing to do, the same objects back.
    expect(relativeRoots(r.files).changed).toBe(0);
  });

  test("staticProblems finds a service worker that is registered but was never written", () => {
    const page = { path: "public/index.html", text: "<!doctype html>" };
    const reg = { path: "public/js/pwa.js", text: 'navigator.serviceWorker.register("sw.js");' };
    expect(staticProblems([page, reg])).toEqual(["public/js/pwa.js registers the service worker sw.js but public/sw.js does not exist"]);
    expect(staticProblems([page, reg, { path: "public/sw.js", text: "" }])).toEqual([]);
  });

  test("cleanFilePath keeps the app inside public/, test/ and README.md", () => {
    expect(cleanFilePath("public/index.html")).toBe("public/index.html");
    expect(cleanFilePath("./public/js/a.js")).toBe("public/js/a.js");
    expect(cleanFilePath("test/a.test.js")).toBe("test/a.test.js");
    expect(cleanFilePath("README.md")).toBe("README.md");
    for (const bad of ["../x", "public/../../x", "server.js", "package.json", "public/.env", "test/helper.js", "/etc/passwd", "public/a/b/c/d/e.js"]) expect(cleanFilePath(bad)).toBeNull();
  });
  test("staticProblems finds a missing home page, dead links, bad JSON and bad imports", () => {
    const ok = Object.entries(FILES).map(([path, text]) => ({ path, text }));
    expect(staticProblems(ok)).toEqual([]);
    const bad = [
      { path: "public/index.html", text: '<a href="about.html">x</a><img src="/img/a.png"><a href="https://x.dev">ok</a><a href="#top">ok</a>' },
      { path: "public/manifest.webmanifest", text: "{nope" },
      { path: "public/js/a.js", text: 'import { b } from "./b.js";' },
    ];
    const p = staticProblems(bad);
    expect(p.some((x) => x.includes("public/about.html"))).toBe(true);
    expect(p.some((x) => x.includes("public/img/a.png"))).toBe(true);
    expect(p.some((x) => x.includes("not valid JSON"))).toBe(true);
    expect(p.some((x) => x.includes("public/js/b.js"))).toBe(true);
    expect(staticProblems([{ path: "README.md", text: "" }])[0]).toContain("index.html is missing");
  });
  test("siteFiles serves public/ at the site root", () => {
    expect(siteFiles([{ path: "public/index.html", text: "x" }, { path: "test/a.test.js", text: "y" }, { path: "public/js/a.js", text: "z" }])).toEqual([
      { path: "index.html", type: "text/html", text: "x" },
      { path: "js/a.js", type: "text/javascript", text: "z" },
    ]);
  });
  test("the container script fits exec's env limit and never runs through a host shell variable it does not set", () => {
    expect(Buffer.byteLength(WRITER)).toBeLessThan(4096);
    expect(CHECK_CMD).toContain('node -e "$C0_WRITE"');
    expect(CHECK_CMD).toContain("node --test");
  });
});

describe("a build", () => {
  test("plans, writes, checks, deploys, and charges 2x cost once", async () => {
    const s = setup();
    const b = await s.svc.create(buyer, { description: DESC, name: "Tip Jar", cap_usd: 5 });
    expect(b.status).toBe("active");
    expect(b.queued).toBe(true);
    expect(b.site).toMatch(/^tip-jar-[a-f0-9]{6}$/);
    expect(await s.svc.tick({ wait: true })).toBe(1);

    const v = await s.svc.get(buyer, b.id);
    const r = v.runs[0]!;
    expect(r.status).toBe("done");
    expect(v.files.map((f) => f.path).sort()).toEqual(["README.md", "package.json", "public/index.html", "public/js/tip.js", "public/style.css", "test/tip.test.js"]);
    // The plan's unsafe paths were dropped; README was added.
    expect(v.plan!.files.map((f) => f.path)).not.toContain("server.js");
    expect(r.tests!.passed).toBe(true);
    expect(s.execs).toHaveLength(1);
    expect(s.execs[0]!.ref).toBe(`builder:${b.id}`);
    expect(s.execs[0]!.job.image).toBe("node");
    expect(JSON.parse(s.execs[0]!.job.stdin).map((f: { path: string }) => f.path)).toContain("package.json");
    expect(s.deploys).toHaveLength(1);
    expect(s.deploys[0]!.files.map((f) => f.path).sort()).toEqual(["index.html", "js/tip.js", "style.css"]);
    expect(v.url).toBe("https://gateway.c0mpute.com/s/abc/");

    // Money: one fee charge, 2x the sum of the cost lines.
    expect(s.charges).toHaveLength(1);
    expect(s.charges[0]!.kind).toBe("rent.builder");
    expect(s.charges[0]!.idem_key).toBe(`bld:${b.id}:run:${r.id}`);
    expect(r.costs.map((c) => c.item)).toEqual(["inference", "workspace", "containers", "deploy"]);
    const sum = r.costs.reduce((n, c) => n + c.cost_usd, 0);
    expect(r.cost_usd).toBeCloseTo(sum, 6);
    expect(r.paid_usd).toBeCloseTo(2 * r.cost_usd, 6);
    expect(r.costs.find((c) => c.item === "containers")!.cost_usd).toBeCloseTo((4 / 3600) * 0.01, 6);
    expect(v.spent_usd).toBeCloseTo(r.paid_usd, 6);
    expect(r.report).toContain("you paid");
    // Billed to the renter's subject, never an email.
    expect(s.llmCalls.every((c) => c.subject === "cp_sub_1")).toBe(true);
    expect(v.name).toBe("Tip Jar");
    expect(v.running).toBe(false);
    expect(v.queued).toBe(false);
    expect((await s.svc.files(buyer, b.id)).files.find((f) => f.path === "public/js/tip.js")!.text).toContain("export const tip");
  });

  test("a step answered by a paid fallback shows as a fallback line and is charged at 2x", async () => {
    const s = setup({ fallbackPlan: true });
    const b = await s.svc.create(buyer, { description: DESC, name: "Tip Jar", cap_usd: 5 });
    await s.svc.tick({ wait: true });
    const r = (await s.svc.get(buyer, b.id)).runs[0]!;
    expect(r.status).toBe("done");
    expect(r.costs.map((c) => c.item)).toEqual(["inference", "fallback", "workspace", "containers", "deploy"]);
    const fb = r.costs.find((c) => c.item === "fallback")!;
    expect(fb.cost_usd).toBeCloseTo(0.002, 9);
    expect(fb.detail).toContain("fallback: openai gpt-5-mini");
    const sum = r.costs.reduce((n, c) => n + c.cost_usd, 0);
    expect(r.cost_usd).toBeCloseTo(sum, 6);
    expect(r.paid_usd).toBeCloseTo(2 * r.cost_usd, 6);
    expect(s.charges[0]!.cost_usd).toBeCloseTo(r.fee_usd, 9);
    expect(r.fee_usd).toBeGreaterThan(2 * 0.002);
    expect(r.steps.some((x) => x.step === "fallback" && x.detail.includes("openai"))).toBe(true);
    // The network billed none of the plan's tokens.
    expect(r.tokens.prompt).toBeLessThan(s.llmCalls.length * 1000);
    expect(r.report).toContain("fallback: openai");
  });

  test("a file cut off at the model's output limit is continued from its last whole line, not kept half written", async () => {
    const s = setup({ cutTest: true });
    const b = await s.svc.create(buyer, { description: DESC });
    expect(await s.svc.tick({ wait: true })).toBe(1);
    const run = (await s.svc.get(buyer, b.id)).runs[0]!;
    const cont = s.llmCalls.filter((c) => c.messages[0]!.content.includes("finishing one file"));
    expect(cont.length).toBe(1);
    // It is shown the whole lines only, never the half-written one.
    expect(cont[0]!.messages[1]!.content).toContain('import { tip } from "../public/js/tip.js";\n```');
    expect(cont[0]!.messages[1]!.content).not.toContain("assert.eq\n");
    const sent = JSON.parse(s.execs[0]!.job.stdin) as { path: string; text: string }[];
    expect(sent.find((f) => f.path === "test/tip.test.js")!.text).toBe(FILES["test/tip.test.js"] + "\n");
    expect(run.steps.some((x) => x.step === "write" && x.detail.includes("cut off") && x.detail.includes("continuing"))).toBe(true);
    expect(run.status).toBe("done");
    expect(s.deploys.length).toBe(1);
  });

  test("a failing check gets fixed, re-checked and only then deployed", async () => {
    const s = setup({ brokenHtml: true, exec: "fail-once" });
    const b = await s.svc.create(buyer, { description: DESC });
    await s.svc.tick({ wait: true });
    const r = (await s.svc.get(buyer, b.id)).runs[0]!;
    expect(r.steps.some((x) => x.step === "fix")).toBe(true);
    expect(s.execs).toHaveLength(2);
    expect(r.tests!.passed).toBe(true);
    expect(s.deploys).toHaveLength(1);
    expect(r.costs.find((c) => c.item === "containers")!.cost_usd).toBeCloseTo((8 / 3600) * 0.01, 6);
  });

  test("checks that never pass are not deployed, and the run is still billed for what ran", async () => {
    const s = setup({ exec: "fail" });
    const b = await s.svc.create(buyer, { description: DESC });
    await s.svc.tick({ wait: true });
    const v = await s.svc.get(buyer, b.id);
    expect(s.deploys).toHaveLength(0);
    expect(v.runs[0]!.steps.at(-1)!.detail).toContain("not deployed");
    expect(s.execs).toHaveLength(3); // the first check plus two fix rounds
    expect(s.charges).toHaveLength(1);
  });

  test("no exec host: the site still ships (static check clean), no container time billed", async () => {
    const s = setup({ exec: "no-host" });
    const b = await s.svc.create(buyer, { description: DESC });
    await s.svc.tick({ wait: true });
    const r = (await s.svc.get(buyer, b.id)).runs[0]!;
    expect(r.tests!.ran).toBe(false);
    expect(s.deploys).toHaveLength(1);
    expect(r.costs.find((c) => c.item === "containers")!.cost_usd).toBe(0);
  });

  test("a change is its own metered run that rewrites only what it touches", async () => {
    const s = setup();
    const b = await s.svc.create(buyer, { description: DESC });
    await s.svc.tick({ wait: true });
    expect(await err(s.svc.control(buyer, b.id, { action: "run" }))).toEqual([400, "bad_request"]);
    s.advance(120_000);
    const before = s.llmCalls.length;
    const q = await s.svc.control(buyer, b.id, { action: "run", instruction: "round to cents" });
    expect(q.queued).toBe(true);
    await s.svc.tick({ wait: true });
    const v = await s.svc.get(buyer, b.id);
    expect(v.runs[0]!.kind).toBe("revise");
    expect(v.runs[0]!.instruction).toBe("round to cents");
    expect(s.llmCalls.length - before).toBe(2); // pick + one rewrite
    expect(s.charges).toHaveLength(2);
    expect(new Set(s.charges.map((c) => c.idem_key)).size).toBe(2);
    expect(v.request).toBeNull();
  });

  test("the spend cap stops a run before a step that could pass it", async () => {
    const s = setup({ price: { input_per_m_usd: 20, output_per_m_usd: 60 } });
    const b = await s.svc.create(buyer, { description: DESC, cap_usd: 1.5 });
    await s.svc.tick({ wait: true });
    const v = await s.svc.get(buyer, b.id);
    expect(v.status).toBe("capped");
    expect(v.error).toContain("spend cap");
    expect(v.spent_usd).toBeLessThanOrEqual(1.5);
    // It wrote some files, then stopped; what it wrote is kept.
    expect(v.runs[0]!.status).toBe("failed");
  });

  test("out of balance pauses; nothing billable ran, so nothing is charged", async () => {
    const s = setup({ llmFails: "balance" });
    const b = await s.svc.create(buyer, { description: DESC });
    await s.svc.tick({ wait: true });
    const v = await s.svc.get(buyer, b.id);
    expect(v.status).toBe("paused");
    expect(v.runs[0]!.status).toBe("skipped");
    expect(v.runs[0]!.report).toContain("Nothing ran, nothing charged");
    expect(s.charges).toHaveLength(0);
    expect(v.spent_usd).toBe(0);
  });

  test("a fee that cannot be charged pauses the builder", async () => {
    const s = setup({ funds: 0 });
    const b = await s.svc.create(buyer, { description: DESC });
    await s.svc.tick({ wait: true });
    const v = await s.svc.get(buyer, b.id);
    expect(v.status).toBe("paused");
    expect(v.runs[0]!.charged).toBe(false);
    expect(v.runs[0]!.paid_usd).toBeCloseTo(v.runs[0]!.costs[0]!.cost_usd, 9);
  });

  test("house accounts build uncharged", async () => {
    const s = setup({ admin: true, balance: 0 });
    const b = await s.svc.create(buyer, { description: DESC });
    await s.svc.tick({ wait: true });
    expect(s.charges).toHaveLength(0);
    expect((await s.svc.get(buyer, b.id)).runs[0]!.charge_error).toContain("house account");
  });
});

describe("create and control", () => {
  test("validation, balance and limits", async () => {
    const s = setup();
    expect(await err(s.svc.create({ id: "u2", coinpay_sub: null }, { description: DESC }))).toEqual([402, "no_account"]);
    expect(await err(s.svc.create(buyer, { description: "too short" }))).toEqual([400, "bad_request"]);
    expect(await err(s.svc.create(buyer, { description: DESC, cap_usd: 0.1 }))).toEqual([400, "bad_request"]);
    expect(await err(setup({ balance: 0.1 }).svc.create(buyer, { description: DESC }))).toEqual([402, "insufficient_balance"]);
    for (let i = 0; i < 3; i++) await s.svc.create(buyer, { description: DESC });
    expect(await err(s.svc.create(buyer, { description: DESC }))).toEqual([429, "too_many"]);
  });

  test("a stack selection from profullstack.com is kept and shown to the model", async () => {
    const s = setup();
    const b = await s.svc.create(buyer, { description: DESC, stack: { name: "Tips", surfaces: ["web", "pwa", "cli"], modules: ["@profullstack/pwa"] } });
    expect(b.stack).toEqual({ name: "Tips", surfaces: ["web", "pwa", "cli"], modules: ["@profullstack/pwa"] });
    expect(b.name).toBe("Tips");
    await s.svc.tick({ wait: true });
    expect(s.llmCalls[0]!.messages[1]!.content).toContain("@profullstack/pwa");
  });

  test("other accounts cannot see or touch a builder", async () => {
    const s = setup();
    const b = await s.svc.create(buyer, { description: DESC });
    const other = { id: "u9", coinpay_sub: "cp_9" };
    expect(await err(s.svc.get(other, b.id))).toEqual([404, "not_found"]);
    expect(await err(s.svc.files(other, b.id))).toEqual([404, "not_found"]);
    expect(await err(s.svc.control(other, b.id, { action: "stop" }))).toEqual([404, "not_found"]);
  });

  test("pause holds the queued build; resume runs it; stop is final", async () => {
    const s = setup();
    const b = await s.svc.create(buyer, { description: DESC });
    expect((await s.svc.control(buyer, b.id, { action: "pause" })).status).toBe("paused");
    expect(await s.svc.tick({ wait: true })).toBe(0);
    expect((await s.svc.control(buyer, b.id, { action: "resume" })).queued).toBe(true);
    expect(await s.svc.tick({ wait: true })).toBe(1);
    expect((await s.svc.control(buyer, b.id, { action: "stop" })).status).toBe("stopped");
    expect(await err(s.svc.control(buyer, b.id, { action: "run", instruction: "x" }))).toEqual([409, "not_active"]);
  });

  test("a run cut off by a restart is marked failed and the builder freed", async () => {
    const s = setup();
    const b = await s.svc.create(buyer, { description: DESC });
    const at = new Date(Date.parse("2026-12-01T00:00:00Z")).toISOString();
    await s.store.update(b.id, { running_at: at, next_run_at: null });
    await s.store.insertRun({ ...(await s.svc.runOnce((await s.store.get(b.id))!)), id: "run_dead", status: "running" });
    await s.store.update(b.id, { running_at: at });
    s.advance(2 * 3600_000);
    await s.svc.tick({ wait: true });
    const v = await s.svc.get(buyer, b.id);
    expect(v.running).toBe(false);
    expect(v.error).toContain("interrupted");
    expect((await s.store.getRun("run_dead"))!.status).toBe("failed");
  });
});

describe("mcp", () => {
  test("rent_builder needs confirm_charge and passes the rest through", async () => {
    const s = setup();
    expect(BUILDER_TOOLS.map((t) => t.name)).toEqual(["rent_builder", "list_builders", "builder_status", "builder_files", "builder_control"]);
    const no = await builderTool("rent_builder", { description: DESC }, buyer, s.svc);
    expect(no.isError).toBe(true);
    expect(no.text).toContain("2x");
    const yes = await builderTool("rent_builder", { description: DESC, confirm_charge: true }, buyer, s.svc);
    expect(yes.isError).toBeUndefined();
    const id = JSON.parse(yes.text).id as string;
    expect((await builderTool("builder_status", { id }, buyer, s.svc)).text).toContain(id);
    expect((await builderTool("builder_status", { id: "bld_nope" }, buyer, s.svc)).isError).toBe(true);
  });
});

// Issue #719: follow-ups from a real build on the GPU-served 9B.
describe("issue 719", () => {
  const paths = Object.keys(FILES);

  test("loosePick reads a JSON answer cut off at the limit, and prose that names paths, but never a deletion", () => {
    const cutJson = '{"files": [{"path": "public/index.html", "purpose": "add the \\"install\\" button"}, {"path": "public/sw.js", "purpose": "cache the shell"}, {"path": "public/js/ap';
    expect(loosePick(cutJson, 8)).toEqual([
      { path: "public/index.html", purpose: 'add the "install" button' },
      { path: "public/sw.js", purpose: "cache the shell" },
    ]);
    expect(loosePick("I would change public/js/tip.js, and then test/tip.test.js. Nothing in ../etc/passwd.", 8).map((c) => c.path)).toEqual(["public/js/tip.js", "test/tip.test.js"]);
    expect(loosePick('{"files": [], "delete": ["test/tip.test.js"]', 8)).toEqual([]);
    expect(loosePick("<think>maybe public/index.html, maybe not", 8)).toEqual([]);
    expect(loosePick("public/a.js public/b.js public/c.js", 2)).toHaveLength(2);
  });

  test("namedFiles finds the app's files a request or a failure names", () => {
    expect(namedFiles("Make the heading in index.html bigger and round in tip.js.", paths, true)).toEqual(["public/index.html", "public/js/tip.js"]);
    expect(namedFiles("add public/sw.js and register it from js/tip.js", paths, true)).toEqual(["public/js/tip.js", "public/sw.js"]);
    // A failure names files by path only: "tip" or "style" in an error message is not a file.
    expect(namedFiles("not ok 1 - tip\n  at file:///work/app/test/tip.test.js:4:1\n  style is fine", paths)).toEqual(["test/tip.test.js"]);
    expect(namedFiles("make it nicer", paths, true)).toEqual([]);
    expect(namedFiles("see mytip.js and README.mdx", paths, true)).toEqual([]);
  });

  test("ensureTestTarget adds a test to a plan that lists none", () => {
    const withLogic = ensureTestTarget([
      { path: "public/index.html", purpose: "page" },
      { path: "public/js/app.js", purpose: "wires the page" },
      { path: "public/js/menu.js", purpose: "menu data" },
      { path: "README.md", purpose: "readme" },
    ]);
    expect(withLogic.added).toEqual(["test/menu.test.js"]);
    expect(withLogic.files.find((f) => f.path === "public/js/menu.js")!.purpose).toBe("menu data; no DOM access when imported, so its functions can be unit tested");
    expect(withLogic.files.at(-1)).toEqual({ path: "test/menu.test.js", purpose: "unit tests (node:test, node:assert/strict) for the pure functions public/js/menu.js exports" });
    // Only page-bound scripts: a small logic module is added too, ahead of them so they can import it.
    const pageOnly = ensureTestTarget([
      { path: "public/index.html", purpose: "page" },
      { path: "public/js/app.js", purpose: "wires the page" },
      { path: "public/sw.js", purpose: "offline" },
    ]);
    expect(pageOnly.added).toEqual(["public/js/logic.js", "test/logic.test.js"]);
    expect(pageOnly.files[0]!.path).toBe("public/js/logic.js");
    // A plan that has a test is left alone.
    const has = [{ path: "public/index.html", purpose: "" }, { path: "test/x.test.js", purpose: "" }];
    expect(ensureTestTarget(has)).toEqual({ files: has, added: [] });
    // A full plan makes room without losing the page, the readme or the test.
    const full = ensureTestTarget([{ path: "public/index.html", purpose: "" }, ...Array.from({ length: MAX_PLAN_FILES - 2 }, (_, i) => ({ path: `public/img/${i}.svg`, purpose: "" })), { path: "README.md", purpose: "" }]);
    expect(full.files).toHaveLength(MAX_PLAN_FILES);
    for (const p of ["public/index.html", "README.md", "public/js/logic.js", "test/logic.test.js"]) expect(full.files.some((f) => f.path === p)).toBe(true);
  });

  test("browserBoundTests spots tests of browser-only APIs and leaves pure ones", () => {
    const files = [
      { path: "test/tip.test.js", text: FILES["test/tip.test.js"]! },
      { path: "test/sw.test.js", text: 'import { test } from "node:test";\nglobalThis.caches = { open: async () => ({}) };\ntest("precache", async () => { const cache = await caches.open("v1"); await cache.put("/", 1); });' },
      { path: "test/worker.test.js", text: 'import "../public/sw.js";' },
      { path: "test/dom.test.js", text: 'globalThis.document = { querySelector() {} };\ndocument.querySelector("h1");' },
      { path: "public/sw.js", text: "self.addEventListener('install', () => {});" },
    ];
    expect(browserBoundTests(files)).toEqual(["test/sw.test.js", "test/worker.test.js", "test/dom.test.js"]);
    // A test of a script that itself needs a browser counts only when node said a browser global was missing.
    const page = [
      { path: "test/menu.test.js", text: 'import { items } from "../public/js/menu.js";' },
      { path: "public/js/menu.js", text: 'export const items = [];\ndocument.querySelector("#menu").textContent = items.join();' },
      { path: "test/tip.test.js", text: FILES["test/tip.test.js"]! },
      { path: "public/js/tip.js", text: FILES["public/js/tip.js"]! },
    ];
    expect(browserBoundTests(page, "not ok 1 - tip\nAssertionError: 15 !== 16")).toEqual([]);
    expect(browserBoundTests(page, "file:///work/app/public/js/menu.js:2\nReferenceError: document is not defined")).toEqual(["test/menu.test.js"]);
  });

  test("applyEdits applies edit blocks exactly, then by trimmed lines, and refuses anything unclear", () => {
    const file = "<main>\n  <h1>Tip Jar</h1>\n  <p>Split a bill.</p>\n  <p>Split a bill.</p>\n</main>\n";
    const block = (a: string, b: string) => `<<<<<<< SEARCH\n${a}\n=======\n${b}\n>>>>>>> REPLACE`;
    expect(applyEdits(file, `Sure:\n\`\`\`\n${block("  <h1>Tip Jar</h1>", "  <h1>Tip Jar Pro</h1>\n  <h2>New</h2>")}\n\`\`\``)).toEqual({
      text: "<main>\n  <h1>Tip Jar Pro</h1>\n  <h2>New</h2>\n  <p>Split a bill.</p>\n  <p>Split a bill.</p>\n</main>\n",
      edits: 1,
    });
    // Indentation the model got wrong still matches, line by line.
    expect(applyEdits(file, block("<h1>Tip Jar</h1>", "  <h1>Tips</h1>"))!.text).toContain("  <h1>Tips</h1>\n  <p>");
    // Two blocks; an empty replacement deletes.
    expect(applyEdits(file, `${block("  <h1>Tip Jar</h1>", "  <h1>A</h1>")}\n${block("<main>", "<main class=\"x\">")}`)!.edits).toBe(2);
    expect(applyEdits(file, "<<<<<<< SEARCH\n  <h1>Tip Jar</h1>\n=======\n>>>>>>> REPLACE")!.text).toBe("<main>\n  <p>Split a bill.</p>\n  <p>Split a bill.</p>\n</main>\n");
    // Matches twice, is not there, changes nothing, or is no edit block at all.
    expect(applyEdits(file, block("  <p>Split a bill.</p>", "  <p>x</p>"))).toBeNull();
    expect(applyEdits(file, block("  <h3>nope</h3>", "  <h3>x</h3>"))).toBeNull();
    expect(applyEdits(file, block("  <h1>Tip Jar</h1>", "  <h1>Tip Jar</h1>"))).toBeNull();
    expect(applyEdits(file, "```html\n<main></main>\n```")).toBeNull();
    // One bad block undoes the lot.
    expect(applyEdits(file, `${block("  <h1>Tip Jar</h1>", "  <h1>A</h1>")}\n${block("zzz", "y")}`)).toBeNull();
  });

  const built = async (o: Opts = {}) => {
    const s = setup(o);
    const b = await s.svc.create(buyer, { description: DESC });
    await s.svc.tick({ wait: true });
    s.advance(120_000);
    return { s, b };
  };
  const change = async (x: Awaited<ReturnType<typeof built>>, instruction: string) => {
    const before = x.s.llmCalls.length;
    await x.s.svc.control(buyer, x.b.id, { action: "run", instruction });
    await x.s.svc.tick({ wait: true });
    const v = await x.s.svc.get(buyer, x.b.id);
    return { v, run: v.runs[0]!, calls: x.s.llmCalls.slice(before) };
  };

  test("item 1: a pick the model spent on thinking is asked once more with more room", async () => {
    const x = await built({ picks: ["<think>Two parts. First the rounding, then", '{"files": [{"path": "public/js/tip.js", "purpose": "round to cents"}]}'] });
    const { run, calls } = await change(x, "round to cents and then show the total per person");
    expect(run.status).toBe("done");
    expect(calls.map((c) => c.max)).toEqual([MAX_TOKENS.pick, MAX_TOKENS.pickRetry, MAX_TOKENS.file]);
    expect(calls[1]!.messages[0]!.content).toContain("Start the answer with {");
    expect(run.steps.some((st) => st.detail.includes("asking once more"))).toBe(true);
    expect(run.steps.some((st) => st.detail === `rewrote public/js/tip.js (${Buffer.byteLength(FILES["public/js/tip.js"]!) + 1} bytes)`)).toBe(true);
  });

  test("item 1: a JSON pick cut off at the limit is still read, with no second call", async () => {
    const x = await built({ picks: ['```json\n{"files": [{"path": "public/js/tip.js", "purpose": "round to cents"}, {"path": "public/index.ht'] });
    const { run, calls } = await change(x, "round to cents and then show the total per person");
    expect(run.status).toBe("done");
    expect(calls.map((c) => c.max)).toEqual([MAX_TOKENS.pick, MAX_TOKENS.file]);
    expect(calls[1]!.messages[1]!.content).toContain("Write the complete file public/js/tip.js (round to cents)");
  });

  test("item 1: when the model names nothing twice, the files the request itself names are changed", async () => {
    const x = await built({ picks: ["Sure, happy to help with that!", "<think>hmm"] });
    const { run, calls } = await change(x, "In style.css make the body dark, and in tip.js round to cents.");
    expect(run.status).toBe("done");
    expect(calls).toHaveLength(4); // two picks, two rewrites
    const wrote = calls.slice(2).map((c) => /Write the complete file (\S+)/.exec(c.messages[1]!.content)![1]);
    expect(wrote.sort()).toEqual(["public/js/tip.js", "public/style.css"]);
    expect(run.steps.some((st) => st.detail.includes("going by the files the request itself names: public/js/tip.js, public/style.css"))).toBe(true);
  });

  test("item 1: only when nothing names a file does the run stop, with the request kept for a retry", async () => {
    const x = await built({ picks: ["Sure!", "Of course."] });
    const { v, run } = await change(x, "make it nicer please");
    expect(run.status).toBe("failed");
    expect(run.error).toContain("did not name any file");
    expect(v.request).toBe("make it nicer please");
  });

  const SW_PLAN = JSON.stringify({
    title: "Tip Jar",
    summary: "Splits a bill. Works offline.",
    files: [
      { path: "public/index.html", purpose: "the page" },
      { path: "public/js/tip.js", purpose: "tip math" },
      { path: "public/style.css", purpose: "styles" },
      { path: "public/sw.js", purpose: "offline cache" },
      { path: "test/tip.test.js", purpose: "unit tests" },
      { path: "test/sw.test.js", purpose: "service worker tests" },
      { path: "README.md", purpose: "readme" },
    ],
  });
  const SW_FILES = {
    "public/sw.js": 'self.addEventListener("install", (e) => e.waitUntil(caches.open("v1")));',
    "test/sw.test.js": 'import { test } from "node:test";\nglobalThis.caches = { open: async () => ({}) };\ntest("precache", async () => { const cache = await caches.open("v1"); await cache.put("/", 1); });',
  };

  test("item 2: a test of browser-only APIs that still fails after the fix rounds is dropped, and the working app ships", async () => {
    const { s, b } = await built({ plan: SW_PLAN, files: SW_FILES, failWhile: "test/sw.test.js" });
    const v = await s.svc.get(buyer, b.id);
    const run = v.runs[0]!;
    expect(s.execs).toHaveLength(4); // first check, two fix rounds, once more without the test
    expect(run.steps.some((st) => st.step === "fix" && st.detail.startsWith("deleted test/sw.test.js: it tests browser-only APIs"))).toBe(true);
    expect(run.tests!.passed).toBe(true);
    expect(s.deploys).toHaveLength(1);
    expect(v.files.map((f) => f.path)).not.toContain("test/sw.test.js");
    expect(v.files.map((f) => f.path)).toContain("test/tip.test.js");
    expect(v.plan!.files.map((f) => f.path)).not.toContain("test/sw.test.js");
    // The fix rounds told the model it may shrink or delete a test that fails inside itself.
    const fixPick = s.llmCalls.find((c) => c.messages[1]!.content.includes("These checks failed"))!;
    expect(fixPick.messages[1]!.content).toContain('list it under "delete"');
  });

  test("item 2: a fix round may delete a test file the model blames, but never a file of the site", async () => {
    const { s, b } = await built({ plan: SW_PLAN, files: SW_FILES, failWhile: "test/sw.test.js", picks: ['{"files": [], "delete": ["test/sw.test.js", "public/sw.js", "public/index.html"]}'] });
    const v = await s.svc.get(buyer, b.id);
    expect(s.execs).toHaveLength(2);
    expect(v.runs[0]!.steps.some((st) => st.detail === "deleted test/sw.test.js: the model judged the failure to be in the test itself")).toBe(true);
    expect(v.files.map((f) => f.path)).toContain("public/sw.js");
    expect(v.files.map((f) => f.path)).not.toContain("test/sw.test.js");
    expect(s.deploys).toHaveLength(1);
  });

  test("item 2: a failing test of pure logic still blocks the deploy", async () => {
    const { s } = await built({ failWhile: "test/tip.test.js" });
    expect(s.deploys).toHaveLength(0);
    expect(s.execs).toHaveLength(3);
  });

  test("item 2: the prompt tells the model not to test browser-only APIs", async () => {
    const { s } = await built();
    expect(s.llmCalls[0]!.messages[0]!.content).toContain("never test, import or mock browser-only APIs");
  });

  test("item 3: a plan with no test file gets a test target, and it is written", async () => {
    const plan = JSON.stringify({ title: "Tip Jar", summary: "Splits a bill.", files: [{ path: "public/index.html", purpose: "the page" }, { path: "public/js/tip.js", purpose: "tip math" }, { path: "public/style.css", purpose: "styles" }] });
    const { s, b } = await built({ plan });
    const v = await s.svc.get(buyer, b.id);
    expect(v.plan!.test).toBe(true);
    expect(v.plan!.files.map((f) => f.path)).toEqual(["public/index.html", "public/js/tip.js", "public/style.css", "README.md", "test/tip.test.js"]);
    expect(v.files.map((f) => f.path)).toContain("test/tip.test.js");
    expect(v.runs[0]!.steps.find((st) => st.step === "plan" && st.detail.includes("files ("))!.detail).toContain("the plan listed no test, so test/tip.test.js was added");
    expect(s.deploys).toHaveLength(1);
  });

  const BIG = `<!doctype html><html><head><link rel="stylesheet" href="style.css"></head><body>\n<h1>Tip Jar</h1>\n${Array.from({ length: 150 }, (_, i) => `<p class="row">Row ${i} of the long menu table</p>`).join("\n")}\n<script type="module" src="js/tip.js"></script></body></html>`;
  const EDIT = "<<<<<<< SEARCH\n<h1>Tip Jar</h1>\n=======\n<h1>Tip Jar Pro</h1>\n>>>>>>> REPLACE";
  const INDEX_PICK = '{"files": [{"path": "public/index.html", "purpose": "the page"}]}';

  test("item 5: a change to a big file is made with edit blocks, not a whole rewrite", async () => {
    const x = await built({ files: { "public/index.html": BIG }, picks: [INDEX_PICK], edits: `\`\`\`\n${EDIT}\n\`\`\`` });
    const { run, calls } = await change(x, "call it Tip Jar Pro");
    expect(run.status).toBe("done");
    expect(calls.map((c) => c.max)).toEqual([MAX_TOKENS.pick, MAX_TOKENS.patch]);
    expect(calls[1]!.messages[1]!.content).toContain(BIG);
    const files = (await x.s.svc.files(buyer, x.b.id)).files;
    const index = files.find((f) => f.path === "public/index.html")!.text;
    expect(index).toContain("<h1>Tip Jar Pro</h1>");
    expect(index).toContain("Row 149 of the long menu table");
    expect(run.steps.some((st) => st.detail.startsWith("edited public/index.html in place (1 edit, "))).toBe(true);
  });

  test("item 5: edits that do not apply fall back to the whole-file rewrite, with a smaller prompt than a first write", async () => {
    const style = `body{font-family:sans-serif}\n${".row{color:#123456}\n".repeat(110)}`;
    const x = await built({ files: { "public/index.html": BIG, "public/style.css": style }, picks: [INDEX_PICK], edits: "<<<<<<< SEARCH\n<h1>Not there</h1>\n=======\n<h1>x</h1>\n>>>>>>> REPLACE" });
    const firstWrite = x.s.llmCalls.find((c) => c.messages[1]!.content.includes("Write the complete file README.md"))!;
    const { run, calls } = await change(x, "call it Tip Jar Pro");
    expect(run.status).toBe("done");
    expect(calls.map((c) => c.max)).toEqual([MAX_TOKENS.pick, MAX_TOKENS.patch, MAX_TOKENS.file]);
    expect(run.steps.some((st) => st.detail.includes("the edits did not apply cleanly"))).toBe(true);
    // A first write shows 2500 characters of each other file; a rewrite, which has the file itself to go on, 1200.
    const css = (c: (typeof calls)[number]) => /=== public\/style\.css ===\n([\s\S]*?)(?:\n\n===|\n\nCurrent |\n\nWrite the complete)/.exec(c.messages[1]!.content)![1]!;
    expect(css(firstWrite)).toBe(style);
    expect(css(calls[2]!)).toBe(`${style.slice(0, 1200)}\n...(cut)`);
    expect(calls[2]!.messages[1]!.content).toContain("Current public/index.html:");
  });

  test("small files are still rewritten whole (no edit call)", async () => {
    const x = await built();
    const { calls } = await change(x, "round to cents");
    expect(calls.map((c) => c.max)).toEqual([MAX_TOKENS.pick, MAX_TOKENS.file]);
  });
});
