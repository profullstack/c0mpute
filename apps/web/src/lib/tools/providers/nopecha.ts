// NopeCHA with the caller's OWN API key, reached as captcha-buster.solve with
// provider "nopecha". Plans are a flat daily credit allowance and their terms
// (https://nopecha.com/terms) describe personal use, so there is no house key.
// API: https://nopecha.com/api-reference/ : POST a job, then GET it by id;
// HTTP 409 (error 14) means it is still being solved.
// Turnstile is left out: NopeCHA needs the caller's own proxy for it.

import { ToolError } from "../errors";
import type { Args, ProviderModule } from "./types";
import type { Client } from "./shared";
import { b, bool, httpError, obj, optStr, s, str } from "./shared";

const PATHS = {
  image: "/v1/recognition/textcaptcha",
  recaptcha_v2: "/v1/token/recaptcha2",
  recaptcha_v3: "/v1/token/recaptcha3",
  hcaptcha: "/v1/token/hcaptcha",
} as const;
type Kind = keyof typeof PATHS;
export const NOPECHA_KINDS = Object.keys(PATHS) as Kind[];

/** Wait between polls and overall; tests shorten it. */
export const nopechaTiming = { pollMs: 2000, timeoutMs: 100_000 };

export function nopechaJob(a: Args): { kind: Kind; path: string; body: Record<string, unknown> } {
  const kind = str(a, "kind", 20).toLowerCase() as Kind;
  if (!NOPECHA_KINDS.includes(kind)) throw new ToolError(`NopeCHA: kind must be one of ${NOPECHA_KINDS.join(", ")}`, 400, "bad_args");
  const path = PATHS[kind];
  if (kind === "image") {
    const raw = str(a, "image_base64", 600_000);
    return { kind, path, body: { image_data: [raw.startsWith("data:") ? raw : `data:image/png;base64,${raw}`] } };
  }
  const url = str(a, "website_url", 2000);
  if (!/^https?:\/\//i.test(url) || !URL.canParse(url)) throw new ToolError("website_url must be an absolute http(s) URL", 400, "bad_args");
  const action = optStr(a, "action", 100);
  const data = { ...(kind === "recaptcha_v3" && action ? { action } : {}), ...(kind !== "recaptcha_v3" && bool(a, "invisible") ? { size: "invisible" } : {}) };
  return { kind, path, body: { sitekey: str(a, "site_key", 200), url, ...(Object.keys(data).length ? { data } : {}) } };
}

async function call(c: Client, method: string, path: string, o: { body?: unknown; query?: Record<string, unknown> } = {}) {
  const r = await c.req(method, path, { ...o, ok: [403, 409] });
  // 403 is an empty account (16) or a refused address (12), not a missing scope.
  if (r.status === 403) {
    if (Number(r.data?.error) === 16) throw new ToolError("NopeCHA: your account is out of credit", 402, "payment_required");
    throw httpError(c.t.name, 403, r.data, r.headers, c.secret);
  }
  return r;
}

async function solve(a: Args, c: Client) {
  const { kind, path, body } = nopechaJob(a);
  const t0 = Date.now();
  const id = (await call(c, "POST", path, { body })).data?.data;
  if (typeof id !== "string" || !id) throw new ToolError("NopeCHA returned no job id", 502, "upstream");
  for (;;) {
    await new Promise((r) => setTimeout(r, nopechaTiming.pollMs));
    const r = await call(c, "GET", path, { query: { id } });
    if (r.status !== 409) {
      const solution = Array.isArray(r.data?.data) ? r.data.data[0] : r.data?.data;
      if (typeof solution !== "string" || !solution) throw new ToolError("NopeCHA returned an empty solution", 502, "upstream");
      return { provider: "nopecha", kind, solution, duration_ms: Date.now() - t0 };
    }
    if (Date.now() - t0 > nopechaTiming.timeoutMs) throw new ToolError("NopeCHA did not solve it in time", 504, "timeout");
  }
}

const status = async (c: Client) => {
  const d = (await call(c, "GET", "/v1/status")).data ?? {};
  return { plan: d.plan ?? null, status: d.status ?? null, credit: d.credit ?? null, quota: d.quota ?? null };
};

export const nopecha: ProviderModule = {
  id: "nopecha",
  name: "NopeCHA",
  blurb: "Your own NopeCHA key, for captcha-buster.",
  apiBase: "https://api.nopecha.com",
  hosts: ["api.nopecha.com"],
  token: {
    label: "API key",
    hint: "Your own NopeCHA key. Solves use your plan's daily credits.",
    docs: "https://nopecha.com/manage",
  },
  header: (secret) => ({ authorization: `Bearer ${secret}` }),
  verify: async (c) => {
    const s = await status(c);
    return typeof s.plan === "string" ? s.plan : null;
  },
  tags: ["captcha"],
  actions: [
    {
      action: "solve",
      description: "Solve a captcha on the caller's linked NopeCHA account.",
      params: obj(
        {
          kind: s("What to solve.", { enum: [...NOPECHA_KINDS] }),
          website_url: s("The page the captcha is on (every kind but image)."),
          site_key: s("The captcha's site key (every kind but image)."),
          image_base64: s("image: the picture, base64 or a data: URL."),
          action: s("recaptcha_v3: the page's action (optional)."),
          invisible: b("recaptcha_v2 / hcaptcha: the widget is invisible."),
        },
        ["kind"],
      ),
      write: true,
      run: solve,
    },
    { action: "balance", description: "The linked NopeCHA account's plan and remaining credits.", params: obj({}), write: false, run: async (_a, c) => status(c) },
  ],
};
