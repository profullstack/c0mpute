import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHouseSpend } from "../billing/house-spend";
import type { Sql } from "../chat/store";
import type { BoxState, CreateBox, GpuOffer, GpuProvider } from "../gpu-cloud/providers";
import { createGpuService, HOUR_MS } from "../gpu-cloud/service";
import { createGpuRentalsStore } from "../gpu-cloud/store";
import { createVast } from "../gpu-cloud/vast";
import { validSshKey, type Charger } from "../rentals/service";
import { agentModule, bootScript, jobConfig, runScript } from "./agent";
import { normalizeDataset } from "./dataset";
import { TRAIN_TOOL_NAMES, TRAIN_TOOLS, trainTool } from "./mcp";
import { AGENT_STALL_MS, createTrainService, modelIdFor, parseModelId, throwawaySshKey, TrainError } from "./service";
import { openKeys } from "./serving";
import { createTrainStore } from "./store";
import { parseTrainBody, validBaseModel } from "./validate";

function memSql(): Sql {
  const db = new Database(":memory:");
  return {
    all: async (q, p = []) => db.query(q).all(...(p as never[])) as Record<string, unknown>[],
    run: async (q, p = []) => {
      db.query(q).run(...(p as never[]));
    },
  };
}

const BASE = "Qwen/Qwen2.5-0.5B-Instruct";
const SERVING_MASTER = Buffer.alloc(32, 7);
const GOOD_KEY = "A".repeat(43);
const JSONL = ['{"prompt":"What is 2+2?","completion":"4"}', '{"text":"c0mpute rents GPUs.","title":"About"}', '{"messages":[{"role":"user","content":"hi"},{"role":"assistant","content":"hello"}]}'].join("\n");
const buyer = { id: "u1", coinpay_sub: "cp_sub_1" };
const LIMITS = { maxCostUsd: 100, maxDatasetBytes: 1024 * 1024, baseModels: [] as string[] };

function fakeProvider(o: { boot?: boolean } = {}) {
  const boxes = new Map<string, BoxState>();
  const destroyed: string[] = [];
  const created: CreateBox[] = [];
  let n = 0;
  const offer: GpuOffer = { id: "fake:101", provider: "fake", provider_offer_id: "101", gpu_name: "RTX 4090", num_gpus: 1, gpu_ram_gb: 24, cpu_cores: 8, cpu_ram_gb: 32, disk_gb: 40, location: "US", reliability: 0.99, cost_usd_per_hour: 0.2 };
  const p: GpuProvider = {
    id: "fake",
    label: "Fake Cloud",
    configured: () => true,
    bootScript: o.boot !== false,
    funds: async () => 100,
    offers: async (q) => (offer.cost_usd_per_hour <= q.max_cost_usd_per_hour && (!q.min_gpu_ram_gb || q.min_gpu_ram_gb <= 24) ? [offer] : []),
    create: async (c) => {
      created.push(c);
      const ref = `i${++n}`;
      boxes.set(ref, { state: "starting" });
      return ref;
    },
    status: async (ref) => boxes.get(ref) ?? { state: "gone" },
    destroy: async (ref) => {
      destroyed.push(ref);
      boxes.delete(ref);
    },
  };
  return { p, boxes, destroyed, created, up: (ref: string) => boxes.set(ref, { state: "running", ssh_host: "1.2.3.4", ssh_port: 40022 }) };
}

