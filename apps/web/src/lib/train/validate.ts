// Managed fine-tuning (DIP 0056): the request check. Everything a person can
// get wrong is refused here with a 400 that names the field, before any
// network call, balance read or rental.

export class TrainError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

const bad = (message: string, extra: Record<string, unknown> = {}) => new TrainError(400, "bad_request", message, extra);

/** `org/name` with the characters Hugging Face allows: never a path or URL (train.rs valid_base_model). */
export function validBaseModel(s: unknown): s is string {
  if (typeof s !== "string") return false;
  const parts = s.split("/");
  if (parts.length !== 2) return false;
  return parts.every((p) => p.length > 0 && p.length <= 96 && !p.startsWith(".") && !p.includes("..") && /^[A-Za-z0-9._-]+$/.test(p));
}

export type LoraOptions = {
  epochs: number;
  rank: number;
  lr: number;
  seq_len: number;
  batch_size: number;
  max_steps: number | null;
  system_prompt: string | null;
};

export const LORA_DEFAULTS: LoraOptions = { epochs: 1, rank: 8, lr: 2e-4, seq_len: 256, batch_size: 4, max_steps: null, system_prompt: null };

const LORA_KEYS = new Set(["epochs", "rank", "lr", "learning_rate", "seq_len", "batch_size", "max_steps", "system_prompt"]);

const intIn = (v: unknown, name: string, lo: number, hi: number): number => {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isInteger(n) || n < lo || n > hi) throw bad(`lora.${name} must be a whole number from ${lo} to ${hi}`);
  return n;
};

/** The LoRA options (same bounds as `c0mpute train lora`). */
export function parseLora(raw: unknown): LoraOptions {
  if (raw === undefined || raw === null) return { ...LORA_DEFAULTS };
  if (typeof raw !== "object" || Array.isArray(raw)) throw bad("lora must be an object: {rank, epochs, lr, seq_len, batch_size, max_steps, system_prompt}");
  const o = raw as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!LORA_KEYS.has(k)) throw bad(`lora.${k} is not an option (use rank, epochs, lr, seq_len, batch_size, max_steps, system_prompt)`);
  const out = { ...LORA_DEFAULTS };
  if (o.epochs !== undefined) out.epochs = intIn(o.epochs, "epochs", 1, 20);
  if (o.rank !== undefined) out.rank = intIn(o.rank, "rank", 1, 128);
  const lrRaw = o.lr ?? o.learning_rate;
  if (lrRaw !== undefined) {
    const lr = typeof lrRaw === "string" ? Number(lrRaw) : lrRaw;
    if (typeof lr !== "number" || !Number.isFinite(lr) || lr <= 0 || lr > 1e-2) throw bad("lora.lr must be a number in (0, 0.01]");
    out.lr = lr;
  }
  if (o.seq_len !== undefined) out.seq_len = intIn(o.seq_len, "seq_len", 32, 4096);
  if (o.batch_size !== undefined) out.batch_size = intIn(o.batch_size, "batch_size", 1, 64);
  if (o.max_steps !== undefined && o.max_steps !== null) out.max_steps = intIn(o.max_steps, "max_steps", 1, 1_000_000);
  if (o.system_prompt !== undefined && o.system_prompt !== null) {
    if (typeof o.system_prompt !== "string") throw bad("lora.system_prompt must be a string");
    if (Buffer.byteLength(o.system_prompt) > 8 * 1024) throw bad("lora.system_prompt is over 8 KiB");
    out.system_prompt = o.system_prompt;
  }
  return out;
}

export type DatasetSource = { kind: "jsonl"; jsonl: string | Uint8Array } | { kind: "url"; url: string } | { kind: "storage"; ref: string };

export type GpuPrefs = { name: string | null; min_gpu_ram_gb: number; max_usd_per_hour: number | null };

