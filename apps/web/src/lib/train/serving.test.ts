import { describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { Database } from "bun:sqlite";
import type { Sql } from "../chat/store";
import {
  adapterDigest,
  completionBody,
  completionSse,
  createAdapterServing,
  inferRequest,
  keysFromFinish,
  openKeys,
  parseGrant,
  priceFrom,
  sealKeys,
  ndjsonEvents,
  ServeError,
  servingMaster,
  type GatewayAnswer,
  type ServeJob,
} from "./serving";
import { createTrainStore } from "./store";
import { toChatCompletions } from "../chat/anthropic";

function memSql(): Sql {
  const db = new Database(":memory:");
  return {
    all: async (q, p = []) => db.query(q).all(...(p as never[])) as Record<string, unknown>[],
    run: async (q, p = []) => {
      db.query(q).run(...(p as never[]));
    },
  };
}

const KEY_A = randomBytes(32).toString("base64url");
const KEY_B = randomBytes(32).toString("base64url");
const REF_A = "c0p1:0123456789abcdef0123";
const REF_B = "c0p1:1123456789abcdef0123";
const ARTS = [
  { name: "adapter_model.safetensors", ref: REF_A },
  { name: "adapter_config.json", ref: REF_B },
];
const BASE = "Qwen/Qwen2.5-0.5B-Instruct";
const JOB: ServeJob = { id: "ft_abcdefghijklmnop", base_model: BASE, coinpay_sub: "cp_1", artifacts: ARTS, lora: { system_prompt: "You are terse." } };
const MODEL = `ft:${BASE}:${JOB.id}`;
const user = { id: "u1", coinpay_sub: "cp_1" };

async function err(p: Promise<unknown>) {
  try {
    await p;
    return null;
  } catch (e) {
    if (e instanceof ServeError) return [e.status, e.code, e.message] as const;
    throw e;
  }
}

describe("serving keys at rest", () => {
  const master = servingMaster("", "ab".repeat(32))!;

  test("master key: own hex, else derived from the ticket seed, else none", () => {
    expect(servingMaster("11".repeat(32), "")!.toString("hex")).toBe("11".repeat(32));
    expect(master).toHaveLength(32);
    expect(master.toString("hex")).not.toBe("ab".repeat(32));
    expect(servingMaster("", "")).toBeNull();
  });

  test("sealed to one job", () => {
    const keys = { "adapter_model.safetensors": { ref: REF_A, key: KEY_A } };
    const sealed = sealKeys(master, JOB.id, keys);
    expect(sealed.startsWith("k1.")).toBe(true);
    expect(sealed).not.toContain(KEY_A);
    expect(openKeys(master, JOB.id, sealed)).toEqual(keys);
    expect(() => openKeys(master, "ft_otherotherother0", sealed)).toThrow();
    expect(() => openKeys(servingMaster("22".repeat(32), "")!, JOB.id, sealed)).toThrow();
  });

  test("keys the box reports at finish", () => {
    expect(keysFromFinish([{ name: "adapter_model.safetensors", ref: REF_A, key: KEY_A }, { name: "adapter_config.json", ref: REF_B, key: KEY_B }, { name: "TRAINING.md", ref: REF_B, key: KEY_B }])).toEqual({
      "adapter_model.safetensors": { ref: REF_A, key: KEY_A },
      "adapter_config.json": { ref: REF_B, key: KEY_B },
    });
    expect(keysFromFinish([{ name: "adapter_config.json", ref: REF_B, key: KEY_B }])).toBeNull();
    expect(keysFromFinish([{ name: "adapter_model.safetensors", ref: REF_A, key: "short" }])).toBeNull();
  });

  test("an owner's grant: links or bare keys, for this job's objects only", () => {
    const link = (ref: string, key: string) => `https://gateway.c0mpute.com/p/${ref.slice(5)}/#k=${key}`;
    expect(parseGrant({ keys: { "adapter_model.safetensors": link(REF_A, KEY_A), "adapter_config.json": KEY_B } }, ARTS)).toEqual({
      "adapter_model.safetensors": { ref: REF_A, key: KEY_A },
      "adapter_config.json": { ref: REF_B, key: KEY_B },
    });
    expect(() => parseGrant({ keys: { "adapter_model.safetensors": link(REF_B, KEY_A), "adapter_config.json": KEY_B } }, ARTS)).toThrow("another object");
    expect(() => parseGrant({ keys: { "adapter_model.safetensors": KEY_A } }, ARTS)).toThrow("adapter_config.json");
    expect(() => parseGrant({ keys: { "adapter_config.json": KEY_B } }, ARTS)).toThrow("adapter_model.safetensors");
    expect(() => parseGrant({ keys: { "../x": KEY_B } }, ARTS)).toThrow("may name only");
    expect(() => parseGrant({}, ARTS)).toThrow();
  });
});

describe("the adapter digest matches text.rs adapter_cache_key", () => {
  test("name, NUL, sha256 ref (or -), newline per file, in order", () => {
    const w = new TextEncoder().encode("weights");
    const c = new TextEncoder().encode("{}");
    const ref = (b: Uint8Array) => `sha256:${createHash("sha256").update(b).digest("hex")}`;
    const want = createHash("sha256")
      .update(`adapter_model.safetensors\0${ref(w)}\nadapter_config.json\0${ref(c)}\nmanifest.json\0-\n`)
      .digest("hex");
    expect(adapterDigest({ "adapter_model.safetensors": w, "adapter_config.json": c })).toEqual({ digest: want, adapter_hash: ref(w) });
    expect(() => adapterDigest({ "adapter_config.json": c })).toThrow();
  });
});

describe("the request a worker takes", () => {
  test("text only, no tools, the job's system prompt when none given", () => {
    const r = inferRequest({ messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], max_tokens: 5000, stream: true, stream_options: { include_usage: true } }, "be brief");
    expect(r).toEqual({ messages: [{ role: "system", content: "be brief" }, { role: "user", content: "hi" }], max_new_tokens: 1024, stream: true, include_usage: true });
    expect(inferRequest({ messages: [{ role: "developer", content: "x" }, { role: "user", content: "y" }] }, "be brief").messages[0]).toEqual({ role: "system", content: "x" });
    expect(inferRequest({ messages: [{ role: "user", content: "y" }] }, null).max_new_tokens).toBe(512);
    expect(() => inferRequest({ messages: [{ role: "user", content: "y" }], tools: [{ type: "function" }] }, null)).toThrow("tools");
    expect(() => inferRequest({ messages: [{ role: "tool", content: "y" }] }, null)).toThrow();
    expect(() => inferRequest({ messages: [{ role: "user", content: [{ type: "image_url" }] }] }, null)).toThrow("text only");
    expect(() => inferRequest({ messages: [] }, null)).toThrow();
  });

  test("long conversations drop their oldest turns, keeping the system message", () => {
    const msgs = [{ role: "system", content: "s" }, ...Array.from({ length: 40 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `m${i}` }))];
    const r = inferRequest({ messages: msgs }, null);
    expect(r.messages).toHaveLength(24);
    expect(r.messages[0]).toEqual({ role: "system", content: "s" });
    expect(r.messages.at(-1)).toEqual({ role: "assistant", content: "m39" });
    const big = "x".repeat(20 * 1024);
    expect(inferRequest({ messages: [{ role: "user", content: big }, { role: "user", content: big }] }, null).messages).toHaveLength(1);
    expect(() => inferRequest({ messages: [{ role: "user", content: "x".repeat(40 * 1024) }] }, null)).toThrow("KiB");
  });

  test("posted price: the model's row, else the default", () => {
    const table = { default_model_price: { input_per_m_usd: 0.03, output_per_m_usd: 0.12 }, models: [{ model: BASE, input_per_m_usd: 0.01, output_per_m_usd: 0.05 }] };
    expect(priceFrom(table, BASE)).toEqual({ inPerM: 0.01, outPerM: 0.05 });
    expect(priceFrom(table, "other/x")).toEqual({ inPerM: 0.03, outPerM: 0.12 });
    expect(priceFrom(null, BASE)).toEqual({ inPerM: 0.03, outPerM: 0.12 });
  });
});