function setup(o: { funds?: number; linked?: boolean; fee?: number; forceDry?: boolean; exists?: boolean | null } = {}) {
  let t = Date.parse("2026-12-07T00:00:00Z");
  const now = () => new Date(t);
  const sql = memSql();
  const prov = fakeProvider();
  let funds = o.funds ?? 100;
  const charges: { idem_key: string; kind: string; cost_usd: number }[] = [];
  const seen = new Set<string>();
  const charge: Charger = async (_s, body) => {
    if (seen.has(body.idem_key)) return { charged: true, balance_usd: funds };
    if (funds < body.cost_usd) return { charged: false, reason: "insufficient_balance", balance_usd: funds };
    seen.add(body.idem_key);
    funds -= body.cost_usd;
    charges.push(body);
    return { charged: true, balance_usd: funds };
  };
  const gpu = createGpuService({
    store: createGpuRentalsStore(sql),
    providers: [prov.p],
    charge,
    balance: async () => funds,
    house: createHouseSpend({ sql, cap: () => 50, now, log: () => {} }),
    margin: () => 0.25,
    maxCostPerHour: () => 2,
    topUpUrl: "https://c0mpute.com/checkout",
    now,
    log: () => {},
  });
  const uploads: string[] = [];
  const store = createTrainStore(sql);
  const svc = createTrainService({
    store,
    gpu: { offers: (q) => gpu.offers(q), create: (u, b, i) => gpu.create(u, b, i), get: (u, id) => gpu.get(u, id), stop: (u, id) => gpu.stop(u, id), bootProviders: () => ["fake"] },
    storage: {
      identity: async () => (o.linked === false ? null : "c0ps1.AAAA"),
      startUpload: async (uid) => {
        uploads.push(uid);
        return { upload_id: "up_0123456789abcdef01234567", ticket: "tkt", identity: "c0ps1.AAAA" };
      },
      completeUpload: async () => ({ status: "publishing", copies: 0 }),
      ingestUrl: () => "https://gateway.example",
    },
    charge,
    balance: async () => funds,
    modelExists: async () => (o.exists === undefined ? true : o.exists),
    fetchDataset: async (url) => {
      if (url.includes("missing")) throw new Error("it answered HTTP 404");
      return new TextEncoder().encode(JSONL);
    },
    siteUrl: "https://c0mpute.test",
    topUpUrl: "https://c0mpute.test/checkout",
    limits: () => LIMITS,
    setupFeeUsd: () => o.fee ?? 0,
    forceDryRun: () => !!o.forceDry,
    now,
    log: () => {},
    serving: {
      master: () => SERVING_MASTER,
      verify: async (_ref, key) => {
        if (key !== GOOD_KEY) throw new Error("wrong key");
      },
    },
  });
  const tokenOf = (i = 0) => /'(c0t_[A-Za-z0-9_-]+)'/.exec(prov.created[i]?.boot ?? "")?.[1] ?? "";
  return { svc, gpu, prov, store, charges, uploads, funds: () => funds, tokenOf, advance: (ms: number) => (t += ms), tick: async () => (await gpu.tick(), await svc.tick()) };
}

const body = (extra: Record<string, unknown> = {}) => ({ base_model: BASE, dataset: { jsonl: JSONL }, max_cost_usd: 1, ...extra });
const err = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: TrainError) => [e.status, e.code, e.message] as const,
  );

describe("validation", () => {
  const v = (b: unknown) => {
    try {
      parseTrainBody(b, LIMITS);
      return null;
    } catch (e) {
      return [(e as TrainError).status, (e as TrainError).message] as const;
    }
  };

  test("base model: required, a Hugging Face org/name id", () => {
    expect(v({ dataset: { jsonl: JSONL }, max_cost_usd: 1 })).toEqual([400, "base_model is required: a Hugging Face model id like Qwen/Qwen2.5-0.5B-Instruct"]);
    for (const bad of ["gpt-4", "../etc/passwd", "a/b/c", "https://huggingface.co/x/y", "org/.hidden", 42]) expect(v(body({ base_model: bad }))?.[0]).toBe(400);
    expect(validBaseModel(BASE)).toBe(true);
    expect(v(body())).toBeNull();
  });

  test("not an object, unknown fields", () => {
    expect(v(null)?.[0]).toBe(400);
    expect(v([1])?.[0]).toBe(400);
    expect(v(body({ evil: 1 }))).toEqual([400, "evil is not a field (use base_model, dataset, lora, max_cost_usd, gpu, name, dry_run)"]);
  });

  test("dataset: required, one source, not empty, not oversized, https only", () => {
    expect(v(body({ dataset: undefined }))?.[1]).toStartWith("dataset is required");
    expect(v(body({ dataset: { jsonl: "   " } }))).toEqual([400, "dataset is empty"]);
    expect(v(body({ dataset: "" }))?.[1]).toStartWith("dataset is required");
    expect(v(body({ dataset: { jsonl: "x".repeat(LIMITS.maxDatasetBytes + 1) } }))?.[0]).toBe(413);
    expect(v(body({ dataset: { jsonl: JSONL, url: "https://x.test/a" } }))?.[1]).toBe("dataset takes one of jsonl, url or storage_ref (got jsonl and url)");
    expect(v(body({ dataset: { url: "http://x.test/a.jsonl" } }))).toEqual([400, "dataset.url must be an https URL"]);
    expect(v(body({ dataset: { url: "https://u:p@x.test/a" } }))?.[0]).toBe(400);
    expect(v(body({ dataset: { storage_ref: "c0p1:nothex" } }))?.[0]).toBe(400);
    expect(v(body({ dataset: { storage_ref: "c0p1:0123456789abcdef0123" } }))).toBeNull();
  });

  test("lora options are bounded and unknown ones refused", () => {
    expect(v(body({ lora: { rank: 0 } }))).toEqual([400, "lora.rank must be a whole number from 1 to 128"]);
    expect(v(body({ lora: { rank: 1.5 } }))?.[0]).toBe(400);
    expect(v(body({ lora: { lr: 1 } }))).toEqual([400, "lora.lr must be a number in (0, 0.01]"]);
    expect(v(body({ lora: { epochs: 21 } }))?.[0]).toBe(400);
    expect(v(body({ lora: { seq_len: 16 } }))?.[0]).toBe(400);
    expect(v(body({ lora: { dropout: 0.1 } }))?.[1]).toStartWith("lora.dropout is not an option");
    expect(v(body({ lora: "big" }))?.[0]).toBe(400);
    expect(v(body({ lora: { rank: 16, epochs: 2, lr: 1e-4, seq_len: 512, batch_size: 8, max_steps: 100 } }))).toBeNull();
  });

  test("max_cost_usd: required, positive, under the site cap", () => {
    expect(v(body({ max_cost_usd: undefined }))?.[1]).toStartWith("max_cost_usd is required");
    expect(v(body({ max_cost_usd: -1 }))?.[0]).toBe(400);
    expect(v(body({ max_cost_usd: "abc" }))?.[0]).toBe(400);
    expect(v(body({ max_cost_usd: 101 }))).toEqual([400, "max_cost_usd may be at most $100 per job"]);
  });

  test("gpu preferences", () => {
    expect(v(body({ gpu: { min_gpu_ram_gb: 2 } }))?.[0]).toBe(400);
    expect(v(body({ gpu: { vram: 2 } }))?.[0]).toBe(400);
    expect(v(body({ gpu: "RTX 4090" }))).toBeNull();
  });
});

