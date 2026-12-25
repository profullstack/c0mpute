// CapSolver with the caller's OWN API key. CapSolver's terms forbid "any form
// of Reselling CapSolver Services" (https://www.capsolver.com/terms), so there
// is no house-key version of this tool: each person links their account and
// pays CapSolver directly. CAPSOLVER_APP_ID, when set, is our id in their
// developer program and goes on each task.
// API: https://docs.capsolver.com/en/guide/api-createtask/

import { ToolError } from "../errors";
import type { Args, ProviderModule } from "./types";
import type { Client } from "./shared";
import { b, bool, httpError, obj, optStr, s, str } from "./shared";

export const CAPSOLVER_KINDS = ["image", "recaptcha_v2", "recaptcha_v3", "turnstile"] as const;
type Kind = (typeof CAPSOLVER_KINDS)[number];

/** Wait between polls and overall; tests shorten it. */
export const capsolverTiming = { pollMs: 3000, timeoutMs: 100_000 };

async function call(c: Client, path: string, body: Record<string, unknown>) {
  // Errors come back as JSON with errorId 1, on 200 and on 4xx alike.
  const r = await c.req("POST", path, { body: { clientKey: c.secret, ...body }, ok: [400, 401, 402, 403] });
  const d = r.data;
  if (r.status >= 400 && !d?.errorId) throw httpError(c.t.name, r.status, d, r.headers, c.secret);
  if (!d || typeof d !== "object") throw new ToolError("CapSolver answered with no JSON", 502, "upstream");
  if (Number(d.errorId ?? 0) === 0) return d;
  const code = String(d.errorCode ?? "ERROR_UNKNOWN");
  const desc = typeof d.errorDescription === "string" ? `: ${d.errorDescription.split(c.secret).join("[secret]").slice(0, 200)}` : "";
  if (/KEY_DENIED|KEY_DOES_NOT_EXIST|KEY_TEMP_BLOCKED/.test(code)) throw new ToolError(`CapSolver: connection token rejected (${code}); reconnect it at https://c0mpute.com/account/connections`, 401, "auth");
  if (/ZERO_BALANCE|SETTLEMENT/.test(code)) throw new ToolError(`CapSolver: your account has no balance (${code}); top it up at CapSolver`, 402, "payment_required");
  if (/RATE_LIMIT/.test(code)) throw new ToolError(`CapSolver: rate limited (${code})`, 429, "rate_limited", 5);
  if (/UNSOLVABLE|TASK_TIMEOUT/.test(code)) throw new ToolError(`CapSolver could not solve this captcha (${code}${desc})`, 422, "unsolvable");
  throw new ToolError(`CapSolver refused the task (${code}${desc})`, 400, "bad_args");
}

export function capsolverTask(a: Args): { kind: Kind; task: Record<string, unknown> } {
  const kind = str(a, "kind", 20).toLowerCase() as Kind;
  if (!CAPSOLVER_KINDS.includes(kind)) throw new ToolError(`kind must be one of ${CAPSOLVER_KINDS.join(", ")}`, 400, "bad_args");
  if (kind === "image") return { kind, task: { type: "ImageToTextTask", module: "common", body: str(a, "image_base64", 600_000).replace(/^data:[^,]*,/, "") } };
  const websiteURL = str(a, "website_url", 2000);
  if (!/^https?:\/\//i.test(websiteURL) || !URL.canParse(websiteURL)) throw new ToolError("website_url must be an absolute http(s) URL", 400, "bad_args");
  const base = { websiteURL, websiteKey: str(a, "site_key", 200) };
  const action = optStr(a, "action", 100);
  if (kind === "recaptcha_v2") return { kind, task: { type: "ReCaptchaV2TaskProxyLess", ...base, ...(bool(a, "invisible") ? { isInvisible: true } : {}) } };
  if (kind === "recaptcha_v3") return { kind, task: { type: "ReCaptchaV3TaskProxyLess", ...base, ...(action ? { pageAction: action } : {}) } };
  const cdata = optStr(a, "cdata", 500);
  return { kind, task: { type: "AntiTurnstileTaskProxyLess", ...base, ...(action || cdata ? { metadata: { ...(action ? { action } : {}), ...(cdata ? { cdata } : {}) } } : {}) } };
}

async function solve(a: Args, c: Client) {
  const { kind, task } = capsolverTask(a);
  const t0 = Date.now();
  const appId = process.env.CAPSOLVER_APP_ID?.trim();
  let d = await call(c, "/createTask", { ...(appId ? { appId } : {}), task });
  const taskId = String(d.taskId ?? "");
  while (d.status !== "ready") {
    if (d.status === "failed" || !taskId) throw new ToolError("CapSolver could not solve this captcha", 422, "unsolvable");
    if (Date.now() - t0 > capsolverTiming.timeoutMs) throw new ToolError("CapSolver did not solve it in time", 504, "timeout");
    await new Promise((r) => setTimeout(r, capsolverTiming.pollMs));
    d = await call(c, "/getTaskResult", { taskId });
  }
  const sol = d.solution ?? {};
  const solution = sol.gRecaptchaResponse ?? sol.token ?? sol.text;
  if (typeof solution !== "string" || !solution) throw new ToolError("CapSolver returned an empty solution", 502, "upstream");
  return { provider: "capsolver", kind, solution, ...(sol.userAgent ? { user_agent: sol.userAgent } : {}), task_id: taskId, duration_ms: Date.now() - t0 };
}

const balance = async (c: Client) => Number((await call(c, "/getBalance", {})).balance ?? 0);

export const capsolver: ProviderModule = {
  id: "capsolver",
  name: "CapSolver",
  blurb: "Your own CapSolver key, for captcha-buster.",
  apiBase: "https://api.capsolver.com",
  hosts: ["api.capsolver.com"],
  token: {
    label: "API key",
    hint: "Your own CapSolver key (CAP-...). CapSolver bills you for the solves.",
    docs: "https://dashboard.capsolver.com/dashboard/overview",
  },
  prepare: (token, f) => {
    if (!/^CAP-[A-Za-z0-9]{16,100}$/.test(token)) throw new Error("token: a CapSolver API key looks like CAP-...");
    return { secret: token, fields: f };
  },
  header: () => ({}),
  verify: async (c) => {
    await balance(c);
    return null;
  },
  tags: ["captcha"],
  actions: [
    {
      action: "solve",
      description:
        "Solve a captcha on the caller's linked CapSolver account: reCAPTCHA v2/v3 or Cloudflare Turnstile for a page (returns the token to submit), or the text of an image captcha. Use it only on sites you own or are allowed to automate. Takes up to 100 seconds.",
      params: obj(
        {
          kind: s("What to solve.", { enum: [...CAPSOLVER_KINDS] }),
          website_url: s("The page the captcha is on (every kind but image)."),
          site_key: s("The captcha's site key (every kind but image)."),
          image_base64: s("image: the picture, base64 or a data: URL."),
          action: s("recaptcha_v3 or turnstile: the page's action (optional)."),
          cdata: s("turnstile: the widget's cData (optional)."),
          invisible: b("recaptcha_v2: the widget is invisible."),
        },
        ["kind"],
      ),
      write: true,
      run: solve,
    },
    {
      action: "balance",
      description: "The linked CapSolver account's balance in USD.",
      params: obj({}),
      write: false,
      run: async (_a, c) => ({ balance_usd: await balance(c) }),
    },
  ],
};
