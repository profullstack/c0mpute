import { expect, test } from "bun:test";
import { listings } from "./listings";

const offer = { ask_micros: 40000, market: "golem", resource: "cpu", shadow: false, since: 1798225222, state: "for_sale" };

test("only real offers of nodes that still report count as for sale", () => {
  const r = listings([
    { node: "a", stale: false, state: { offers: [offer, { ...offer, shadow: true }, { ...offer, state: "withdrawing" }, { ...offer, state: "sold" }, null], rentals: [{}, {}] } },
    { node: "b", stale: true, state: { offers: [offer, { ...offer, state: "sold" }] } },
    { node: "c", stale: false, state: { offers: "nope" } },
    { node: "d", stale: false, state: null },
  ]);
  expect(r).toEqual({ selling: [{ node: "a", market: "golem", resource: "cpu", ask_micros: 40000, since: 1798225222 }], rented: 1 });
});
