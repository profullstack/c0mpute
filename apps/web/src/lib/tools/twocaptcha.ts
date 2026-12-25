// captcha-buster.solve, provider 2captcha (the default): token and image captchas solved by 2Captcha
// (api.2captcha.com, API v2: createTask then getTaskResult), on the house
// account TWOCAPTCHA_API_KEY. The network's own captcha.solve reads image and
// math captchas for free-ish; this one covers what it refuses (reCAPTCHA v2/v3,
// hCaptcha, Cloudflare Turnstile) and hard image captchas.
//
// Pricing: a pass-through tool. Each solve is charged at THREE TIMES what 2Captcha
// billed us for it (the `cost` field of getTaskResult), never below the
// floor for its kind and never above TWOCAPTCHA_MAX_USD. It takes no free daily
// calls (every call costs us real money), and a solve that fails is not charged.

import { safeFetch, ToolNetError, type SafeFetchOpts } from "./net";
import { ToolError } from "./errors";

export const TWOCAPTCHA_MARKUP = 3;
/** 2Captcha's published per-solve price ceiling for each kind (USD), used when a result carries no cost. */
export const TWOCAPTCHA_COST_USD: Record<CaptchaKind, number> = {
  image: 0.001,
  recaptcha_v2: 0.00299,
  recaptcha_v3: 0.00299,
  hcaptcha: 0.00299,
  turnstile: 0.00299,
};
/** The most one call can cost a caller: 3x the dearest kind (also the x402 price and the balance check). */
export const TWOCAPTCHA_MAX_USD = Math.round(TWOCAPTCHA_MARKUP * Math.max(...Object.values(TWOCAPTCHA_COST_USD)) * 1e6) / 1e6;

export type CaptchaKind = "image" | "recaptcha_v2" | "recaptcha_v3" | "hcaptcha" | "turnstile";
export const CAPTCHA_KINDS = Object.keys(TWOCAPTCHA_COST_USD) as CaptchaKind[];

const API = "https://api.2captcha.com";

export type TwoCaptchaDeps = {
  apiKey: string;
  net?: Pick<SafeFetchOpts, "fetch" | "lookup">;
  signal?: AbortSignal;
  /** Test seam. */
  sleep?: (ms: number) => Promise<void>;
  /** Overall wait for a solution (default 110 s, inside the 120 s route limit). */
  timeoutMs?: number;
  now?: () => number;
};

export type TwoCaptchaResult = {
  kind: CaptchaKind;
  /** The token to submit (g-recaptcha-response, h-captcha-response, cf-turnstile-response) or the image text. */
  solution: string;
  /** Extra fields 2Captcha returned with the solution (userAgent, respKey, ...). */
  extra: Record<string, unknown>;
  task_id: string;
  /** What the solve costs the caller (3x 2Captcha's charge). */
  price_usd: number;
  duration_ms: number;
};

type Args = Record<string, unknown>;

const str = (v: unknown, name: string, max: number): string => {
  if (typeof v !== "string" || !v.trim()) throw new ToolError(`${name} is required for this kind`);
  if (v.length > max) throw new ToolError(`${name} is longer than ${max} characters`);
  return v.trim();
};
const opt = (v: unknown, max: number): string | undefined => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);

function pageUrl(v: unknown): string {
  const raw = str(v, "website_url", 2000);
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ToolError("website_url must be an absolute http(s) URL");
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new ToolError("website_url must be an absolute http(s) URL");
  return u.toString();
}

/** The 2Captcha task object for these arguments. */
export function buildTask(a: Args): { kind: CaptchaKind; task: Record<string, unknown> } {
  const kind = String(a.kind ?? "").trim().toLowerCase() as CaptchaKind;
  if (!CAPTCHA_KINDS.includes(kind)) throw new ToolError(`kind must be one of ${CAPTCHA_KINDS.join(", ")}`);
  if (kind === "image") {
    const body = str(a.image_base64, "image_base64", 600_000).replace(/^data:[^,]*,/, "");
    if (!/^[A-Za-z0-9+/=\s]+$/.test(body)) throw new ToolError("image_base64 is not base64");
    const task: Record<string, unknown> = { type: "ImageToTextTask", body };
    const hint = opt(a.hint, 140);
    if (hint) task.comment = hint;
    if (a.case_sensitive === true) task.case = true;
    if (a.numeric === "digits") task.numeric = 1;
    else if (a.numeric === "letters") task.numeric = 2;
    return { kind, task };
  }
  const websiteURL = pageUrl(a.website_url);
  const websiteKey = str(a.site_key, "site_key", 200);
  if (kind === "recaptcha_v2") return { kind, task: { type: "RecaptchaV2TaskProxyless", websiteURL, websiteKey, ...(a.invisible === true ? { isInvisible: true } : {}) } };
  if (kind === "recaptcha_v3") {
    const minScore = typeof a.min_score === "number" ? Math.min(0.9, Math.max(0.3, a.min_score)) : 0.3;
    return { kind, task: { type: "RecaptchaV3TaskProxyless", websiteURL, websiteKey, minScore, ...(opt(a.action, 100) ? { pageAction: opt(a.action, 100) } : {}) } };
  }
  if (kind === "hcaptcha") return { kind, task: { type: "HCaptchaTaskProxyless", websiteURL, websiteKey, ...(a.invisible === true ? { isInvisible: true } : {}) } };
  return { kind, task: { type: "TurnstileTaskProxyless", websiteURL, websiteKey, ...(opt(a.action, 100) ? { action: opt(a.action, 100) } : {}), ...(opt(a.cdata, 500) ? { data: opt(a.cdata, 500) } : {}) } };
}

