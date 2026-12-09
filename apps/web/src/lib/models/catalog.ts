// The public model catalog (c0mpute.com/models and /models.json): every model
// c0mpute sells, grouped by task.
//
//   chat      what GET /v1/models returns: the router (auto, auto:*), the
//             Experts (expert:*) and the models Infernet nodes serve now,
//             with their per-1M-token prices from Infernet's /api/v1/pricing.
//   SIE       the open models c0mpute nodes serve through SIE (Superlinked
//             Inference Engine): the allowlist the Rust node compiles in
//             (node/crates/c0mpute-core/src/sie_models.json). Commercial
//             licenses only; non-commercial and gated models are left out.
//
// Pure: the page and the JSON route pass in the live ids and prices.

import allowlist from "../../../../../node/crates/c0mpute-core/src/sie_models.json";
import { parseModel, type PriceTable } from "@/lib/router/registry";
import { DEFAULT_RATES, type Rates } from "@/lib/sie/api";

export type SieTask = "encode" | "score" | "extract";
export type SieModel = { id: string; hf: string; license: string; tasks: SieTask[] };
export type SieAllowlist = { sie_version: string; bundle: string; models: SieModel[]; excluded: { hf: string; license: string | null; reason: string | null }[] };

export const SIE: SieAllowlist = allowlist as SieAllowlist;

/** Whether the SIE API endpoints are live (POST /v1/embeddings, /v1/rerank, /v1/sie/*). */
export const SIE_LIVE = true;

export type SectionId =
  | "chat"
  | "router"
  | "experts"
  | "text-embeddings"
  | "rerankers"
  | "sparse"
  | "multi-vector"
  | "visual-documents"
  | "image-embeddings"
  | "zero-shot"
  | "entities"
  | "ocr"
  | "speech"
  | "detection";

export const SECTIONS: { id: SectionId; title: string; blurb: string; docs: string }[] = [
  { id: "chat", title: "Chat / LLM", blurb: "Open LLMs served by Infernet providers on the network, OpenAI-compatible.", docs: "/docs#api" },
  { id: "router", title: "Model router", blurb: "Let c0mpute pick the model per request by effort, cost and latency.", docs: "/docs#api" },
  { id: "experts", title: "Experts", blurb: "Signed, task-tuned assistants on top of the network's models.", docs: "/experts" },
  { id: "text-embeddings", title: "Text embeddings", blurb: "Dense vectors for search, RAG and clustering.", docs: "/docs#embeddings" },
  { id: "rerankers", title: "Rerankers", blurb: "Cross-encoders that score documents against a query.", docs: "/docs#embeddings" },
  { id: "sparse", title: "Sparse embeddings", blurb: "SPLADE-style learned sparse vectors for hybrid search.", docs: "/docs#embeddings" },
  { id: "multi-vector", title: "Multi-vector (ColBERT)", blurb: "Late-interaction token vectors; encode and score.", docs: "/docs#embeddings" },
  { id: "visual-documents", title: "Visual document retrieval", blurb: "Embed page images directly (ColQwen, ColPali-style).", docs: "/docs#embeddings" },
  { id: "image-embeddings", title: "Image embeddings", blurb: "CLIP / SigLIP and multimodal encoders: text and images in one space.", docs: "/docs#embeddings" },
  { id: "zero-shot", title: "Zero-shot classification", blurb: "Label text with any classes you name, no training.", docs: "/docs#embeddings" },
  { id: "entities", title: "Named entities, PII and relations", blurb: "GLiNER-family extraction of any entity type, PII and relations.", docs: "/docs#embeddings" },
  { id: "ocr", title: "OCR and doc-to-markdown", blurb: "Read scans, receipts and documents; captions and VQA.", docs: "/docs#embeddings" },
  { id: "speech", title: "Speech to text", blurb: "Transcribe audio.", docs: "/docs#embeddings" },
  { id: "detection", title: "Object detection", blurb: "Open-vocabulary boxes for any object you name.", docs: "/docs#embeddings" },
];

export type Row = {
  id: string;
  section: SectionId;
  /** What it does, in a word or two. */
  task: string;
  vendor: string;
  license: string | null;
  size: string | null;
  /** Hugging Face page, when the model is on the Hub. */
  hf: string | null;
  price: string;
  live: boolean;
  runsOn: string;
  /** The endpoint it is called through. */
  endpoint: string;
  /** SIE models: where it stands on the network right now (null: unknown). */
  status?: "cold" | "cached" | "loading" | "warm" | null;
  warm_nodes?: number | null;
};

