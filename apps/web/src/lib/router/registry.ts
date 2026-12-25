// Model profiles: what each live model is, what it costs, and how good it is
// likely to be at each kind of task before the router has any data on it.
//
// The network only tells us model ids and prices, so the profile is parsed
// from the id (family, size, coder/specialist/uncensored) and the priors
// come from size and family. Learned scores (stats.ts) take over as real
// outcomes arrive.

import type { Category, ModelProfile, ModelTag } from "./types";

export type PriceRow = {
  model: string;
  input_per_m_usd: number;
  output_per_m_usd: number;
  live?: boolean;
  market?: { providers?: number; busy?: number };
};

export type PriceTable = { default_model_price?: { input_per_m_usd: number; output_per_m_usd: number }; models?: PriceRow[] };

/**
 * The network's default chat model: every 8 GiB CPU node's house runtime
 * serves it (thinking off), so the router leads with it and chats spread over
 * the network instead of all landing on the one GPU that ran the 9B. As a
 * house model it is not a "reasoning" model and not gated behind adult mode.
 */
export const HOUSE_DEFAULT_MODEL = "huihui_ai/qwen3.5-abliterated:4b";

/** The bigger house model GPU nodes serve: ungated like the default, no lead bonus. */
export const HOUSE_GPU_MODEL = "eriktonon/qwen3.8-uncensored:9b";

/** No longer a house model: never the router's first choice. */
const RETIRED_DEFAULTS = new Set(["qwen2.5:7b"]);

/** House fine-tunes and the one category each is for. */
const SPECIALISTS: [RegExp, Category][] = [
  [/not-a-lawyer|lawyer|legal/i, "legal"],
  [/tax-guy|tax/i, "tax"],
  [/saas-business|business-strategist|strategist/i, "business"],
];

const CONTEXT: [RegExp, number][] = [
  [/deepseek-coder-v2/i, 128_000],
  [/qwen4/i, 1_048_576],
  [/qwen3/i, 32_768],
  [/qwen2\.5/i, 32_768],
  [/llama3\.[1-3]/i, 128_000],
  [/gemma3/i, 128_000],
  [/nemotron/i, 128_000],
  [/mistral-5-/i, 1_048_576],
  [/muse-glimmer-1\.5/i, 1_048_576],
  [/muse-glimmer/i, 131_072],
  [/hy-mt3/i, 8_192],
  [/mistral|mixtral/i, 32_768],
];

/** Billions of parameters for ids that do not say (the default tag of a one-size model). */
const UNSIZED_PARAMS_B: [RegExp, number][] = [
  [/^devstral(:latest)?$/, 24],
  [/^codestral(:latest)?$/, 22],
  [/^mistral-small(:latest)?$/, 24],
  [/^mistral-5-nano(:latest)?$/, 95],
  [/^mistral-5-flash(:latest)?$/, 422],
  [/^qwq(:latest)?$/, 32],
];

