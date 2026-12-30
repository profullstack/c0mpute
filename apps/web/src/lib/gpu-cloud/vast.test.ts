import { expect, test } from "bun:test";
import { createVast } from "./vast";

// Vast's search as measured on 2026-12-30: a filter on `id` answers 200 with no offers, `ask_contract_id` finds the one.
const rows = [
  { id: 65634779, ask_contract_id: 65634779, gpu_name: "GTX 1080", num_gpus: 1, dph_total: 0.0511 },
  { id: 68014058, ask_contract_id: 68014058, gpu_name: "RTX 3070 Ti", num_gpus: 1, dph_total: 0.1311 },
];
const fakeVast = (async (_url: string, init: { body: string }) => {
  const q = JSON.parse(init.body) as { id?: unknown; ask_contract_id?: { eq: number } };
  const offers = q.id ? [] : q.ask_contract_id ? rows.filter((r) => r.ask_contract_id === q.ask_contract_id!.eq) : rows;
  return Response.json({ offers });
}) as unknown as typeof fetch;

test("an offer from the list can be looked up again to rent it", async () => {
  const vast = createVast({ key: () => "k", fetch: fakeVast });
  const q = { num_gpus: 1, min_gpu_ram_gb: 0, disk_gb: 40, max_cost_usd_per_hour: 2, limit: 64 };
  const listed = await vast.offers(q);
  expect(listed).toHaveLength(2);
  for (const o of listed) expect((await vast.offers({ ...q, offer_id: o.provider_offer_id })).map((x) => x.id)).toEqual([o.id]);
});