describe("dataset normalization (parity with train.rs)", () => {
  test("all three shapes", () => {
    const { corpus, report } = normalizeDataset(JSONL + "\n\n");
    expect([report.records, report.text, report.prompt_completion, report.messages, report.blank]).toEqual([3, 1, 1, 1, 1]);
    expect(corpus.split("\n")[0]).toBe('{"messages":[{"role":"user","content":"What is 2+2?"},{"role":"assistant","content":"4"}]}');
    expect(corpus.split("\n")[1]).toBe('{"title":"About","text":"c0mpute rents GPUs."}');
  });

  test("malformed lines name the line", () => {
    const m = (s: string) => {
      try {
        normalizeDataset(s);
        return null;
      } catch (e) {
        return (e as Error).message;
      }
    };
    expect(m('{"text":"a"}\nnot json\n')).toStartWith("line 2: not JSON");
    expect(m('{"text":"a"}\n[1,2]\n')).toBe("line 2: each line must be a JSON object");
    expect(m('{"text":"a"}\n{"foo":"bar"}\n')).toBe('line 2: expected {"text"}, {"prompt","completion"} or {"messages"}');
    expect(m('{"text":"a"}\n{"messages":[{"role":"user","content":"q"},{"role":"assistant","content":" "}]}\n')).toBe("line 2: messages need an assistant turn to learn from");
    expect(m('{"text":"a"}\n{"messages":[{"role":"tool","content":"q"}]}\n')).toStartWith("line 2: message role must be");
    expect(m('{"text":"only one"}\n')).toBe("dataset needs at least 2 records with text (found 1)");
    expect(m(new Uint8Array([0xff, 0xfe, 0x0a]) as unknown as string)).toBe("dataset is not UTF-8");
  });
});