describe("responses", () => {
  const a = { text: "hello", promptTokens: 3, completionTokens: 2, jobId: "j1", worker: "12D3", costUsd: 0.000001 };
  test("JSON is an OpenAI chat.completion", () => {
    const b = completionBody(MODEL, a, 1);
    expect(b.choices[0]!.message).toEqual({ role: "assistant", content: "hello" });
    expect(b.usage).toEqual({ prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 });
    expect(b.model).toBe(MODEL);
  });
  test("stream: the whole answer in one chunk, then stop and [DONE]", () => {
    const lines = completionSse(MODEL, a, true, 1).trim().split("\n\n");
    expect(lines).toHaveLength(3);
    const first = JSON.parse(lines[0]!.slice(6));
    expect(first.choices[0].delta).toEqual({ role: "assistant", content: "hello" });
    const last = JSON.parse(lines[1]!.slice(6));
    expect(last.choices[0].finish_reason).toBe("stop");
    expect(last.usage.total_tokens).toBe(5);
    expect(lines[2]).toBe("data: [DONE]");
    expect(completionSse(MODEL, a, false, 1)).not.toContain("usage");
  });
});

function harness(o: { gateway?: (b: Record<string, unknown>, opts?: { stream?: boolean }) => GatewayAnswer; noGateway?: boolean; balance?: number | null; granted?: boolean } = {}) {
  const master = servingMaster("33".repeat(32), "")!;
  const store = createTrainStore(memSql());
  const weights = randomBytes(64);
  const config = new TextEncoder().encode('{"r":8}');
  const objects: Record<string, Uint8Array> = { [REF_A]: weights, [REF_B]: config };
  const opens: string[] = [];
  const calls: Record<string, unknown>[] = [];
  const charges: { idem_key: string; kind: string; cost_usd: number; provider: string }[] = [];
  let held = false;
  const gw = o.gateway ?? ((b: Record<string, unknown>, _opts?: { stream?: boolean }): GatewayAnswer => {
    if (b.adapter_files) held = true;
    if (!held) return { status: 409, body: { ok: false, error: "adapter_unknown" } };
    return { status: 200, body: { ok: true, text: "answer", tokens: 4, job_id: `job${calls.length}`, worker_peer_id: "12D3KooWAbCdEfGhJkLmNpQrStUvWxYz123456789abcdefghijk" } };
  });
  const svc = createAdapterServing({
    load: (id) => store.serving(id),
    remember: (id, d, h) => store.rememberDigest(id, d, h),
    master: () => master,
    openObject: async (ref, key) => {
      opens.push(ref);
      if (key !== (ref === REF_A ? KEY_A : KEY_B)) throw new Error("wrong key");
      return objects[ref]!;
    },
    gateway: o.noGateway
      ? null
      : async (b, _signal, opts) => {
          calls.push(b);
          return gw(b, opts);
        },
    price: async () => ({ inPerM: 1, outPerM: 2 }),
    balance: async () => (o.balance === undefined ? 10 : o.balance),
    charge: async (_s, body) => {
      charges.push(body);
      return { charged: true };
    },
    topUpUrl: "https://c0mpute.test/checkout",
    siteUrl: "https://c0mpute.test",
    log: () => {},
  });
  const grant = () => store.putServing(JOB.id, sealKeys(master, JOB.id, { "adapter_model.safetensors": { ref: REF_A, key: KEY_A }, "adapter_config.json": { ref: REF_B, key: KEY_B } }));
  return { svc, store, calls, charges, opens, weights, config, grant, setHeld: (v: boolean) => (held = v) };
}

