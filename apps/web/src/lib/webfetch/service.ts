// Web fetch as a product: POST /v1/fetch gets public pages through the
// network's own nodes (crawl.fetch jobs) and bills each one to the caller.
// The node that fetched a page earns it at once: the charge names the node.
// Pure: the HTTP route wires it (./server.ts) and tests use fakes.
import type { BridgeAnswer, ChargeOutcome } from "../models/api";

export const FETCH_WORKLOAD = "crawl.fetch";
/** USD per page the site answered. */
export const FETCH_PRICE_USD = 0.001;
export const MAX_URLS = 10;
const MAX_HEADERS = 20;
/** A node whose own network failed is not the caller's problem: ask again, this many times in all. */
const ATTEMPTS = 3;
const JOB_TIMEOUT_MS = 45_000;

export interface FetchRequest {
  urls: string[];
  headers: Record<string, string>;
  timeout_ms: number;
}

/** Read a request body; a string is what is wrong with it. */
export function parseFetch(body: unknown): FetchRequest | string {
  if (!body || typeof body !== "object" || Array.isArray(body)) return 'send { "url": "https://…" } or { "urls": ["https://…", …] }';
  const b = body as Record<string, unknown>;
  const raw = Array.isArray(b.urls) ? b.urls : b.url !== undefined ? [b.url] : [];
  if (!raw.length) return 'send { "url": "https://…" } or { "urls": ["https://…", …] }';
  if (raw.length > MAX_URLS) return `at most ${MAX_URLS} urls in one call; send several calls at once for more`;
  const urls: string[] = [];
  for (const u of raw) {
    if (typeof u !== "string" || u.length > 4000) return "each url is a string of at most 4000 characters";
    let p: URL;
    try {
      p = new URL(u);
    } catch {
      return `not a url: ${u.slice(0, 100)}`;
    }
    if (p.protocol !== "http:" && p.protocol !== "https:") return `only http and https: ${u.slice(0, 100)}`;
    urls.push(p.href);
  }
  const headers: Record<string, string> = {};
  if (b.headers !== undefined) {
    if (!b.headers || typeof b.headers !== "object" || Array.isArray(b.headers)) return "headers is an object of strings";
    const es = Object.entries(b.headers as Record<string, unknown>);
    if (es.length > MAX_HEADERS || es.some(([k, v]) => typeof v !== "string" || k.length > 100 || v.length > 2000)) return `headers: at most ${MAX_HEADERS}, each a short string`;
    for (const [k, v] of es) headers[k] = v as string;
  }
  const t = b.timeout_ms === undefined ? 15_000 : Number(b.timeout_ms);
  if (!Number.isFinite(t) || t < 1_000 || t > 30_000) return "timeout_ms: 1000 to 30000";
  return { urls, headers, timeout_ms: Math.round(t) };
}

export interface FetchDeps {
  submit: (workload: string, spec: unknown, timeoutMs: number) => Promise<BridgeAnswer>;
  charge: (subject: string, body: { idem_key: string; kind: string; cost_usd: number; provider: string; meta: Record<string, unknown> }) => Promise<ChargeOutcome>;
  /** Take one of today's free calls; false when they are used up. */
  takeFree: () => Promise<boolean>;
  returnFree: () => Promise<void>;
  /** Note on the job ledger that a customer paid for this job. */
  recordPaid: (job: { job_id: string; worker: string; cost_usd: number }) => Promise<void>;
}

export interface Page {
  url: string;
  ok: boolean;
  status?: number;
  headers?: unknown;
  body?: unknown;
  error?: string;
  duration_ms?: number;
  worker?: string;
  job_id?: string;
  cost_usd: number;
  free?: boolean;
}

/** The node's own network was at fault, not the site or the url. */
const nodeFault = (error: string) => /non-public address \((::|0\.0\.0\.0)\)/.test(error);

export async function fetchPage(deps: FetchDeps, subject: string | null, req: Pick<FetchRequest, "headers" | "timeout_ms">, url: string): Promise<Page> {
  const free = await deps.takeFree();
  const failed = async (error: string, more: Partial<Page> = {}): Promise<Page> => {
    if (free) await deps.returnFree().catch(() => {});
    return { url, ok: false, error, ...more, cost_usd: 0 };
  };
  if (!free && !subject) return failed("today's free pages are used; connect CoinPay and add credit at https://c0mpute.com/checkout");
  let last = "no node could take this right now; try again shortly";
  for (let i = 0; i < ATTEMPTS; i++) {
    let ans: BridgeAnswer;
    try {
      ans = await deps.submit(FETCH_WORKLOAD, { v: 1, url, headers: req.headers, timeout_ms: req.timeout_ms }, JOB_TIMEOUT_MS);
    } catch {
      last = "the network did not answer in time; try again shortly";
      continue;
    }
    if (ans.status === 400) return failed(String(ans.body.detail ?? ans.body.error ?? "bad request"));
    if (ans.status !== 200) continue;
    const worker = String(ans.body.worker ?? "");
    const job_id = String(ans.body.job_id ?? "");
    const r = (ans.body.result ?? {}) as { ok?: boolean; error?: string; duration_ms?: number; output?: { status?: number; headers?: unknown; body?: unknown } };
    if (r.ok !== true || !r.output) {
      last = String(r.error ?? "the page could not be fetched");
      if (nodeFault(last)) continue;
      return failed(last, { worker, job_id, duration_ms: r.duration_ms });
    }
    const page: Page = { url, ok: true, status: r.output.status, headers: r.output.headers, body: r.output.body, duration_ms: r.duration_ms, worker, job_id, cost_usd: 0, ...(free ? { free: true } : {}) };
    if (free || !subject) return page;
    // The same key market settlement uses, so one job can never be charged twice.
    const c = await deps.charge(subject, { idem_key: `mkt:${job_id}`, kind: `market.${FETCH_WORKLOAD}`, cost_usd: FETCH_PRICE_USD, provider: `c0mpute:${worker}`, meta: { job: job_id, via: "v1/fetch" } });
    if ("error" in c) return failed(`billing did not answer, so nothing was charged and the page is not returned: ${c.error}`, { worker, job_id });
    if (!c.charged) return failed("your balance does not cover this page; add credit at https://c0mpute.com/checkout", { worker, job_id });
    await deps.recordPaid({ job_id, worker, cost_usd: FETCH_PRICE_USD }).catch((e) => console.error("web fetch: could not note the payment", e));
    return { ...page, cost_usd: FETCH_PRICE_USD };
  }
  return failed(nodeFault(last) ? "the nodes that tried could not reach the site; try again shortly" : last);
}

/** Every page, side by side, in the order asked for. */
export async function fetchPages(deps: FetchDeps, subject: string | null, req: FetchRequest): Promise<{ pages: Page[]; cost_usd: number }> {
  const pages = await Promise.all(req.urls.map((u) => fetchPage(deps, subject, req, u)));
  return { pages, cost_usd: Math.round(pages.reduce((s, p) => s + p.cost_usd, 0) * 1e6) / 1e6 };
}