describe("create: dry run and refusals", () => {
  test("a dry run validates, quotes and rents nothing", async () => {
    const s = setup();
    const r = await s.svc.create(buyer, body({ dry_run: true }));
    expect(r.dry_run).toBe(true);
    if (!r.dry_run) throw new Error("expected a plan");
    const q = r.plan.quote as { offer: { price_usd_per_hour: number; gpu_name: string }; max_hours: number; estimate: { billed_hours: number; cost_usd: number } };
    expect(q.offer.price_usd_per_hour).toBe(0.25);
    expect(q.offer.gpu_name).toBe("RTX 4090");
    expect(q.max_hours).toBe(4);
    expect(q.estimate.billed_hours).toBe(1);
    expect(q.estimate.cost_usd).toBe(0.25);
    expect(r.plan.ok).toBe(true);
    expect((r.plan.dataset as { records: number }).records).toBe(3);
    expect((r.plan.job as { kind: string; base_model: string }).base_model).toBe(BASE);
    expect(s.prov.created).toHaveLength(0);
    expect(await s.svc.list(buyer)).toHaveLength(0);
    expect(s.charges).toHaveLength(0);
  });

  test("C0MPUTE_TRAIN_DRY_RUN forces every create to a plan", async () => {
    const s = setup({ forceDry: true });
    const r = await s.svc.create(buyer, body());
    expect(r.dry_run).toBe(true);
    expect(s.prov.created).toHaveLength(0);
  });

  test("a dry run lists what would block the real job", async () => {
    const s = setup({ funds: 0.1, linked: false });
    const r = await s.svc.create(buyer, body({ dry_run: true }));
    if (!r.dry_run) throw new Error("expected a plan");
    expect(r.plan.ok).toBe(false);
    expect((r.plan.blockers as string[]).join(" ")).toContain("does not cover the first GPU hour");
    expect((r.plan.blockers as string[]).join(" ")).toContain("link your c0mpute storage");
  });

  test("bad datasets, unknown models and storage refs are refused before renting", async () => {
    const s = setup();
    expect(await err(s.svc.create(buyer, body({ dataset: { jsonl: '{"text":"a"}\n{"oops":1}' } })))).toEqual([400, "bad_dataset", 'dataset: line 2: expected {"text"}, {"prompt","completion"} or {"messages"}']);
    expect((await err(s.svc.create(buyer, body({ dataset: { url: "https://x.test/missing.jsonl" } }))))?.[1]).toBe("bad_dataset");
    expect((await err(s.svc.create(buyer, body({ dataset: { storage_ref: "c0p1:0123456789abcdef0123" } }))))?.slice(0, 2)).toEqual([501, "dataset_source_not_supported"]);
    expect((await err(setup({ exists: false }).svc.create(buyer, body())))?.slice(0, 2)).toEqual([400, "bad_request"]);
    expect(s.prov.created).toHaveLength(0);
  });

  test("402 with a top-up URL when the balance is short; nothing rented", async () => {
    const s = setup({ funds: 0.1 });
    const e = await s.svc.create(buyer, body()).catch((x: TrainError) => x);
    expect(e).toBeInstanceOf(TrainError);
    expect([(e as TrainError).status, (e as TrainError).code, (e as TrainError).extra.top_up_url]).toEqual([402, "insufficient_balance", "https://c0mpute.test/checkout"]);
    expect((await err(s.svc.create({ id: "u2", coinpay_sub: null }, body())))?.slice(0, 2)).toEqual([402, "no_account"]);
    expect(s.prov.created).toHaveLength(0);
  });

  test("a cap below one GPU hour, and an unlinked storage, are refused", async () => {
    expect((await err(setup().svc.create(buyer, body({ max_cost_usd: 0.1 }))))?.slice(0, 2)).toEqual([400, "bad_request"]);
    expect((await err(setup({ fee: 1 }).svc.create(buyer, body({ max_cost_usd: 1.1 }))))?.slice(0, 2)).toEqual([400, "bad_request"]);
    expect((await err(setup({ linked: false }).svc.create(buyer, body())))?.slice(0, 2)).toEqual([409, "storage_not_linked"]);
  });
});

