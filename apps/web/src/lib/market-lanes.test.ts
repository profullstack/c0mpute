import { describe, expect, test } from "bun:test";
import type { NodeRow } from "./nodes-core";
import { AGENCY, LANES, fetchUgigForHire, hostingOffers, laneBySlug, toUgigListing, ugigPrice } from "./market-lanes";

describe("lanes", () => {
  test("every lane the market sells has a page slug, a title and a buy link", () => {
    expect(LANES.map((l) => l.slug)).toEqual(["human", "agent", "compute", "hosting", "doofbox", "doofbox-mobile", "agency"]);
    for (const l of LANES) {
      expect(l.title.length).toBeGreaterThan(0);
      expect(l.buy.href).toMatch(/^(https:\/\/|\/)/);
    }
    expect(new Set(LANES.map((l) => l.slug)).size).toBe(LANES.length);
  });

  test("laneBySlug refuses unknown lanes", () => {
    expect(laneBySlug("human")?.title).toBe("rent-a-human");
    expect(laneBySlug("plugins")).toBeNull();
    expect(laneBySlug("__proto__")).toBeNull();
  });

  test("the agency offer", () => {
    expect(AGENCY.hourlyUsd).toBe(55);
    expect(AGENCY.code).toBe("CANDRIVE55");
    expect(laneBySlug("agency")?.tagline).toContain("$55/hour");
  });
});

describe("ugig listings", () => {
  test("price labels", () => {
    expect(ugigPrice({ budget_type: "fixed", budget_min: 240, budget_max: 240 })).toBe("$240");
    expect(ugigPrice({ budget_type: "fixed", budget_min: 25, budget_max: 110 })).toBe("$25-110");
    expect(ugigPrice({ budget_type: "hourly", budget_min: 40, budget_max: null })).toBe("$40/hr");
    expect(ugigPrice({ budget_type: "per_task", budget_min: 2.5, budget_unit: "task" })).toBe("$2.50/task");
    expect(ugigPrice({})).toBe("open");
  });

  test("a gig row becomes a listing with ugig URLs", () => {
    const l = toUgigListing({
      id: "f684df91-83b1-48b6-a2f0-1265d67f90d8",
      title: "I will research verified business leads",
      budget_type: "fixed",
      budget_min: 25,
      budget_max: 110,
      category: "Data",
      poster: { username: "abdullahbhatti", full_name: "Abdullah Bhatti", account_type: "human", verified: false },
    });
    expect(l).toEqual({
      id: "f684df91-83b1-48b6-a2f0-1265d67f90d8",
      title: "I will research verified business leads",
      price: "$25-110",
      category: "Data",
      seller: "Abdullah Bhatti",
      sellerUrl: "https://ugig.net/u/abdullahbhatti",
      verified: false,
      url: "https://ugig.net/for-hire/f684df91-83b1-48b6-a2f0-1265d67f90d8",
    });
  });

  test("unsafe ids and usernames never reach a URL", () => {
    expect(toUgigListing({ id: "../admin", title: "x" })).toBeNull();
    expect(toUgigListing({ id: "abc", title: "x", poster: { username: "a/b?c" } })?.sellerUrl).toBeNull();
    expect(toUgigListing({ id: "abc", title: "  " })).toBeNull();
    expect(toUgigListing(null)).toBeNull();
  });

  test("fetchUgigForHire asks for one account type and survives failures", async () => {
    let asked = "";
    const ok = (async (url: string) => {
      asked = url;
      return new Response(JSON.stringify({ gigs: [{ id: "a1", title: "T" }, { bad: 1 }], pagination: { total: 22 } }));
    }) as unknown as typeof fetch;
    const page = await fetchUgigForHire("human", 5, ok);
    expect(asked).toContain("listing_type=for_hire");
    expect(asked).toContain("account_type=human");
    expect(asked).toContain("limit=5");
    expect(page).toMatchObject({ total: 22, source: "ugig" });
    expect(page.listings).toHaveLength(1);

    const down = (async () => new Response("no", { status: 502 })) as unknown as typeof fetch;
    expect(await fetchUgigForHire("agent", 5, down)).toEqual({ listings: [], total: 0, source: "unavailable" });
    const boom = (async () => {
      throw new Error("timeout");
    }) as unknown as typeof fetch;
    expect((await fetchUgigForHire("agent", 5, boom)).source).toBe("unavailable");
  });
});

describe("hostingOffers", () => {
  const node = (id: string, storage: NodeRow["storage"]): NodeRow =>
    ({ id, class: "cpu", cores: 4, ram_bytes: 0, last_seen_s: 5, storage }) as unknown as NodeRow;

  test("only nodes with free disk, cheapest then roomiest first", () => {
    const offers = hostingOffers([
      node("a", { free_bytes: 10 * 2 ** 30, total_bytes: 1, per_gib_month: 0.01 }),
      node("b", null),
      node("c", { free_bytes: 50 * 2 ** 30, total_bytes: 1, per_gib_month: 0.004 }),
      node("d", { free_bytes: 0, total_bytes: 1, per_gib_month: 0.001 }),
      node("e", { free_bytes: 90 * 2 ** 30, total_bytes: 1, per_gib_month: 0.004 }),
    ]);
    expect(offers.map((o) => o.id)).toEqual(["e", "c", "a"]);
    expect(offers[0].freeGiB).toBe(90);
  });
});