export type TrainSpec = {
  base_model: string;
  name: string;
  dataset: DatasetSource;
  lora: LoraOptions;
  max_cost_usd: number;
  gpu: GpuPrefs;
  dry_run: boolean;
};

export type Limits = { maxCostUsd: number; maxDatasetBytes: number; baseModels: string[] };

const TOP_KEYS = new Set(["base_model", "base", "model", "name", "dataset", "lora", "max_cost_usd", "gpu", "dry_run", "confirm_charge"]);

/** Parse a create body (JSON, or the fields of a multipart form already merged into an object). */
export function parseTrainBody(raw: unknown, limits: Limits): TrainSpec {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw bad("send a JSON object: {base_model, dataset: {jsonl} | {url} | {storage_ref}, max_cost_usd, lora?, gpu?, dry_run?}");
  }
  const b = raw as Record<string, unknown>;
  for (const k of Object.keys(b)) if (!TOP_KEYS.has(k)) throw bad(`${k} is not a field (use base_model, dataset, lora, max_cost_usd, gpu, name, dry_run)`);

  const base = b.base_model ?? b.base ?? b.model;
  if (base === undefined || base === null || base === "") throw bad("base_model is required: a Hugging Face model id like Qwen/Qwen2.5-0.5B-Instruct");
  if (!validBaseModel(base)) throw bad("base_model must be a Hugging Face model id like Qwen/Qwen2.5-0.5B-Instruct (org/name; no paths or URLs)");
  if (limits.baseModels.length && !limits.baseModels.includes(base)) throw bad(`base_model ${base} is not offered; one of: ${limits.baseModels.join(", ")}`, { base_models: limits.baseModels });

  let name = base.split("/")[1]!.slice(0, 48) + "-lora";
  if (b.name !== undefined && b.name !== null && b.name !== "") {
    if (typeof b.name !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(b.name)) throw bad("name must be 1-64 characters of letters, digits, '-', '_' or '.'");
    name = b.name;
  }

  const dataset = parseDatasetSource(b.dataset, limits.maxDatasetBytes);
  const lora = parseLora(b.lora);

  if (b.max_cost_usd === undefined || b.max_cost_usd === null || b.max_cost_usd === "") throw bad(`max_cost_usd is required: the most this job may charge your balance (up to $${limits.maxCostUsd})`);
  const cap = typeof b.max_cost_usd === "string" ? Number(b.max_cost_usd) : b.max_cost_usd;
  if (typeof cap !== "number" || !Number.isFinite(cap) || cap <= 0) throw bad("max_cost_usd must be a positive number of US dollars");
  if (cap > limits.maxCostUsd) throw bad(`max_cost_usd may be at most $${limits.maxCostUsd} per job`);

  const gpu = parseGpu(b.gpu);
  const dry = b.dry_run;
  if (dry !== undefined && dry !== null && typeof dry !== "boolean" && dry !== "true" && dry !== "false" && dry !== "1" && dry !== "0") throw bad("dry_run must be true or false");
  return { base_model: base, name, dataset, lora, max_cost_usd: Math.round(cap * 100) / 100, gpu, dry_run: dry === true || dry === "true" || dry === "1" };
}

const STORAGE_REF = /^c0p1:[0-9a-f]{20}$/;