describe("state machine (fake provider, no real GPU)", () => {
  test("happy path: rent, boot, train, seal, done; the GPU is deleted", async () => {
    const s = setup();
    const r = await s.svc.create(buyer, body({ max_cost_usd: 1 }));
    if (r.dry_run) throw new Error("expected a job");
    expect(r.job.status).toBe("renting");
    expect(s.prov.created).toHaveLength(1);
    const boot = s.prov.created[0]!;
    expect(boot.boot).toContain(`https://c0mpute.test/api/v1/train/${r.job.id}/agent`);
    expect(validSshKey(boot.ssh_key)).toBe(true);
    const rental = await s.gpu.get(buyer, r.job.gpu.rental_id!);
    expect(rental.max_hours).toBe(4);
    const token = s.tokenOf();

    s.prov.up("i1");
    await s.tick();
    let j = await s.svc.get(buyer, r.job.id);
    expect(j.status).toBe("booting");
    expect(j.cost_usd).toBe(0.25);

    expect(await s.svc.agent.script(r.job.id, token)).toContain("infernet model train --job job.json --json");
    expect(await s.svc.agent.module(r.job.id, token)).toContain("uploadSealed");
    expect((await s.svc.agent.job(r.job.id, token)).base_model).toBe(BASE);
    expect((await s.svc.agent.dataset(r.job.id, token)).split("\n").filter(Boolean)).toHaveLength(3);

    await s.svc.agent.events(r.job.id, token, { events: [{ type: "meta", device: "cuda", total_steps: 2 }, { type: "step", step: 1, loss: 2.1 }] });
    j = await s.svc.get(buyer, r.job.id);
    expect(j.status).toBe("training");
    expect(j.progress).toMatchObject({ step: 1, total_steps: 2, loss: 2.1, device: "cuda" });

    await s.svc.agent.events(r.job.id, token, { events: [{ type: "checkpoint", step: 2, sha256: "sha256:ab" }, { type: "checkpoint_uploaded", step: 2, ref: "c0p1:aaaaaaaaaaaaaaaaaaaa", bytes: 10 }, { type: "done", reason: "complete" }] });
    expect((await s.svc.get(buyer, r.job.id)).status).toBe("uploading");
    expect((await s.svc.agent.storageIdentity(r.job.id, token)).identity).toBe("c0ps1.AAAA");
    expect((await s.svc.agent.startUpload(r.job.id, token, { bytes: 100, objects: 2 })).ingest_url).toBe("https://gateway.example");
    expect(s.uploads).toEqual(["u1"]);

    expect(await err(s.svc.agent.finish(r.job.id, token, { artifacts: [] }))).toEqual([400, "bad_request", "artifacts must include adapter_model.safetensors with its c0p1: ref"]);
    const fin = await s.svc.agent.finish(r.job.id, token, { artifacts: [{ name: "adapter_model.safetensors", ref: "c0p1:0123456789abcdef0123", bytes: 1000, key: GOOD_KEY }, { name: "adapter_config.json", ref: "c0p1:1123456789abcdef0123", key: GOOD_KEY }, { name: "../evil", ref: "c0p1:2123456789abcdef0123" }] });
    // The data keys are kept sealed for serving, never on the job.
    const kept = await s.store.serving(r.job.id);
    expect(openKeys(SERVING_MASTER, r.job.id, kept!.sealed)).toEqual({
      "adapter_model.safetensors": { ref: "c0p1:0123456789abcdef0123", key: GOOD_KEY },
      "adapter_config.json": { ref: "c0p1:1123456789abcdef0123", key: GOOD_KEY },
    });
    expect(JSON.stringify(await s.svc.get(buyer, r.job.id))).not.toContain(GOOD_KEY);
    expect(fin.model).toBe(modelIdFor(BASE, r.job.id));
    j = await s.svc.get(buyer, r.job.id);
    expect(j.status).toBe("done");
    expect(j.adapter_ref).toBe("c0p1:0123456789abcdef0123");
    expect(j.artifacts.map((a) => a.name)).toEqual(["checkpoint-2.safetensors", "adapter_model.safetensors", "adapter_config.json"]);
    expect(j.checkpoints[0]!.ref).toBe("c0p1:aaaaaaaaaaaaaaaaaaaa");
    expect(s.prov.destroyed).toEqual(["i1"]);
    expect((await s.gpu.get(buyer, r.job.gpu.rental_id!)).status).toBe("stopped");
    expect(await s.store.corpus(r.job.id)).toBeNull();
    // The token dies with the job.
    expect((await err(s.svc.agent.job(r.job.id, token)))?.[0]).toBe(410);
    expect(s.charges.map((c) => c.kind)).toEqual(["rent.gpu"]);
    // The model id resolves for its owner only.
    expect((await s.svc.resolveModel(buyer, fin.model)).id).toBe(r.job.id);
  });

  test("an owner grants serving keys for an adapter sealed only to them", async () => {
    const s = setup();
    const r = await s.svc.create(buyer, body());
    if (r.dry_run) throw new Error("expected a job");
    const keys = { keys: { "adapter_model.safetensors": GOOD_KEY, "adapter_config.json": `https://gateway.c0mpute.com/p/1123456789abcdef0123/#k=${GOOD_KEY}` } };
    expect((await err(s.svc.grantServing(buyer, r.job.id, keys)))?.slice(0, 2)).toEqual([409, "model_not_ready"]);
    s.prov.up("i1");
    await s.tick();
    // Finished by a box from before serving keys: no keys reported.
    await s.svc.agent.finish(r.job.id, s.tokenOf(), { artifacts: [{ name: "adapter_model.safetensors", ref: "c0p1:0123456789abcdef0123" }, { name: "adapter_config.json", ref: "c0p1:1123456789abcdef0123" }] });
    expect(await s.store.serving(r.job.id)).toBeNull();
    expect((await err(s.svc.grantServing({ id: "u2", coinpay_sub: "x" }, r.job.id, keys)))?.slice(0, 2)).toEqual([404, "not_found"]);
    expect((await err(s.svc.grantServing(buyer, r.job.id, { keys: { "adapter_model.safetensors": GOOD_KEY } })))?.slice(0, 2)).toEqual([400, "bad_request"]);
    expect((await err(s.svc.grantServing(buyer, r.job.id, { keys: { "adapter_model.safetensors": "B".repeat(43), "adapter_config.json": GOOD_KEY } })))?.slice(0, 2)).toEqual([400, "bad_key"]);
    const g = await s.svc.grantServing(buyer, r.job.id, keys);
    expect(g).toEqual({ id: r.job.id, model: modelIdFor(BASE, r.job.id), files: ["adapter_model.safetensors", "adapter_config.json"] });
    expect(openKeys(SERVING_MASTER, r.job.id, (await s.store.serving(r.job.id))!.sealed)["adapter_config.json"]).toEqual({ ref: "c0p1:1123456789abcdef0123", key: GOOD_KEY });
  });

  test("a rental that never starts fails the job and the box is deleted, nothing charged", async () => {
    const s = setup();
    const r = await s.svc.create(buyer, body());
    if (r.dry_run) throw new Error("expected a job");
    s.prov.boxes.set("i1", { state: "dead", detail: "no gpu" });
    await s.tick();
    const j = await s.svc.get(buyer, r.job.id);
    expect(j.status).toBe("failed");
    expect(j.error).toContain("the GPU did not start");
    expect(s.prov.destroyed).toEqual(["i1"]);
    expect(s.charges).toHaveLength(0);
  });

  test("a trainer error fails the job and deletes the GPU", async () => {
    const s = setup();
    const r = await s.svc.create(buyer, body());
    if (r.dry_run) throw new Error("expected a job");
    s.prov.up("i1");
    await s.tick();
    await s.svc.agent.events(r.job.id, s.tokenOf(), { events: [{ type: "error", message: "CUDA out of memory" }] });
    const j = await s.svc.get(buyer, r.job.id);
    expect(j.status).toBe("failed");
    expect(j.error).toBe("trainer error: CUDA out of memory");
    expect(s.prov.destroyed).toEqual(["i1"]);
  });

  test("a silent trainer is timed out and its GPU deleted", async () => {
    const s = setup();
    const r = await s.svc.create(buyer, body({ max_cost_usd: 5 }));
    if (r.dry_run) throw new Error("expected a job");
    s.prov.up("i1");
    await s.tick();
    await s.svc.agent.events(r.job.id, s.tokenOf(), { events: [{ type: "step", step: 1 }] });
    s.advance(AGENT_STALL_MS + 60_000);
    await s.tick();
    expect((await s.svc.get(buyer, r.job.id)).status).toBe("failed");
    expect(s.prov.destroyed).toEqual(["i1"]);
  });

  test("cancel deletes the GPU at once and kills the token", async () => {
    const s = setup();
    const r = await s.svc.create(buyer, body());
    if (r.dry_run) throw new Error("expected a job");
    s.prov.up("i1");
    await s.tick();
    const c = await s.svc.cancel(buyer, r.job.id);
    expect(c.status).toBe("cancelled");
    expect(s.prov.destroyed).toEqual(["i1"]);
    expect((await err(s.svc.agent.events(r.job.id, s.tokenOf(), { events: [] })))?.[0]).toBe(410);
    // Cancelling again is a no-op; someone else cannot see or cancel it.
    expect((await s.svc.cancel(buyer, r.job.id)).status).toBe("cancelled");
    expect((await err(s.svc.cancel({ id: "u2", coinpay_sub: "x" }, r.job.id)))?.[0]).toBe(404);
  });

  test("the cost cap: the GPU is deleted after the hours max_cost_usd pays for", async () => {
    const s = setup();
    const r = await s.svc.create(buyer, body({ max_cost_usd: 0.5, lora: { epochs: 20 } }));
    if (r.dry_run) throw new Error("expected a job");
    expect(r.job.max_hours).toBe(2);
    s.prov.up("i1");
    await s.tick();
    await s.svc.agent.events(r.job.id, s.tokenOf(), { events: [{ type: "step", step: 1 }] });
    for (let i = 0; i < 26; i++) {
      s.advance(5 * 60_000);
      await s.svc.agent.events(r.job.id, s.tokenOf(), { events: [{ type: "heartbeat" }] }).catch(() => {});
      await s.tick();
    }
    const j = await s.svc.get(buyer, r.job.id);
    expect(j.status).toBe("failed");
    expect(j.error).toContain("max_cost_usd ($0.5) was reached after 2 GPU hour(s)");
    expect(j.cost_usd).toBeLessThanOrEqual(0.5);
    expect(s.charges.reduce((a, c) => a + c.cost_usd, 0)).toBe(0.5);
    expect(s.prov.destroyed).toEqual(["i1"]);
    expect(HOUR_MS).toBe(3_600_000);
  });

  test("a setup fee is charged once when training starts", async () => {
    const s = setup({ fee: 0.5 });
    const r = await s.svc.create(buyer, body({ max_cost_usd: 1 }));
    if (r.dry_run) throw new Error("expected a job");
    expect(r.job.max_hours).toBe(2);
    s.prov.up("i1");
    await s.tick();
    await s.svc.agent.events(r.job.id, s.tokenOf(), { events: [{ type: "meta" }] });
    await s.svc.agent.events(r.job.id, s.tokenOf(), { events: [{ type: "step", step: 1 }] });
    expect(s.charges.map((c) => [c.idem_key.split(":").pop(), c.cost_usd])).toEqual([
      ["h0", 0.25],
      ["fee", 0.5],
    ]);
    expect((await s.svc.get(buyer, r.job.id)).cost_usd).toBe(0.75);
  });

  test("a wrong agent token is refused", async () => {
    const s = setup();
    const r = await s.svc.create(buyer, body());
    if (r.dry_run) throw new Error("expected a job");
    expect((await err(s.svc.agent.job(r.job.id, "c0t_nope")))?.[0]).toBe(401);
    expect((await err(s.svc.agent.job("ft_doesnotexist0000", s.tokenOf())))?.[0]).toBe(401);
  });

  test("at most two active jobs per account", async () => {
    const s = setup();
    await s.svc.create(buyer, body());
    await s.svc.create(buyer, body());
    expect((await err(s.svc.create(buyer, body())))?.slice(0, 2)).toEqual([429, "too_many"]);
  });
});