/** Live SIE status per model id (the bridge board), when known. */
export type SieStatusMap = Record<string, { status: "cold" | "cached" | "loading" | "warm"; warm_nodes?: number }>;

export type Catalog = { generated_at: string; count: number; sections: { id: SectionId; title: string; blurb: string; docs: string; rows: Row[] }[]; excluded_note: string; excluded: SieAllowlist["excluded"]; sie_version: string };

const has = (re: RegExp, s: string) => re.test(s);

/** Which section an SIE model belongs to (one each; the first match wins). */
export function sieSection(m: SieModel): SectionId {
  const s = `${m.id} ${m.hf}`.toLowerCase();
  if (m.tasks.includes("encode")) {
    if (has(/splade|sparse/, s)) return "sparse";
    if (has(/colqwen|vidore|tomoro/, s)) return "visual-documents";
    if (has(/colbert|lateon/, s)) return "multi-vector";
    if (has(/clip|siglip|marqo|vl-embedding/, s)) return "image-embeddings";
    return "text-embeddings";
  }
  if (m.tasks.includes("score")) return "rerankers";
  if (has(/whisper/, s)) return "speech";
  if (has(/grounding-dino|owlv2/, s)) return "detection";
  if (has(/florence|donut|mineru|paddleocr|docvqa/, s)) return "ocr";
  if (has(/gliclass|zeroshot|nli|mnli/, s)) return "zero-shot";
  return "entities";
}

const SIE_TASK_LABEL: Record<SectionId, string> = {
  chat: "chat",
  router: "routing",
  experts: "expert",
  "text-embeddings": "embeddings",
  rerankers: "rerank",
  sparse: "sparse embeddings",
  "multi-vector": "multi-vector",
  "visual-documents": "page-image embeddings",
  "image-embeddings": "image + text embeddings",
  "zero-shot": "classification",
  entities: "extraction",
  ocr: "OCR / documents",
  speech: "transcription",
  detection: "detection",
};

/** Endpoint per SIE section (live once the API ships). */
function sieEndpoint(section: SectionId, m: SieModel): string {
  if (section === "text-embeddings") return "POST /v1/embeddings";
  if (section === "rerankers") return "POST /v1/rerank";
  if (m.tasks.includes("encode")) return "POST /v1/sie/encode";
  if (m.tasks.includes("score")) return "POST /v1/sie/score";
  return "POST /v1/sie/extract";
}

/** "0.6B", "30M", ... from a model id, when it says. */
export function sizeOf(id: string): string | null {
  const m = id.match(/(?:^|[-_/:.])(\d+(?:\.\d+)?)([bm])(?![a-z0-9])/i);
  return m ? `${m[1]}${m[2].toUpperCase()}` : null;
}

const usd = (n: number) => `$${n.toFixed(n < 0.1 ? 3 : 2)}`;

/** The price line for an SIE model, from the task it is called for. */
export function siePrice(m: SieModel, r: Rates = DEFAULT_RATES): string {
  const f = (n: number) => `$${n.toFixed(2)}`;
  if (m.tasks.includes("encode")) return `${f(r.encodePerM)} / 1M tokens`;
  if (m.tasks.includes("score")) return `${f(r.scorePerM)} / 1M tokens`;
  return `${f(r.extractPerM)} / 1M tokens + ${f(r.mediaPer1k)} / 1k images`;
}

export function sieRows(list: SieAllowlist = SIE, live = SIE_LIVE, rates: Rates = DEFAULT_RATES, status: SieStatusMap | null = null): Row[] {
  return list.models.map((m) => {
    const section = sieSection(m);
    const big = /(^|[^0-9.])(7|8|27|31)b\b|7b-|4b\b/i.test(m.id);
    return {
      id: m.id,
      section,
      task: SIE_TASK_LABEL[section] + (m.tasks.length > 1 ? ` (${m.tasks.join(", ")})` : ""),
      vendor: m.hf.split("/")[0],
      license: m.license,
      size: sizeOf(m.id) ?? sizeOf(m.hf),
      hf: `https://huggingface.co/${m.hf}`,
      price: live ? siePrice(m, rates) : "coming soon",
      live,
      runsOn: big ? "CPU nodes (GPU faster)" : "CPU nodes",
      endpoint: sieEndpoint(section, m),
      status: status ? (status[m.id]?.status ?? "cold") : null,
      warm_nodes: status ? (status[m.id]?.warm_nodes ?? 0) : null,
    };
  });
}

