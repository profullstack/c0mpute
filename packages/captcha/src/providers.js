// Solvers other than the c0mpute gateway. Each is { name, kinds, solve(req) }:
// `req` has base64 pictures and plain fields, and the answer always carries
// `text` (a picture's characters, or the token to submit) and `engine`.
//
//   llm        a vision model on your own Ollama (uncensored by default: other
//              models refuse to read captchas). Pictures and questions only.
//   capsolver  your own CapSolver key
//   2captcha   your own 2Captcha key
//   nopecha    your own NopeCHA key (pictures)
//   tools      c0mpute web tools: your c0k_ key runs captcha-buster.solve: 2Captcha
//              (paid from your c0mpute balance), or the CapSolver or NopeCHA
//              key linked to your c0mpute account

import { CaptchaError } from "./errors.js";

export const PROVIDERS = ["c0mpute", "llm", "capsolver", "2captcha", "nopecha", "tools"];
export const DEFAULT_LLM_URL = "http://127.0.0.1:11434";
export const DEFAULT_LLM_MODEL = "huihui_ai/qwen3.5-abliterated:4b";

const TOKEN = ["recaptcha_v2", "recaptcha_v3", "turnstile"];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const trimSlash = (s) => s.replace(/\/+$/, "");

/** POST or GET JSON; never puts the key in an error message. */
async function request(ctx, name, url, { method = "POST", headers = {}, body, allow = [] } = {}) {
  let res;
  try {
    res = await ctx.fetch(url, {
      method,
      headers: { "content-type": "application/json", accept: "application/json", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(ctx.timeoutMs),
    });
  } catch (e) {
    throw new CaptchaError(`${name} could not be reached: ${e instanceof Error ? e.message : e}`, 0);
  }
  const json = await res.json().catch(() => null);
  if (!json || typeof json !== "object") throw new CaptchaError(`${name} answered HTTP ${res.status} with no JSON`, res.status);
  if (!res.ok && !allow.includes(res.status)) {
    const m = json.error?.message ?? json.message ?? json.errorCode ?? json.error;
    throw new CaptchaError(`${name}: ${typeof m === "string" ? m : `HTTP ${res.status}`}`, res.status);
  }
  return { status: res.status, json };
}

function needSite(req, name) {
  if (!req.websiteUrl || !req.siteKey) throw new CaptchaError(`${name}: ${req.type} needs websiteUrl and siteKey`, 400);
  return { websiteURL: req.websiteUrl, websiteKey: req.siteKey };
}

/** CapSolver and 2Captcha share one protocol: createTask, then getTaskResult until ready. */
async function taskApi(ctx, name, base, key, task, extra = {}) {
  const call = async (path, body) => {
    const { json } = await request(ctx, name, `${base}${path}`, { body: { clientKey: key, ...body }, allow: [400, 401, 402, 403] });
    if (Number(json.errorId ?? 0) !== 0) throw new CaptchaError(`${name}: ${json.errorCode ?? "error"}${json.errorDescription ? ` (${String(json.errorDescription).split(key).join("***")})` : ""}`, 422);
    return json;
  };
  const deadline = Date.now() + ctx.timeoutMs;
  let d = await call("/createTask", { ...extra, task });
  const taskId = d.taskId;
  while (d.status !== "ready") {
    if (d.status === "failed" || !taskId) throw new CaptchaError(`${name} could not solve it`, 422);
    if (Date.now() > deadline) throw new CaptchaError(`${name} did not solve it in time`, 504);
    await sleep(ctx.pollMs);
    d = await call("/getTaskResult", { taskId });
  }
  const s = d.solution ?? {};
  const text = s.gRecaptchaResponse ?? s.token ?? s.text;
  if (typeof text !== "string" || !text) throw new CaptchaError(`${name} returned an empty solution`, 502);
  return { text, ...(s.userAgent ? { user_agent: s.userAgent } : {}) };
}

const CHARSETS = {
  digits: /[0-9]/,
  lower: /[a-z]/,
  upper: /[A-Z]/,
  letters: /[a-zA-Z]/,
  alnum: /[a-zA-Z0-9]/,
  lower_digits: /[a-z0-9]/,
  upper_digits: /[A-Z0-9]/,
};

/** Apply the caller's case and charset, which only the c0mpute gateway does itself. */
export function shape(text, req) {
  let t = text.replace(/\s+/g, "");
  if (req.case === "lower" || req.charset === "lower" || req.charset === "lower_digits") t = t.toLowerCase();
  if (req.case === "upper" || req.charset === "upper" || req.charset === "upper_digits") t = t.toUpperCase();
  if (req.charset) {
    const re = CHARSETS[req.charset];
    t = [...t].filter((c) => (re ? re.test(c) : req.charset.includes(c))).join("");
  }
  return t;
}

const FACTORIES = {
  llm: (ctx, o) => {
    const url = trimSlash(o.llmUrl || ctx.env("C0MPUTE_CAPTCHA_LLM_URL") || DEFAULT_LLM_URL);
    const model = o.llmModel || ctx.env("C0MPUTE_CAPTCHA_LLM_MODEL") || DEFAULT_LLM_MODEL;
    return {
      kinds: ["image", "math"],
      async solve(req) {
        const ask =
          req.type === "math"
            ? `Answer this question with only the answer, no words around it: ${req.question}`
            : `Read the characters in this image. Reply with only those characters, no spaces.${req.length ? ` There are ${req.length}.` : ""}`;
        const { json } = await request(ctx, "llm", `${url}/api/chat`, {
          body: {
            model,
            stream: false,
            think: false,
            options: { temperature: 0, num_predict: 32 },
            messages: [{ role: "user", content: ask, ...(req.type === "image" ? { images: [req.image] } : {}) }],
          },
        });
        const raw = String(json.message?.content ?? "").trim();
        // A sentence is a refusal or a description, not the characters.
        if (!raw || raw.length > 32) throw new CaptchaError("llm: the model did not read the captcha", 422);
        return { text: req.type === "math" ? raw.replace(/\.$/, "") : raw.replace(/["'`]/g, ""), model };
      },
    };
  },

  capsolver: (ctx, o) => {
    const key = o.capsolverKey || ctx.env("CAPSOLVER_API_KEY");
    if (!key) throw new CaptchaError("capsolver: set CAPSOLVER_API_KEY (your own key)", 401);
    const appId = o.capsolverAppId || ctx.env("CAPSOLVER_APP_ID");
    return {
      kinds: ["image", ...TOKEN],
      solve(req) {
        let task;
        if (req.type === "image") task = { type: "ImageToTextTask", module: "common", body: req.image };
        else {
          const site = needSite(req, "capsolver");
          if (req.type === "recaptcha_v2") task = { type: "ReCaptchaV2TaskProxyLess", ...site, ...(req.invisible ? { isInvisible: true } : {}) };
          else if (req.type === "recaptcha_v3") task = { type: "ReCaptchaV3TaskProxyLess", ...site, ...(req.action ? { pageAction: req.action } : {}) };
          else {
            const metadata = { ...(req.action ? { action: req.action } : {}), ...(req.cdata ? { cdata: req.cdata } : {}) };
            task = { type: "AntiTurnstileTaskProxyLess", ...site, ...(Object.keys(metadata).length ? { metadata } : {}) };
          }
        }
        return taskApi(ctx, "capsolver", "https://api.capsolver.com", key, task, appId ? { appId } : {});
      },
    };
  },

  "2captcha": (ctx, o) => {
    const key = o.twocaptchaKey || ctx.env("TWOCAPTCHA_API_KEY");
    if (!key) throw new CaptchaError("2captcha: set TWOCAPTCHA_API_KEY (your own key)", 401);
    return {
      kinds: ["image", ...TOKEN, "hcaptcha"],
      solve(req) {
        let task;
        if (req.type === "image") task = { type: "ImageToTextTask", body: req.image, ...(req.charset === "digits" ? { numeric: 1 } : {}) };
        else {
          const site = needSite(req, "2captcha");
          const inv = req.invisible ? { isInvisible: true } : {};
          if (req.type === "recaptcha_v2") task = { type: "RecaptchaV2TaskProxyless", ...site, ...inv };
          else if (req.type === "recaptcha_v3") task = { type: "RecaptchaV3TaskProxyless", ...site, minScore: req.minScore ?? 0.3, ...(req.action ? { pageAction: req.action } : {}) };
          else if (req.type === "hcaptcha") task = { type: "HCaptchaTaskProxyless", ...site, ...inv };
          else task = { type: "TurnstileTaskProxyless", ...site, ...(req.action ? { action: req.action } : {}), ...(req.cdata ? { data: req.cdata } : {}) };
        }
        return taskApi(ctx, "2captcha", "https://api.2captcha.com", key, task);
      },
    };
  },

  nopecha: (ctx, o) => {
    const key = o.nopechaKey || ctx.env("NOPECHA_API_KEY");
    if (!key) throw new CaptchaError("nopecha: set NOPECHA_API_KEY (your own key)", 401);
    const url = "https://api.nopecha.com/v1/recognition/textcaptcha";
    const headers = { authorization: `Bearer ${key}` };
    return {
      kinds: ["image"],
      async solve(req) {
        const { json } = await request(ctx, "nopecha", url, { headers, body: { image_data: [`data:image/png;base64,${req.image}`] } });
        const deadline = Date.now() + ctx.timeoutMs;
        for (;;) {
          await sleep(Math.min(ctx.pollMs, 1000));
          // 409 = still working.
          const r = await request(ctx, "nopecha", `${url}?id=${encodeURIComponent(json.data)}`, { method: "GET", headers, allow: [409] });
          if (r.status !== 409) {
            const text = r.json.data?.[0];
            if (typeof text !== "string" || !text) throw new CaptchaError("nopecha returned an empty solution", 502);
            return { text };
          }
          if (Date.now() > deadline) throw new CaptchaError("nopecha did not solve it in time", 504);
        }
      },
    };
  },

  tools: (ctx, o) => {
    const key = o.toolsKey || ctx.env("C0MPUTE_CAPTCHA_KEY") || ctx.env("C0MPUTE_API_KEY");
    if (!key) throw new CaptchaError("tools: set C0MPUTE_CAPTCHA_KEY or C0MPUTE_API_KEY (a c0k_ key from https://c0mpute.com/account)", 401);
    const url = trimSlash(o.toolsUrl || ctx.env("C0MPUTE_TOOLS_URL") || "https://c0mpute.com");
    const tool = "captcha-buster.solve";
    // toolsTool / C0MPUTE_CAPTCHA_TOOL is the older spelling: "capsolver.solve" or "twocaptcha.solve".
    const old = o.toolsTool || ctx.env("C0MPUTE_CAPTCHA_TOOL");
    const provider = o.toolsProvider || ctx.env("C0MPUTE_CAPTCHA_TOOLS_PROVIDER") || (old === "capsolver.solve" ? "capsolver" : "2captcha");
    const kinds = { "2captcha": [...TOKEN, "hcaptcha"], capsolver: TOKEN, nopecha: ["recaptcha_v2", "recaptcha_v3", "hcaptcha"] }[provider];
    if (!kinds) throw new CaptchaError(`tools: unknown captcha provider ${provider}: use 2captcha, capsolver or nopecha`, 400);
    return {
      kinds: ["image", ...kinds],
      async solve(req) {
        const args = { provider, kind: req.type };
        if (req.type === "image") args.image_base64 = req.image;
        else {
          const site = needSite(req, "tools");
          args.website_url = site.websiteURL;
          args.site_key = site.websiteKey;
          for (const k of ["action", "cdata", "invisible"]) if (req[k] != null) args[k] = req[k];
          if (req.minScore != null && provider === "2captcha") args.min_score = req.minScore;
        }
        const { json } = await request(ctx, "tools", `${url}/api/v1/tools/execute`, { headers: { authorization: `Bearer ${key}` }, body: { tool, args } });
        const r = json.result ?? json;
        if (typeof r.solution !== "string" || !r.solution) throw new CaptchaError("tools returned an empty solution", 502);
        return { text: r.solution, tool, provider, ...(json.cost_usd != null ? { cost_usd: json.cost_usd } : {}) };
      },
    };
  },
};

/** Build one named provider. Throws when its key is missing. */
export function createProvider(name, opts, ctx) {
  const make = FACTORIES[name];
  if (!make) throw new CaptchaError(`unknown provider "${name}": use ${PROVIDERS.join(", ")}`, 400);
  const p = make(ctx, opts);
  return {
    name,
    kinds: p.kinds,
    async solve(req) {
      const r = await p.solve(req);
      const text = req.type === "image" ? shape(r.text, req) : r.text;
      if (!text) throw new CaptchaError(`${name}: nothing in the answer fits the charset`, 422);
      return { v: 1, ok: true, kind: req.type, ...r, text, engine: name, ...(req.type === "image" && req.length ? { length_ok: text.length === Number(req.length) } : {}) };
    },
  };
}