describe("fine-tuned model ids", () => {
  test("parse ft:<base>:<id>", () => {
    expect(parseModelId("ft:Qwen/Qwen2.5-0.5B-Instruct:ft_abcdefghijklmnop")).toEqual({ base: BASE, id: "ft_abcdefghijklmnop" });
    expect(parseModelId("ft:nope")).toBeNull();
    expect(parseModelId("qwen2.5:0.5b")).toBeNull();
  });

  test("only the owner's finished job resolves", async () => {
    const s = setup();
    const r = await s.svc.create(buyer, body());
    if (r.dry_run) throw new Error("expected a job");
    const id = modelIdFor(BASE, r.job.id);
    expect((await err(s.svc.resolveModel(buyer, id)))?.slice(0, 2)).toEqual([409, "model_not_ready"]);
    expect((await err(s.svc.resolveModel({ id: "u2", coinpay_sub: "x" }, id)))?.slice(0, 2)).toEqual([404, "model_not_found"]);
    expect((await err(s.svc.resolveModel(buyer, modelIdFor("other/base", r.job.id))))?.slice(0, 2)).toEqual([404, "model_not_found"]);
    expect((await err(s.svc.resolveModel(buyer, "ft:x")))?.slice(0, 2)).toEqual([400, "bad_model"]);
  });
});