export type ChatInput = {
  /** GET /v1/models ids in the order it returns them. */
  ids: string[];
  prices?: PriceTable;
  /** expert slug -> display name. */
  experts?: Record<string, string>;
};

export function chatRows(input: ChatInput): Row[] {
  const def = input.prices?.default_model_price ?? { input_per_m_usd: 0.03, output_per_m_usd: 0.12 };
  const byId = new Map((input.prices?.models ?? []).map((r) => [r.model, r]));
  return input.ids.map((id): Row => {
    if (id === "auto" || id.startsWith("auto:")) {
      return { id, section: "router", task: id === "auto" ? "routing" : `routing, ${id.slice(5)} effort`, vendor: "c0mpute", license: null, size: null, hf: null, price: "the price of the model it picks", live: true, runsOn: "CPU + GPU nodes", endpoint: "POST /v1/chat/completions" };
    }
    if (id.startsWith("expert:")) {
      const slug = id.slice(7);
      return { id, section: "experts", task: input.experts?.[slug] ?? slug, vendor: "c0mpute", license: null, size: null, hf: null, price: "free asks daily, then ask packs", live: true, runsOn: "CPU + GPU nodes", endpoint: "POST /v1/chat/completions" };
    }
    const p = parseModel(id);
    const row = byId.get(id);
    const pin = row?.input_per_m_usd ?? def.input_per_m_usd;
    const pout = row?.output_per_m_usd ?? def.output_per_m_usd;
    const hfm = id.match(/^hf\.co\/([^/]+\/[^:]+)/);
    const task = p.tags.includes("embedding") ? "embeddings (via chat API)" : p.tags.includes("coder") ? "code" : /minicpm-v|-vl|vision/i.test(id) ? "chat + vision" : "chat";
    return {
      id,
      section: "chat",
      task,
      vendor: hfm ? hfm[1].split("/")[0] : id.includes("/") ? id.split("/")[0] : "ollama library",
      license: null,
      size: p.paramsB !== null ? `${p.paramsB}B` : null,
      hf: hfm ? `https://huggingface.co/${hfm[1]}` : null,
      price: `${usd(pin)} in / ${usd(pout)} out per 1M tokens`,
      live: row?.live ?? true,
      runsOn: "CPU + GPU nodes",
      endpoint: "POST /v1/chat/completions",
    };
  });
}

export const EXCLUDED_NOTE =
  "Models under non-commercial licenses (CC-BY-NC, NSCL and similar), gated weights and models that need CUDA-only serving bundles are not offered: c0mpute sells inference, so only commercially licensed models are on this list.";

export function buildCatalog(chat: ChatInput, now = new Date(), sie: SieAllowlist = SIE, live = SIE_LIVE, rates: Rates = DEFAULT_RATES, status: SieStatusMap | null = null): Catalog {
  const rows = [...chatRows(chat), ...sieRows(sie, live, rates, status)];
  const sections = SECTIONS.map((s) => ({ ...s, rows: rows.filter((r) => r.section === s.id) })).filter((s) => s.rows.length > 0);
  return { generated_at: now.toISOString(), count: rows.length, sections, excluded_note: EXCLUDED_NOTE, excluded: sie.excluded, sie_version: sie.sie_version };
}

/** The badge an SIE row shows. */
export function badgeOf(status: Row["status"]): { label: string; tone: "warm" | "cached" | "loading" | "cold" } | null {
  if (status === undefined || status === null) return null;
  if (status === "warm") return { label: "Warm", tone: "warm" };
  if (status === "loading") return { label: "Loading", tone: "loading" };
  if (status === "cached") return { label: "Cached", tone: "cached" };
  return { label: "Load on demand", tone: "cold" };
}

/** The search text for a row (the client-side filter matches against it). */
export function searchText(r: Row): string {
  return [r.id, r.task, r.vendor, r.license ?? "", r.section, r.endpoint].join(" ").toLowerCase();
}
