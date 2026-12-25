// The public model catalog (c0mpute.com/models and /models.json): every model
// c0mpute sells, grouped by task.
//
//   chat      what GET /v1/models returns: the router (auto, auto:*), the
//             Experts (expert:*) and the models Infernet nodes serve now,
//             with their per-1M-token prices from Infernet's /api/v1/pricing.
//   hosted    the open models c0mpute nodes host themselves (DIP 0058): the
//             catalog the Rust node compiles in
//             (node/crates/c0mpute-core/src/models_catalog.json). Phase 1
//             hosts dense embeddings, rerankers and sparse encoders; later
//             families say "coming soon". Commercial licenses only.
//
// Pure: the page and the JSON route pass in the live ids, prices and status.

import { parseModel, type PriceTable } from "@/lib/router/registry";
import { BUILT, CATALOG, DEFAULT_RATES, isHosted, PHASE, type CatalogModel, type Family, type ModelCatalog, type Rates } from "./api";
import { taskOfFamily } from "./tasks";

/** Whether the hosted-model endpoints are live (POST /v1/embeddings, /v1/rerank, /v1/models/{id}/load). */
export const HOSTING_LIVE = true;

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
  | "detection"
  | "tasks";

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
  { id: "tasks", title: "Images, 3D, sound and forecasts", blurb: "Remove a background, upscale, find objects, turn a photo into a 3D model, tell speakers apart, forecast a series. Try them at /tasks.", docs: "/tasks" },
];

export type ModelStatusName = "cold" | "cached" | "loading" | "warm" | "error";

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
  /** Hosted models: one click installs it on a node (the Install button). */
  installable?: boolean;
  /** Why a catalog model is not offered yet. */
  note?: string | null;
  /** Hosted models: where it stands on the network right now (null: unknown). */
  status?: ModelStatusName | null;
  warm_nodes?: number | null;
};

/** Live status per model id (the bridge's model board), when known. */
export type StatusMap = Record<string, { status: ModelStatusName; warm_nodes?: number }>;

export type Catalog = { generated_at: string; count: number; sections: { id: SectionId; title: string; blurb: string; docs: string; rows: Row[] }[]; excluded_note: string; excluded: ModelCatalog["excluded"]; hosted: number };

const SECTION_OF: Record<Family, SectionId> = {
  dense: "text-embeddings",
  rerank: "rerankers",
  sparse: "sparse",
  colbert: "multi-vector",
  "visual-document": "visual-documents",
  image: "image-embeddings",
  "zero-shot": "zero-shot",
  gliner: "entities",
  ocr: "ocr",
  speech: "speech",
  detection: "detection",
  cutout: "tasks",
  upscale: "tasks",
  detect: "tasks",
  mesh: "tasks",
  diarize: "tasks",
  forecast: "tasks",
};

/** Which section a catalog model belongs to. */
export const sectionOf = (m: CatalogModel): SectionId => SECTION_OF[m.family];

const TASK_LABEL: Record<SectionId, string> = {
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
  tasks: "task",
};

/** The endpoint a hosted model is called through. */
function endpointOf(m: CatalogModel): string {
  const t = taskOfFamily(m.family);
  if (t) return `POST /v1/tasks/${t.slug}`;
  if (m.family === "rerank" || m.family === "colbert") return "POST /v1/rerank";
  if (m.tasks.includes("extract")) return "POST /v1/extract";
  if (m.family === "dense" || m.family === "sparse") return m.tasks.includes("score") && m.family === "dense" ? "POST /v1/embeddings, /v1/rerank" : "POST /v1/embeddings";
  return "coming soon";
}

/** "0.6B", "30M", ... from a model id, when it says. */
export function sizeOf(id: string): string | null {
  const m = id.match(/(?:^|[-_/:.])(\d+(?:\.\d+)?)([bm])(?![a-z0-9])/i);
  return m ? `${m[1]}${m[2].toUpperCase()}` : null;
}