/** What a solve costs the caller: 3x 2Captcha's reported cost (the kind's ceiling when none), capped at TWOCAPTCHA_MAX_USD. */
export function priceFor(kind: CaptchaKind, reportedCost: unknown): number {
  const c = Number(reportedCost);
  const base = Number.isFinite(c) && c > 0 ? c : TWOCAPTCHA_COST_USD[kind];
  return Math.min(TWOCAPTCHA_MAX_USD, Math.round(TWOCAPTCHA_MARKUP * base * 1e6) / 1e6);
}

// 2Captcha error codes that are the caller's fault (400) versus ours or theirs (502/503).
const CALLER_ERRORS = new Set(["ERROR_WRONG_GOOGLEKEY", "ERROR_GOOGLEKEY", "ERROR_PAGEURL", "ERROR_BAD_PARAMETERS", "ERROR_TASK_NOT_SUPPORTED", "ERROR_IMAGE_TYPE_NOT_SUPPORTED", "ERROR_TOO_BIG_CAPTCHA_FILESIZE", "ERROR_ZERO_CAPTCHA_FILESIZE", "ERROR_CAPTCHAIMAGE_BLOCKED", "ERROR_BAD_TOKEN_OR_PAGEURL", "ERROR_SITEKEY"]);

function upstreamError(d: Record<string, unknown>): ToolError {
  const code = String(d.errorCode ?? "ERROR_UNKNOWN");
  const desc = typeof d.errorDescription === "string" ? `: ${d.errorDescription.slice(0, 200)}` : "";
  if (code === "ERROR_CAPTCHA_UNSOLVABLE") return new ToolError(`2Captcha could not solve this captcha (${code}); not charged, try again`, 422, "unsolvable");
  if (code === "ERROR_NO_SLOT_AVAILABLE") return new ToolError(`2Captcha is busy (${code}); not charged, try again shortly`, 503, "rate_limited", 5);
  if (code === "ERROR_ZERO_BALANCE" || code === "ERROR_KEY_DOES_NOT_EXIST" || code === "ERROR_WRONG_USER_KEY" || code === "ERROR_IP_NOT_ALLOWED")
    return new ToolError("captcha solving is temporarily unavailable on this server; not charged", 503, "unavailable");
  if (CALLER_ERRORS.has(code)) return new ToolError(`2Captcha refused the task (${code}${desc})`, 400, "bad_args");
  return new ToolError(`2Captcha answered ${code}${desc}`, 502, "upstream");
}

async function post(deps: TwoCaptchaDeps, path: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  let r;
  try {
    r = await safeFetch(`${API}${path}`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify({ clientKey: deps.apiKey, ...body }) }, { ...deps.net, trusted: true, allowOrigin: API, signal: deps.signal, timeoutMs: 20_000, maxBytes: 256 * 1024 });
  } catch (e) {
    if (e instanceof ToolNetError) throw new ToolError(`2Captcha could not be reached: ${e.message}`, 502, "network");
    throw e;
  }
  let d: unknown;
  try {
    d = JSON.parse(r.text);
  } catch {
    throw new ToolError(`2Captcha answered HTTP ${r.status} with no JSON`, 502, "upstream");
  }
  if (!d || typeof d !== "object") throw new ToolError(`2Captcha answered HTTP ${r.status} with no JSON`, 502, "upstream");
  const o = d as Record<string, unknown>;
  if (Number(o.errorId ?? 0) !== 0) throw upstreamError(o);
  return o;
}

/** The wait between polls; tests swap it for a no-op. */
export const pollTiming = { sleep: (ms: number) => new Promise<void>((res) => setTimeout(res, ms)) };

const SOLUTION_KEYS = ["gRecaptchaResponse", "token", "text"] as const;

/** Create the task, then poll until 2Captcha has the solution (5 s apart; first check after 5 s for images, 15 s for tokens). */
export async function solveWith2Captcha(a: Args, deps: TwoCaptchaDeps): Promise<TwoCaptchaResult> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? pollTiming.sleep;
  const t0 = now();
  const { kind, task } = buildTask(a);
  const created = await post(deps, "/createTask", { task });
  const taskId = String(created.taskId ?? "");
  if (!taskId) throw new ToolError("2Captcha returned no task id", 502, "upstream");
  const deadline = t0 + (deps.timeoutMs ?? 110_000);
  await sleep(kind === "image" ? 5_000 : 15_000);
  for (;;) {
    if (deps.signal?.aborted) throw new ToolError("cancelled", 499, "cancelled");
    const r = await post(deps, "/getTaskResult", { taskId: Number(taskId) || taskId });
    if (r.status === "ready") {
      const sol = (r.solution && typeof r.solution === "object" ? r.solution : {}) as Record<string, unknown>;
      const key = SOLUTION_KEYS.find((k) => typeof sol[k] === "string" && sol[k]);
      if (!key) throw new ToolError("2Captcha returned an empty solution; not charged", 502, "upstream");
      const extra = Object.fromEntries(Object.entries(sol).filter(([k]) => k !== key));
      return { kind, solution: String(sol[key]), extra, task_id: taskId, price_usd: priceFor(kind, r.cost), duration_ms: now() - t0 };
    }
    if (now() + 5_000 > deadline) throw new ToolError("2Captcha did not solve it in time; not charged", 504, "timeout");
    await sleep(5_000);
  }
}
