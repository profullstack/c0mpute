import { expect, test } from "bun:test";
import { buildTrading } from "./trading";

const names = new Map([["12D3KooWfarleyAAAAAAAA", { node: "AAAAAAAA", label: "farley" }]]);
const farley = "12D3KooWfarleyAAAAAAAA";
const report = (over: object) => ({ node: farley, reported_at: 1000, mode: "live", state: { offers: [{ resource: "cpu", market: "golem", ask_micros: 40_000, since: 900, shadow: false, state: "for_sale" }] }, ...over });
const event = (action: string, node = farley, resource = "cpu") => ({ id: `${node}:${action}`, node, at: 950, resource, action, route: "", reason_code: "", detail: {} });

test("a live machine's real offer is for sale, with its name and price", () => {
  const t = buildTrading({ reports: [report({})], decisions: [event("export_published"), event("intent")], names, now: 1010 });
  expect(t).toMatchObject({ live: 1, practice: 0, silent: 0 });
  expect(t.offers).toEqual([{ node: "AAAAAAAA", label: "farley", market: "golem", resource: "cpu", state: "for_sale", ask_usd: 0.04, since: 900 }]);
  expect(t.events.map((e) => e.text)).toEqual(["processor time: put up for sale"]);
});

test("practice is never shown as a sale, and its noise stays out of the events", () => {
  const t = buildTrading({
    reports: [report({ mode: "shadow", state: { offers: [{ resource: "gpu:0", market: "vast", shadow: true, state: "sold" }] } })],
    decisions: [event("market_failed", farley, "golem")],
    names,
    now: 1010,
  });
  expect(t).toMatchObject({ live: 0, practice: 1, events: [] });
  expect(t.offers[0].state).toBe("practice");
});

test("a market the machine does not sell on failing is not an event; one it sells on is", () => {
  const t = buildTrading({ reports: [report({})], decisions: [event("market_failed", farley, "akash"), event("market_failed", farley, "golem")], names, now: 1010 });
  expect(t.events.map((e) => e.text)).toEqual(["golem: market not reachable"]);
});

test("trouble from before the machine was selling is not shown", () => {
  const t = buildTrading({ reports: [report({})], decisions: [{ ...event("market_failed", farley, "golem"), at: 800 }], names, now: 1010 });
  expect(t.events).toEqual([]);
});

test("a machine that stopped reporting is silent, not for sale", () => {
  const t = buildTrading({ reports: [report({ reported_at: 0 })], decisions: [], names, now: 1000 });
  expect(t).toMatchObject({ live: 0, silent: 1, offers: [] });
});

test("a malformed report shows nothing and breaks nothing", () => {
  const t = buildTrading({ reports: [report({ state: { offers: [null, 3, { market: 5 }] } }), report({ state: null })], decisions: [], names, now: 1010 });
  expect(t.offers).toEqual([]);
});