const ask = (extra: Record<string, unknown> = {}) => ({ model: MODEL, messages: [{ role: "user", content: "price it?" }], max_tokens: 16, ...extra });

describe("serving a fine-tune (fake gateway, no network)", () => {
  test("no keys yet: 409 with what to grant", async () => {
    const h = harness();
    const e = await err(h.svc.chat(user, JOB, MODEL, ask()));
    expect(e?.slice(0, 2)).toEqual([409, "adapter_key_missing"]);
    expect(e?.[2]).toContain(`c0mpute storage link ${REF_A}`);
    expect(h.calls).toHaveLength(0);
  });

  test("first chat sends the files once; later chats name the digest only", async () => {
    const h = harness();
    await h.grant();
    const r1 = await h.svc.chat(user, JOB, MODEL, ask());
    expect(r1.answer!.text).toBe("answer");
    expect(h.calls).toHaveLength(1);
    const b1 = h.calls[0]!;
    const want = adapterDigest({ "adapter_model.safetensors": h.weights, "adapter_config.json": h.config });
    expect(b1.adapter_digest).toBe(want.digest);
    expect(b1.adapter_hash).toBe(want.adapter_hash);
    expect(b1.base_model).toBe(BASE);
    expect(b1.max_new_tokens).toBe(16);
    expect(b1.messages).toEqual([{ role: "system", content: "You are terse." }, { role: "user", content: "price it?" }]);
    expect(Buffer.from((b1.adapter_files as Record<string, string>)["adapter_model.safetensors"]!, "base64").equals(h.weights)).toBe(true);
    expect((await h.store.serving(JOB.id))?.digest).toBe(want.digest);

    const r2 = await h.svc.chat(user, JOB, MODEL, ask({ stream: true }));
    expect(r2.stream).toBe(true);
    expect(h.calls).toHaveLength(2);
    expect(h.calls[1]!.adapter_files).toBeUndefined();
    expect(h.opens).toEqual([REF_A, REF_B]);

    // Billed to the owner at the posted price: ~5 prompt tokens x $1/M + 4 completion x $2/M.
    expect(h.charges).toHaveLength(2);
    expect(h.charges[0]!.kind).toBe("chat.adapter");
    expect(h.charges[0]!.idem_key).toBe(`ft:${JOB.id}:job1`);
    expect(h.charges[0]!.provider).toBe("c0mpute:12D3KooWAbCdEfGhJkLmNpQrStUvWxYz123456789abcdefghijk");
    expect(h.charges[0]!.cost_usd).toBeCloseTo((r1.answer!.promptTokens * 1 + 4 * 2) / 1e6, 9);
  });

  test("a gateway that forgot the adapter (restart) gets the files again", async () => {
    const h = harness();
    await h.grant();
    await h.svc.chat(user, JOB, MODEL, ask());
    h.setHeld(false);
    const r = await h.svc.chat(user, JOB, MODEL, ask());
    expect(r.answer!.text).toBe("answer");
    expect(h.calls.map((c) => !!c.adapter_files)).toEqual([true, false, true]);
  });

  test("no worker: 503 no_adapter_worker, never a paid fallback", async () => {
    const h = harness({ gateway: () => ({ status: 503, body: { ok: false, error: "no_adapter_worker", detail: "nobody bid" } }) });
    await h.grant();
    const e = await err(h.svc.chat(user, JOB, MODEL, ask()));
    expect(e?.slice(0, 2)).toEqual([503, "no_adapter_worker"]);
    expect(e?.[2]).toContain("infernet.text.infer");
    expect(h.charges).toHaveLength(0);
    const old = harness({ gateway: () => ({ status: 404, body: {} }) });
    await old.grant();
    expect((await err(old.svc.chat(user, JOB, MODEL, ask())))?.slice(0, 2)).toEqual([503, "no_adapter_worker"]);
    const none = harness({ noGateway: true });
    await none.grant();
    expect((await err(none.svc.chat(user, JOB, MODEL, ask())))?.slice(0, 2)).toEqual([503, "no_adapter_worker"]);
  });

  test("a failed worker is a 502 and is not charged", async () => {
    const h = harness({ gateway: () => ({ status: 502, body: { ok: false, error: "adapter_infer_failed", detail: "generate failed" } }) });
    await h.grant();
    expect((await err(h.svc.chat(user, JOB, MODEL, ask())))?.slice(0, 2)).toEqual([502, "adapter_infer_failed"]);
    expect(h.charges).toHaveLength(0);
  });

  test("payment: a CoinPay account and enough balance", async () => {
    const h = harness({ balance: 0 });
    await h.grant();
    expect((await err(h.svc.chat(user, JOB, MODEL, ask())))?.slice(0, 2)).toEqual([402, "insufficient_balance"]);
    expect((await err(h.svc.chat({ id: "u1", coinpay_sub: null }, JOB, MODEL, ask())))?.slice(0, 2)).toEqual([402, "payment_required"]);
    expect(h.calls).toHaveLength(0);
  });
});