export function parseModel(id: string): Omit<ModelProfile, "priceIn" | "priceOut" | "live"> {
  const lower = id.toLowerCase();
  const name = lower.replace(/^hf\.co\/[^/]+\//, "").replace(/^[^/]+\//, "");
  const size = name.match(/[:\-_](\d+(?:\.\d+)?)b\b/) ?? name.match(/(\d+(?:\.\d+)?)b\b/);
  // A tag with no size in it (":latest") read as a 7B: "auto" took devstral,
  // a 24B, for a fast general model (2026-12-20).
  const hinted = UNSIZED_PARAMS_B.find(([re]) => re.test(name))?.[1];
  const paramsB = size ? Number(size[1]) : (hinted ?? null);
  const family = name.split(/[:]/)[0].replace(/-?\d+(\.\d+)?b$/, "");
  const tags: ModelTag[] = [];
  let specialty: Category | undefined;
  if (/coder|code/.test(name)) tags.push("coder");
  const house = id === HOUSE_DEFAULT_MODEL || id === HOUSE_GPU_MODEL;
  if (id === HOUSE_DEFAULT_MODEL) tags.push("house");
  if (!house && /abliterated|uncensored|nsfw/.test(lower)) tags.push("uncensored");
  if (!house && /qwen[34]|deepseek-r1|reasoning|thinking|qwq/.test(name)) tags.push("reasoning");
  if (paramsB !== null && paramsB < 1.6) tags.push("tiny");
  // Embedding models are advertised beside chat models but cannot chat:
  // "auto" picked embeddinggemma-2:270m for "hello" and hung (2026-11-30).
  if (/embed|\bbge-|\be5-|minilm|rerank/.test(name)) tags.push("embedding");
  // Only translates; asked by name (/tasks/translate), never picked by "auto".
  if (/hy-mt\d/.test(name)) tags.push("translator");
  if (/^hf\.co\/profullstack\//.test(lower) || /-agent\b/.test(name)) {
    for (const [re, cat] of SPECIALISTS) {
      if (re.test(name)) {
        specialty = cat;
        tags.push("specialist");
        break;
      }
    }
  }
  const context = CONTEXT.find(([re]) => re.test(name))?.[1] ?? 8_192;
  return { id, family, paramsB, context, tags, specialty };
}

/** GPU nodes holding the house GPU model before it leads general work. */
export const WARM_LANE_GPU_NODES = 2;

export function buildProfiles(liveIds: string[], prices?: PriceTable, served?: { gpu: Record<string, number>; any: Record<string, number> } | null): ModelProfile[] {
  const def = prices?.default_model_price ?? { input_per_m_usd: 0.03, output_per_m_usd: 0.12 };
  const byId = new Map((prices?.models ?? []).map((r) => [r.model, r]));
  return liveIds.map((id) => {
    const row = byId.get(id);
    return {
      ...parseModel(id),
      priceIn: row?.input_per_m_usd ?? def.input_per_m_usd,
      priceOut: row?.output_per_m_usd ?? def.output_per_m_usd,
      live: row?.live ?? true,
      providers: row?.market?.providers,
      busy: row?.market?.busy,
      ...(served && Object.keys(served.any).length ? { nodes: served.any[id] ?? 0, gpuNodes: served.gpu[id] ?? 0 } : {}),
    };
  });
}

const clamp = (x: number, lo = 0.02, hi = 0.97) => Math.max(lo, Math.min(hi, x));

/**
 * Prior probability (0..1) that this model gives an acceptable answer to an
 * average task of `category`. Size dominates (log scale: 0.5B ~0.25, 7B
 * ~0.55, 70B ~0.8), then family and specialization adjust it.
 */
export function prior(m: ModelProfile, category: Category): number {
  const b = m.paramsB ?? 7;
  const span = Math.log2(70 / 0.5);
  let q = 0.25 + 0.55 * Math.max(0, Math.min(1.15, Math.log2(Math.max(0.3, b) / 0.5) / span));
  if (/qwen3\.5/.test(m.family)) q += 0.07;
  else if (/qwen3/.test(m.family)) q += 0.05;
  if (/nemotron/.test(m.family)) q += 0.03;
  const coder = m.tags.includes("coder");
  if (coder) {
    if (category === "code") q += 0.12;
    else if (category === "math" || category === "extract") q += 0.03;
    else if (category === "chat" || category === "writing" || category === "translate") q -= 0.1;
    else q -= 0.12; // summarize, reasoning, legal, tax, business
  }
  if (/deepseek-coder-v2/.test(m.family) && category === "code") q += 0.05;
  if (m.tags.includes("reasoning") && (category === "math" || category === "reasoning")) q += 0.05;
  if (m.specialty) {
    // A fine-tune on a small base: strong in its lane, weak elsewhere.
    q = m.specialty === category ? q + 0.25 : q - 0.2;
  }
  if (m.tags.includes("uncensored")) q -= 0.03;
  // Lead with the house default on general work; specialists and coders keep
  // their lanes (their own bonuses are larger).
  if (m.tags.includes("house")) q += 0.1;
  // The house GPU model with two or more GPU nodes holding it is a lane kept
  // warm: 16 s a job against 54 s to 14 min on the models one shared node or
  // CPU nodes hold (2026-12-20). A 9B is also the better writer of the two.
  if (m.id === HOUSE_GPU_MODEL && (m.gpuNodes ?? 0) >= WARM_LANE_GPU_NODES) q += 0.1;
  if (RETIRED_DEFAULTS.has(m.id)) q -= 0.15;
  return clamp(q);
}