describe("MCP tools", () => {
  test("shapes", () => {
    expect([...TRAIN_TOOL_NAMES]).toEqual(["train_create", "train_status", "train_list", "train_cancel"]);
    const create = TRAIN_TOOLS.find((t) => t.name === "train_create")!;
    expect(create.inputSchema.required).toEqual(["base_model", "dataset", "max_cost_usd"]);
    for (const t of TRAIN_TOOLS) expect(t.annotations.title).toBeTruthy();
    expect(TRAIN_TOOLS.find((t) => t.name === "train_cancel")!.annotations.destructiveHint).toBe(true);
  });

  test("train_create needs confirm_charge unless it is a dry run", async () => {
    const s = setup();
    const no = await trainTool("train_create", body(), buyer, s.svc);
    expect(no.isError).toBe(true);
    expect(s.prov.created).toHaveLength(0);
    const dry = await trainTool("train_create", body({ dry_run: true }), buyer, s.svc);
    expect(dry.isError).toBeUndefined();
    expect(JSON.parse(dry.text).dry_run).toBe(true);
    const bad = await trainTool("train_create", body({ base_model: "nope", dry_run: true }), buyer, s.svc);
    expect(bad.isError).toBe(true);
    expect(JSON.parse(bad.text).code).toBe("bad_request");
    const yes = JSON.parse((await trainTool("train_create", body({ confirm_charge: true }), buyer, s.svc)).text);
    expect(yes.job.status).toBe("renting");
    expect(JSON.parse((await trainTool("train_list", {}, buyer, s.svc)).text)).toHaveLength(1);
    expect(JSON.parse((await trainTool("train_status", { id: yes.job.id }, buyer, s.svc)).text).id).toBe(yes.job.id);
    expect(JSON.parse((await trainTool("train_cancel", { id: yes.job.id }, buyer, s.svc)).text).status).toBe("cancelled");
    expect((await trainTool("train_status", { id: "ft_nope" }, buyer, s.svc)).isError).toBe(true);
  });
});