const WORKER = "12D3KooWAbCdEfGhJkLmNpQrStUvWxYz123456789abcdefghijk";

/** SSE text -> the JSON chunks (and "[DONE]"). */
function chunks(sse: string): Array<Record<string, unknown> | "[DONE]"> {
  return sse
    .split("\n\n")
    .filter((l) => l.startsWith("data: "))
    .map((l) => (l === "data: [DONE]" ? "[DONE]" : (JSON.parse(l.slice(6)) as Record<string, unknown>)));
}

describe("token streaming (stream: true)", () => {
  // A gateway that streams: deltas as the worker writes them, then done.
  function streaming(lines: Array<Record<string, unknown>>, gate?: Promise<void>) {
    const asked: Array<{ stream?: boolean } | undefined> = [];
    const gateway = (_b: Record<string, unknown>, opts?: { stream?: boolean }): GatewayAnswer => {
      asked.push(opts);
      if (!opts?.stream) return { status: 200, body: { ok: true, text: "whole", tokens: 1, job_id: "j", worker_peer_id: WORKER } };
      return {
        status: 200,
        body: {},
        events: (async function* () {
          for (const [i, l] of lines.entries()) {
            if (i === 1 && gate) await gate;
            yield l;
          }
        })(),
      };
    };
    return { asked, gateway };
  }

  test("deltas go out as chat.completion.chunks as they arrive; billed once on done", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const g = streaming(
      [
        { type: "delta", text: "Charge " },
        { type: "delta", text: "for " },
        { type: "delta", text: "value." },
        { type: "done", ok: true, text: "Charge for value.", tokens: 4, job_id: "jobS", worker_peer_id: WORKER },
      ],
      gate,
    );
    const h = harness({ gateway: g.gateway });
    await h.grant();
    const r = await h.svc.chat(user, JOB, MODEL, ask({ stream: true, stream_options: { include_usage: true } }));
    expect(g.asked[0]).toEqual({ stream: true });
    expect(r.answer).toBeNull();
    const reader = r.sse!.getReader();
    const dec = new TextDecoder();
    // The first token is readable while the worker is still writing the rest.
    const first = chunks(dec.decode((await reader.read()).value));
    expect((first[0] as { choices: Array<{ delta: unknown }> }).choices[0]!.delta).toEqual({ role: "assistant", content: "Charge " });
    expect(h.charges).toHaveLength(0);
    release();
    let rest = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      rest += dec.decode(value);
    }
    const all = chunks(rest);
    const deltas = all.filter((c): c is Record<string, unknown> => c !== "[DONE]").map((c) => (c.choices as Array<{ delta: { content?: string } }>)[0]?.delta.content ?? "");
    expect(deltas.join("")).toBe("for value.");
    const stop = all.at(-2) as { choices: Array<{ finish_reason: string }>; usage: { completion_tokens: number }; x_c0mpute: { cost_usd: number; job_id: string } };
    expect(stop.choices[0]!.finish_reason).toBe("stop");
    expect(stop.usage.completion_tokens).toBe(4);
    expect(stop.x_c0mpute.job_id).toBe("jobS");
    expect(all.at(-1)).toBe("[DONE]");
    expect(h.charges).toHaveLength(1);
    expect(h.charges[0]!.idem_key).toBe(`ft:${JOB.id}:jobS`);
    expect(stop.x_c0mpute.cost_usd).toBeCloseTo(h.charges[0]!.cost_usd, 9);
  });

  test("a worker failure mid-stream ends with an error chunk and no charge", async () => {
    const g = streaming([
      { type: "delta", text: "Char" },
      { type: "error", status: 502, error: "adapter_infer_failed", detail: "generate failed" },
    ]);
    const h = harness({ gateway: g.gateway });
    await h.grant();
    const r = await h.svc.chat(user, JOB, MODEL, ask({ stream: true }));
    const all = chunks(await new Response(r.sse).text());
    expect((all[1] as { error: { code: string } }).error.code).toBe("adapter_infer_failed");
    expect(all.at(-1)).toBe("[DONE]");
    expect(h.charges).toHaveLength(0);
  });

  test("a gateway or worker that cannot stream answers whole: one chunk (fallback), still billed", async () => {
    const h = harness();
    await h.grant();
    const r = await h.svc.chat(user, JOB, MODEL, ask({ stream: true }));
    expect(r.sse).toBeNull();
    expect(r.stream).toBe(true);
    expect(r.answer!.text).toBe("answer");
    expect(h.charges).toHaveLength(1);
    // A non-streamed request never asks the gateway to stream.
    const g = streaming([]);
    const h2 = harness({ gateway: g.gateway });
    await h2.grant();
    await h2.svc.chat(user, JOB, MODEL, ask());
    expect(g.asked).toEqual([undefined]);
  });

  test("NDJSON from the gateway: split across reads, junk lines skipped", async () => {
    const enc = new TextEncoder();
    const parts = ['{"type":"delta","te', 'xt":"a"}\nnot json\n\n{"type":"de', 'lta","text":"b"}\n{"type":"done","ok":true,"text":"ab"}'];
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        for (const p of parts) c.enqueue(enc.encode(p));
        c.close();
      },
    });
    const out = [];
    for await (const ev of ndjsonEvents(body)) out.push(ev);
    expect(out).toEqual([{ type: "delta", text: "a" }, { type: "delta", text: "b" }, { type: "done", ok: true, text: "ab" }]);
  });
});

describe("/v1/messages", () => {
  test("an ft: model passes through to the same chat handler", () => {
    const chat = toChatCompletions({ model: MODEL, max_tokens: 64, messages: [{ role: "user", content: "hi" }] });
    expect(chat.model).toBe(MODEL);
    const r = inferRequest(chat as Record<string, unknown>, null);
    expect(r.messages.at(-1)).toEqual({ role: "user", content: "hi" });
    expect(r.max_new_tokens).toBe(64);
  });
});