function parseDatasetSource(raw: unknown, maxBytes: number): DatasetSource {
  const hint = 'dataset is required: {"jsonl": "<JSONL text>"}, {"url": "https://..."}, {"storage_ref": "c0p1:..."}, or a multipart upload (field "dataset")';
  if (raw === undefined || raw === null || raw === "") throw bad(hint);
  if (typeof raw === "string") return jsonlSource(raw, maxBytes);
  if (raw instanceof Uint8Array) return jsonlSource(raw, maxBytes);
  if (typeof raw !== "object" || Array.isArray(raw)) throw bad(hint);
  const d = raw as Record<string, unknown>;
  const keys = Object.keys(d).filter((k) => d[k] !== undefined && d[k] !== null && d[k] !== "");
  const given = keys.filter((k) => k === "jsonl" || k === "url" || k === "storage_ref");
  if (given.length === 0) throw bad(hint);
  if (given.length > 1) throw bad(`dataset takes one of jsonl, url or storage_ref (got ${given.join(" and ")})`);
  for (const k of keys) if (k !== "jsonl" && k !== "url" && k !== "storage_ref") throw bad(`dataset.${k} is not a field (use jsonl, url or storage_ref)`);
  if (d.jsonl !== undefined && d.jsonl !== null && d.jsonl !== "") {
    if (typeof d.jsonl !== "string") throw bad("dataset.jsonl must be a string of JSON lines");
    return jsonlSource(d.jsonl, maxBytes);
  }
  if (d.url !== undefined && d.url !== null && d.url !== "") {
    if (typeof d.url !== "string" || d.url.length > 2048) throw bad("dataset.url must be an https URL");
    let u: URL;
    try {
      u = new URL(d.url);
    } catch {
      throw bad("dataset.url must be an https URL");
    }
    if (u.protocol !== "https:") throw bad("dataset.url must be an https URL");
    if (u.username || u.password) throw bad("dataset.url must not carry credentials");
    return { kind: "url", url: u.href };
  }
  if (typeof d.storage_ref !== "string" || !STORAGE_REF.test(d.storage_ref.trim())) throw bad("dataset.storage_ref must be a c0mpute storage ref like c0p1:<20 hex>");
  return { kind: "storage", ref: d.storage_ref.trim() };
}

function jsonlSource(v: string | Uint8Array, maxBytes: number): DatasetSource {
  const size = typeof v === "string" ? Buffer.byteLength(v) : v.length;
  if (size === 0 || (typeof v === "string" && v.trim() === "")) throw bad("dataset is empty");
  if (size > maxBytes) throw new TrainError(413, "dataset_too_large", `dataset is ${(size / 1048576).toFixed(1)} MiB; the limit is ${(maxBytes / 1048576).toFixed(0)} MiB`);
  return { kind: "jsonl", jsonl: v };
}

function parseGpu(raw: unknown): GpuPrefs {
  const out: GpuPrefs = { name: null, min_gpu_ram_gb: 24, max_usd_per_hour: null };
  if (raw === undefined || raw === null) return out;
  if (typeof raw === "string") {
    if (!raw.trim() || raw.length > 40) throw bad("gpu must be a GPU name like \"RTX 4090\" or {name, min_gpu_ram_gb, max_usd_per_hour}");
    return { ...out, name: raw.trim() };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) throw bad("gpu must be {name?, min_gpu_ram_gb?, max_usd_per_hour?}");
  const g = raw as Record<string, unknown>;
  for (const k of Object.keys(g)) if (!["name", "min_gpu_ram_gb", "max_usd_per_hour"].includes(k)) throw bad(`gpu.${k} is not a field (use name, min_gpu_ram_gb, max_usd_per_hour)`);
  if (g.name !== undefined && g.name !== null) {
    if (typeof g.name !== "string" || !g.name.trim() || g.name.length > 40) throw bad("gpu.name must be a GPU name like \"RTX 4090\"");
    out.name = g.name.trim();
  }
  if (g.min_gpu_ram_gb !== undefined && g.min_gpu_ram_gb !== null) {
    const n = Number(g.min_gpu_ram_gb);
    if (!Number.isFinite(n) || n < 8 || n > 192) throw bad("gpu.min_gpu_ram_gb must be from 8 to 192");
    out.min_gpu_ram_gb = n;
  }
  if (g.max_usd_per_hour !== undefined && g.max_usd_per_hour !== null) {
    const n = Number(g.max_usd_per_hour);
    if (!Number.isFinite(n) || n <= 0) throw bad("gpu.max_usd_per_hour must be a positive number");
    out.max_usd_per_hour = n;
  }
  return out;
}
