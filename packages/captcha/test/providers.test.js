import { test } from "node:test";
import assert from "node:assert/strict";
import { createSolver, CaptchaError, UnsupportedCaptchaError } from "../src/index.js";
import { shape } from "../src/providers.js";

const IMG = "QUJD";
const KEY = "CAP-" + "x".repeat(24);
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
/** Answers each request from `routes` by URL; a function sees the parsed body. */
function mock(routes) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ url, body, init });
    const hit = Object.keys(routes).find((k) => url.startsWith(k));
    if (!hit) throw new Error(`unexpected ${url}`);
    return routes[hit](body, calls);
  };
  return { calls, fetch };
}
const site = { websiteUrl: "https://my.site/login", siteKey: "0x4AAA" };

test("default is c0mpute alone, and token captchas stay unsupported there", async () => {
  const s = createSolver({ fetch: async () => json({ text: "a" }) });
  assert.deepEqual(s.providers, ["c0mpute"]);
  await assert.rejects(s.solve({ type: "turnstile", ...site }), UnsupportedCaptchaError);
});

test("falls through to the llm when c0mpute fails", async () => {
  const { calls, fetch } = mock({
    "http://gw/": () => json({ error: { message: "no worker" } }, 503),
    "http://127.0.0.1:11434/api/chat": () => json({ message: { content: ' "aB 12"\n' } }),
  });
  const s = createSolver({ url: "http://gw", providers: ["c0mpute", "llm"], fetch });
  const r = await s.image(`data:image/png;base64,${IMG}`, { case: "upper", length: 4 });
  assert.equal(r.text, "AB12");
  assert.equal(r.engine, "llm");
  assert.equal(r.length_ok, true);
  assert.equal(calls[1].body.model, "huihui_ai/qwen3.5-abliterated:4b");
  assert.deepEqual(calls[1].body.messages[0].images, [IMG]);
});

test("llm: a sentence is not an answer; all failures are reported", async () => {
  const { fetch } = mock({
    "http://gw/": () => json({ error: { message: "no worker" } }, 503),
    "http://127.0.0.1:11434": () => json({ message: { content: "I'm sorry, I can't help with reading captchas." } }),
  });
  const s = createSolver({ url: "http://gw", providers: "c0mpute,llm", fetch });
  await assert.rejects(s.image(`data:,${IMG}`), (e) => e instanceof CaptchaError && /no worker/.test(e.message) && /did not read/.test(e.message));
});

test("capsolver: creates, polls, returns the token, sends the app id", async () => {
  let polls = 0;
  const { calls, fetch } = mock({
    "https://api.capsolver.com/createTask": () => json({ errorId: 0, status: "idle", taskId: "t1" }),
    "https://api.capsolver.com/getTaskResult": () => json(++polls < 2 ? { errorId: 0, status: "processing" } : { errorId: 0, status: "ready", solution: { token: "tok", userAgent: "UA" } }),
  });
  const s = createSolver({ providers: ["capsolver"], capsolverKey: KEY, capsolverAppId: "APP", fetch, pollMs: 0 });
  const r = await s.solve({ type: "turnstile", ...site, action: "login" });
  assert.equal(r.text, "tok");
  assert.equal(r.user_agent, "UA");
  assert.deepEqual(calls[0].body, { clientKey: KEY, appId: "APP", task: { type: "AntiTurnstileTaskProxyLess", websiteURL: site.websiteUrl, websiteKey: site.siteKey, metadata: { action: "login" } } });
  assert.equal(polls, 2);
});

test("capsolver: image answers at once; an error never shows the key; a page needs its site key", async () => {
  const ok = createSolver({ providers: ["capsolver"], capsolverKey: KEY, fetch: async () => json({ errorId: 0, status: "ready", taskId: "t", solution: { text: "x7" } }) });
  assert.equal((await ok.image(`data:,${IMG}`)).text, "x7");
  const bad = createSolver({ providers: ["capsolver"], capsolverKey: KEY, fetch: async () => json({ errorId: 1, errorCode: "ERROR_X", errorDescription: `bad ${KEY}` }, 400) });
  await assert.rejects(bad.image(`data:,${IMG}`), (e) => /ERROR_X/.test(e.message) && !e.message.includes(KEY));
  await assert.rejects(ok.solve({ type: "turnstile" }), /needs websiteUrl and siteKey/);
});

test("2captcha, nopecha and tools speak their own protocols", async () => {
  const two = mock({ "https://api.2captcha.com/createTask": () => json({ errorId: 0, taskId: 5 }), "https://api.2captcha.com/getTaskResult": () => json({ errorId: 0, status: "ready", solution: { gRecaptchaResponse: "g" } }) });
  assert.equal((await createSolver({ providers: ["2captcha"], twocaptchaKey: "k", fetch: two.fetch, pollMs: 0 }).solve({ type: "recaptcha", ...site })).text, "g");
  assert.equal(two.calls[0].body.task.type, "RecaptchaV2TaskProxyless");

  let n = 0;
  const nope = mock({ "https://api.nopecha.com/v1/recognition/textcaptcha": (b) => (b ? json({ data: "job" }) : ++n < 2 ? json({ error: 14 }, 409) : json({ data: ["Q9"] })) });
  assert.equal((await createSolver({ providers: ["nopecha"], nopechaKey: "k", fetch: nope.fetch, pollMs: 0 }).image(`data:,${IMG}`)).text, "Q9");

  const tools = mock({ "https://c0mpute.com/api/v1/tools/execute": () => json({ ok: true, result: { solution: "tk" }, cost_usd: 0.003 }) });
  const r = await createSolver({ providers: ["tools"], toolsKey: "c0k_x", fetch: tools.fetch }).solve({ type: "hcaptcha", ...site });
  assert.equal(r.cost_usd, 0.003);
  assert.deepEqual(tools.calls[0].body, { tool: "captcha-buster.solve", args: { provider: "2captcha", kind: "hcaptcha", website_url: site.websiteUrl, site_key: site.siteKey } });
});

test("missing keys and unknown names fail at once", () => {
  delete process.env.CAPSOLVER_API_KEY;
  assert.throws(() => createSolver({ providers: ["capsolver"] }), /CAPSOLVER_API_KEY/);
  assert.throws(() => createSolver({ providers: ["nope"] }), /unknown provider/);
});

test("shape applies case and charset", () => {
  assert.equal(shape("a B-1", { charset: "digits" }), "1");
  assert.equal(shape("ab", { charset: "upper" }), "AB");
});
