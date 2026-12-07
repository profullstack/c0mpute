// Managed fine-tuning (DIP 0056): the dataset check, a port of
// node/crates/c0mpute-core/src/train.rs normalize_dataset (the same shapes,
// limits and messages as `c0mpute train lora`), so a bad dataset is refused
// with a 400 before anything is rented.
//
// Accepted lines (one JSON object per line, mixing allowed):
//   {"text": "...", "title"?: "..."}            kept as {title, text}
//   {"prompt": "...", "completion": "..."}      one user/assistant exchange
//   {"messages": [{"role", "content"}, ...]}    kept whole (loss on assistant turns)

/** The worker's own ceiling (train.rs MAX_DATASET_BYTES). The web cap (C0MPUTE_TRAIN_MAX_DATASET_BYTES) is lower. */
export const WORKER_MAX_DATASET_BYTES = 512 << 20;
export const MAX_RECORDS = 1_000_000;
export const MAX_RECORD_BYTES = 1 << 20;
export const MIN_RECORDS = 2;

export type DatasetReport = {
  records: number;
  text: number;
  prompt_completion: number;
  messages: number;
  blank: number;
  bytes_in: number;
  bytes_out: number;
  /** The one system prompt every `messages` record shares, if any. */
  system_prompt: string | null;
};

export class DatasetError extends Error {}

const bytes = (s: string) => Buffer.byteLength(s, "utf8");
const strField = (v: Record<string, unknown>, k: string): string | null => {
  const x = v[k];
  return typeof x === "string" && x.trim() !== "" ? x : null;
};

/** Check a JSONL dataset and convert it to the worker's corpus; throws DatasetError with the line number. */
export function normalizeDataset(input: string | Uint8Array, maxBytes = WORKER_MAX_DATASET_BYTES): { corpus: string; report: DatasetReport } {
  const size = typeof input === "string" ? bytes(input) : input.length;
  if (size === 0) throw new DatasetError("dataset is empty");
  if (size > maxBytes) throw new DatasetError(`dataset is ${(size / 1048576).toFixed(1)} MiB; the limit is ${(maxBytes / 1048576).toFixed(0)} MiB`);
  let text: string;
  if (typeof input === "string") text = input;
  else {
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(input);
    } catch {
      throw new DatasetError("dataset is not UTF-8");
    }
  }
  const report: DatasetReport = { records: 0, text: 0, prompt_completion: 0, messages: 0, blank: 0, bytes_in: size, bytes_out: 0, system_prompt: null };
  const out: string[] = [];
  let system: string | null = null;
  let conflict = false;
  const lines = text.split("\n");
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  for (let i = 0; i < lines.length; i++) {
    const n = i + 1;
    const line = lines[i]!.replace(/\r$/, "");
    if (line.trim() === "") {
      report.blank++;
      continue;
    }
    let v: unknown;
    try {
      v = JSON.parse(line);
    } catch (e) {
      throw new DatasetError(`line ${n}: not JSON: ${e instanceof Error ? e.message.slice(0, 120) : "parse error"}`);
    }
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new DatasetError(`line ${n}: each line must be a JSON object`);
    const o = v as Record<string, unknown>;
    let record: unknown;
    let size = 0;
    const t = strField(o, "text");
    const p = strField(o, "prompt");
    const c = strField(o, "completion");
    if (t !== null) {
      report.text++;
      const title = strField(o, "title") ?? "";
      record = { title, text: t };
      size = bytes(title) + bytes(t);
    } else if (p !== null && c !== null) {
      report.prompt_completion++;
      record = { messages: [{ role: "user", content: p }, { role: "assistant", content: c }] };
      size = bytes(p) + bytes(c);
    } else if (Array.isArray(o.messages)) {
      const turns: { role: string; content: string }[] = [];
      let learns = false;
      for (const m of o.messages as unknown[]) {
        const mm = (m && typeof m === "object" ? m : {}) as Record<string, unknown>;
        const role = typeof mm.role === "string" ? mm.role : "";
        if (typeof mm.content !== "string") throw new DatasetError(`line ${n}: every message needs a string content`);
        const content = mm.content;
        if (role === "system") {
          if (system === null && !conflict) system = content;
          else if (system !== null && system !== content) conflict = true;
        } else if (role === "assistant") learns ||= content.trim() !== "";
        else if (role !== "user") throw new DatasetError(`line ${n}: message role must be system, user or assistant, got ${JSON.stringify(role)}`);
        size += bytes(content);
        turns.push({ role, content });
      }
      if (!learns) throw new DatasetError(`line ${n}: messages need an assistant turn to learn from`);
      report.messages++;
      record = { messages: turns };
    } else {
      throw new DatasetError(`line ${n}: expected {"text"}, {"prompt","completion"} or {"messages"}`);
    }
    if (size > MAX_RECORD_BYTES) throw new DatasetError(`line ${n}: record is over ${MAX_RECORD_BYTES >> 10} KiB`);
    report.records++;
    if (report.records > MAX_RECORDS) throw new DatasetError(`dataset has more than ${MAX_RECORDS} records`);
    out.push(JSON.stringify(record));
  }
  if (report.records < MIN_RECORDS) throw new DatasetError(`dataset needs at least ${MIN_RECORDS} records with text (found ${report.records})`);
  const corpus = out.join("\n") + "\n";
  report.bytes_out = bytes(corpus);
  if (report.bytes_out > maxBytes) throw new DatasetError(`normalized dataset is over ${(maxBytes / 1048576).toFixed(0)} MiB`);
  report.system_prompt = conflict ? null : system;
  return { corpus, report };
}