describe("the box", () => {
  test("boot script carries the job URL and token, nothing else", () => {
    const b = bootScript("https://c0mpute.com/api/v1/train/ft_abcdefghijklmnop/agent", "c0t_abc-_123");
    expect(b).toContain("'c0t_abc-_123'");
    expect(b).toContain("/opt/c0train/run.sh");
    expect(() => bootScript("https://x'; rm -rf /", "t")).toThrow();
    expect(() => bootScript("https://x", "t$(id)")).toThrow();
  });

  test("run.sh and agent.mjs", () => {
    const run = runScript();
    expect(run).toContain("infernet model runtime setup --peft --yes");
    expect(run).toContain("node agent.mjs upload");
    const mod = agentModule();
    expect(mod).toContain('const DIR = "/opt/c0train"');
    expect(mod).toContain('"adapter_model.safetensors"');
    expect(mod).not.toContain("${");
    // Each file's storage data key goes to /finish (kept sealed for serving).
    expect(mod).toContain("key: up.key");
  });

  test("job config matches c0mpute train lora", () => {
    const j = jobConfig({ name: "n", base_model: BASE, lora: { lr: 2e-4, batch_size: 4, epochs: 1, seq_len: 256, rank: 8, max_steps: 10 }, system_prompt: "be brief" });
    expect(j).toEqual({
      name: "n",
      kind: "lora",
      base_model: BASE,
      dataset: { url: "/opt/c0train/corpus.jsonl", format: "jsonl" },
      hyperparams: { lr: 2e-4, batch_size: 4, epochs: 1, seq_len: 256, lora_r: 8, max_steps: 10 },
      output: { destination_url: "/opt/c0train/adapter", format: "peft-lora" },
      system_prompt: "be brief",
    });
  });

  test("throwaway SSH keys are valid OpenSSH lines", () => {
    expect(validSshKey(throwawaySshKey())).toBe(true);
  });

  test("Vast appends the boot script to its onstart (no network: fake fetch)", async () => {
    const bodies: Record<string, unknown>[] = [];
    const vast = createVast({
      key: () => "k",
      fetch: (async (_u: string, init: RequestInit) => {
        bodies.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({ new_contract: 7 }), { status: 200 });
      }) as unknown as typeof fetch,
    });
    const key = throwawaySshKey();
    const offer = { id: "vast:1", provider: "vast", provider_offer_id: "1", gpu_name: "RTX 4090", num_gpus: 1, gpu_ram_gb: 24, cpu_cores: 8, cpu_ram_gb: 32, disk_gb: 40, location: null, reliability: null, cost_usd_per_hour: 0.3 };
    expect(await vast.create({ offer, image: "pytorch", ssh_key: key, label: "x", boot: bootScript("https://c0mpute.com/api/v1/train/ft_abcdefghijklmnop/agent", "c0t_x") })).toBe("7");
    const onstart = String(bodies[0]!.onstart);
    expect(onstart).toContain(key);
    expect(onstart).toContain("/opt/c0train/run.sh");
    expect(onstart.match(/^#!/gm)).toHaveLength(1);
    expect(vast.bootScript).toBe(true);
  });
});
