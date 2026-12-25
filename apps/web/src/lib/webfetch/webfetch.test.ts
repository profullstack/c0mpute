import { describe, expect, test } from "bun:test";
import { FETCH_PRICE_USD, fetchPage, fetchPages, MAX_URLS, parseFetch, type FetchDeps } from "./service";

const good = (worker = "12D3KooWgood") => ({ status: 200, body: { job_id: "j1", worker, result: { ok: true, duration_ms: 5, output: { status: 200, headers: {}, body: "<html>" } } } });
const bad = (error: string) => ({ status: 200, body: { job_id: "j0", worker: "12D3KooWbad", result: { ok: false, error } } });
function world(answers: { status: number; body: Record<string, unknown> }[], o: { free?: number; charge?: "ok" | "broke" | "down" } = {}) {
  let free = o.free ?? 0;
  const log = { charges: [] as { idem_key: string; provider: string; cost_usd: number }[], paid: [] as string[], submits: 0 };
  const deps: FetchDeps = {
    submit: async () => answers[Math.min(log.submits++, answers.length - 1)]!,
    charge: async (_s, b) => {
      if (o.charge === "down") return { error: "down" };
      if (o.charge === "broke") return { charged: false, reason: "insufficient_balance", balance_usd: 0 };
      log.charges.push(b);
      return { charged: true, balance_usd: 1 };
    },
    takeFree: async () => (free > 0 ? (free--, true) : false),
    returnFree: async () => void free++,
    recordPaid: async (j) => void log.paid.push(j.job_id),
  };
  return { deps, log, left: () => free };
}
const req = { headers: {}, timeout_ms: 15_000 };

describe("web fetch", () => {
  test("requests are checked", () => {
    expect(parseFetch({ url: "https://example.com" })).toEqual({ urls: ["https://example.com/"], headers: {}, timeout_ms: 15_000 });
    expect(typeof parseFetch({})).toBe("string");
    expect(typeof parseFetch({ url: "file:///etc/passwd" })).toBe("string");
    expect(typeof parseFetch({ urls: Array(MAX_URLS + 1).fill("https://a.com") })).toBe("string");
    expect(typeof parseFetch({ url: "https://a.com", timeout_ms: 1 })).toBe("string");
  });
  test("a page is charged once and the node that fetched it earns it", async () => {
    const w = world([good()]);
    expect(await fetchPage(w.deps, "sub", req, "https://a.com/")).toMatchObject({ ok: true, status: 200, cost_usd: FETCH_PRICE_USD });
    expect(w.log.charges).toMatchObject([{ idem_key: "mkt:j1", provider: "c0mpute:12D3KooWgood", cost_usd: FETCH_PRICE_USD }]);
    expect(w.log.paid).toEqual(["j1"]);
  });
  test("a node with a broken network is retried elsewhere; a dead site costs nothing", async () => {
    const w = world([bad("URL resolves to a non-public address (::)"), { status: 502, body: {} }, good()]);
    expect(await fetchPage(w.deps, "sub", req, "https://a.com/")).toMatchObject({ ok: true, cost_usd: FETCH_PRICE_USD });
    expect(w.log.submits).toBe(3);
    const dead = world([bad("resolve nope.invalid: failed")], { free: 1 });
    expect(await fetchPage(dead.deps, "sub", req, "https://nope.invalid/")).toMatchObject({ ok: false, cost_usd: 0 });
    expect(dead.log.submits).toBe(1);
    expect(dead.left()).toBe(1);
  });
  test("free calls first, then nothing without money", async () => {
    const w = world([good()], { free: 1 });
    const { pages, cost_usd } = await fetchPages(w.deps, null, { ...req, urls: ["https://a.com/", "https://b.com/"] });
    expect(pages.map((p) => p.ok)).toEqual([true, false]);
    expect(cost_usd).toBe(0);
    for (const charge of ["broke", "down"] as const) {
      const p = await fetchPage(world([good()], { charge }).deps, "sub", req, "https://a.com/");
      expect(p).toMatchObject({ ok: false, cost_usd: 0 });
      expect(p.body).toBeUndefined();
    }
  });
});
