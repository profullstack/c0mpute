import { expect, test } from "bun:test";
import type { GpuOffer, OfferQuery } from "./providers";
import { createRunpod, runpodOfferRows, runpodState } from "./runpod";
import { createThunder } from "./thunder";

const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl me@laptop";
const Q: OfferQuery = { num_gpus: 1, min_gpu_ram_gb: 0, disk_gb: 40, max_cost_usd_per_hour: 2, limit: 20 };
const type = (id: string, memoryInGb: number, price: number | null, stockStatus: string | null = "High") => ({ id, displayName: id.replace("NVIDIA GeForce ", ""), memoryInGb, lowestPrice: { uninterruptablePrice: price, stockStatus, minVcpu: 6, minMemory: 31 } });
const FEED = { data: { gpuTypes: [type("NVIDIA GeForce RTX 4090", 24, 0.89), type("NVIDIA GeForce RTX 3090", 24, 0.5), type("NVIDIA GeForce RTX 5090", 32, null, null), type("NVIDIA H100", 80, 3)] } };
const offer = { provider_offer_id: "nvidia-geforce-rtx-3090_x1", num_gpus: 1, disk_gb: 40, cost_usd_per_hour: 0.51 } as GpuOffer;

function api(pod: Record<string, unknown> = { id: "p1", costPerHr: 0.5 }) {
  const calls: { method: string; url: string; body: Record<string, unknown> | null }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ method: init.method!, url, body: init.body ? JSON.parse(String(init.body)) : null });
    return new Response(init.method === "DELETE" ? null : JSON.stringify(url.includes("graphql") ? FEED : pod), { status: init.method === "DELETE" ? 204 : 200 });
  }) as unknown as typeof fetch;
  return { calls, f };
}

test("offers: in stock, under the cap, disk included, cheapest first", () => {
  const rows = runpodOfferRows(FEED, Q);
  expect(rows.map((r) => r.id)).toEqual(["runpod:nvidia-geforce-rtx-3090_x1", "runpod:nvidia-geforce-rtx-4090_x1"]);
  expect(rows[0]!.cost_usd_per_hour).toBeCloseTo(0.5055, 4);
  expect(runpodOfferRows(FEED, { ...Q, gpu: "RTX 4090" })).toHaveLength(1);
  expect(runpodOfferRows(FEED, { ...Q, num_gpus: 2 })[0]!.cost_usd_per_hour).toBeGreaterThan(1);
});

test("without the provider's consent it lists nothing, rents nothing and calls nothing, key or not", async () => {
  const { calls, f } = api();
  const p = createRunpod({ key: () => "k", resaleOk: () => false, fetch: f });
  expect(p.configured()).toBe(false);
  expect(await p.offers(Q)).toEqual([]);
  await expect(p.funds()).rejects.toThrow(/consent/);
  expect(calls).toEqual([]);
  expect(createThunder({ token: () => "t", resaleOk: () => false }).configured()).toBe(false);
  expect(createThunder({ token: () => "t", resaleOk: () => true }).configured()).toBe(true);
});

test("rents the type it quoted, SSH only; a dearer pod is deleted", async () => {
  const a = api();
  const p = createRunpod({ key: () => "k", resaleOk: () => true, fetch: a.f });
  expect(await p.create({ offer, image: "pytorch", ssh_key: KEY, label: "c0mpute x" })).toBe("p1");
  expect(a.calls.at(-1)!.body).toMatchObject({ gpuTypeIds: ["NVIDIA GeForce RTX 3090"], cloudType: "SECURE", ports: ["22/tcp"], interruptible: false, volumeInGb: 0 });
  const b = api({ id: "p2", costPerHr: 0.9 });
  await expect(createRunpod({ key: () => "k", resaleOk: () => true, fetch: b.f }).create({ offer, image: "pytorch", ssh_key: KEY, label: "x" })).rejects.toThrow(/more than/);
  expect(b.calls.at(-1)).toMatchObject({ method: "DELETE", url: "https://rest.runpod.io/v1/pods/p2" });
});

test("status: an address, then SSH, then running", async () => {
  expect(runpodState(null).state).toBe("gone");
  expect(runpodState({ id: "p", desiredStatus: "EXITED" }).state).toBe("dead");
  expect(runpodState({ id: "p", desiredStatus: "RUNNING", publicIp: "", portMappings: null }).state).toBe("starting");
  const up = { id: "p", desiredStatus: "RUNNING", publicIp: "100.65.0.119", portMappings: { "22": 10341 } };
  expect(runpodState(up)).toMatchObject({ state: "running", ssh_host: "100.65.0.119", ssh_port: 10341 });
  const deaf = createRunpod({ key: () => "k", resaleOk: () => true, fetch: api(up).f, sshAnswers: async () => false });
  expect((await deaf.status("p")).state).toBe("starting");
});