/** Download size of a hosted model, "86 MB" / "2.1 GB". */
export function bytesLabel(b: number | undefined): string | null {
  if (!b) return null;
  return b >= 1024 ** 3 ? `${(b / 1024 ** 3).toFixed(1)} GB` : `${Math.max(1, Math.round(b / 1024 ** 2))} MB`;
}

const usd = (n: number) => `$${n.toFixed(n < 0.1 ? 3 : 2)}`;

/** The price line for a hosted model. */
export function hostedPrice(m: CatalogModel, r: Rates = DEFAULT_RATES): string {
  const t = taskOfFamily(m.family);
  if (t) return `$${t.priceUsd} / ${t.unit}`;
  const f = (n: number) => `$${n.toFixed(2)}`;
  const rate = m.family === "rerank" || m.family === "colbert" ? r.scorePerM : m.tasks.includes("extract") ? r.extractPerM : r.encodePerM;
  return `${f(rate)} / 1M tokens`;
}

export function hostedRows(list: ModelCatalog = CATALOG, live = HOSTING_LIVE, rates: Rates = DEFAULT_RATES, status: StatusMap | null = null): Row[] {
  return list.models.map((m) => {
    const section = sectionOf(m);
    const hosted = isHosted(m) && live;
    const built = BUILT.includes(m.family);
    const note = m.refused ? `not hosted: ${m.refused}` : built ? null : `coming in phase ${PHASE[m.family]}`;
    return {
      id: m.id,
      section,
      task: (taskOfFamily(m.family)?.label ?? TASK_LABEL[section]) + (m.tasks.length > 1 && built ? ` (${m.tasks.filter((t) => t !== "extract").join(", ")})` : ""),
      vendor: m.hf.split("/")[0],
      license: m.license,
      size: sizeOf(m.id) ?? sizeOf(m.hf) ?? bytesLabel(m.bytes),
      hf: `https://huggingface.co/${m.hf}`,
      price: hosted ? hostedPrice(m, rates) : m.refused ? "not offered" : "coming soon",
      live: hosted,
      runsOn: hosted ? `CPU nodes (${bytesLabel(m.bytes) ?? "?"} download)` : "CPU nodes",
      endpoint: hosted ? endpointOf(m) : "coming soon",
      installable: hosted,
      note,
      status: hosted && status ? (status[m.id]?.status ?? "cold") : null,
      warm_nodes: hosted && status ? (status[m.id]?.warm_nodes ?? 0) : null,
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
  "Models under non-commercial licenses (CC-BY-NC, NSCL and similar) and gated weights are not offered: c0mpute sells inference, so only commercially licensed models are on this list. c0mpute hosts every model itself, with weights on c0mpute storage; models whose repositories need custom code are not run.";

export function buildCatalog(chat: ChatInput, now = new Date(), list: ModelCatalog = CATALOG, live = HOSTING_LIVE, rates: Rates = DEFAULT_RATES, status: StatusMap | null = null): Catalog {
  const rows = [...chatRows(chat), ...hostedRows(list, live, rates, status)];
  const sections = SECTIONS.map((s) => ({ ...s, rows: rows.filter((r) => r.section === s.id) })).filter((s) => s.rows.length > 0);
  return { generated_at: now.toISOString(), count: rows.length, sections, excluded_note: EXCLUDED_NOTE, excluded: list.excluded, hosted: rows.filter((r) => r.installable).length };
}

/** The badge a hosted row shows. */
export function badgeOf(status: Row["status"]): { label: string; tone: "warm" | "cached" | "loading" | "cold" | "error" } | null {
  if (status === undefined || status === null) return null;
  if (status === "warm") return { label: "Warm", tone: "warm" };
  if (status === "loading") return { label: "Installing", tone: "loading" };
  if (status === "cached") return { label: "Cached", tone: "cached" };
  if (status === "error") return { label: "Install failed", tone: "error" };
  return { label: "Install on demand", tone: "cold" };
}

/** The search text for a row (the client-side filter matches against it). */
export function searchText(r: Row): string {
  return [r.id, r.task, r.vendor, r.license ?? "", r.section, r.endpoint].join(" ").toLowerCase();
}
