import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CATALOG, MODELS } from "@/lib/models/api";
import { badgeOf, buildCatalog, chatRows, hostedRows, sectionOf, sizeOf } from "@/lib/models/catalog";
import { CatalogView } from "./catalog-view";
import { progressText, signInUrl } from "./load-button";

/** What GET https://c0mpute.com/v1/models returned on 2026-12-08. */
const V1_MODELS: string[] = ["auto", "auto:fast", "auto:standard", "auto:high", "auto:max", "expert:security-analyst", "expert:sales-coach", "expert:automation-engineer", "expert:legal-info", "expert:tax-info", "deepseek-coder-v2:16b", "devstral:24b", "devstral:latest", "embeddinggemma-2:270m", "embeddinggemma-2:latest", "eriktonon/qwen3.8-uncensored:9b", "hf.co/JetBrains/Mellum-4b-sft-all-gguf:Q8_0", "hf.co/LiquidAI/LFM3-1.7B-GGUF:F16", "hf.co/LiquidAI/LFM3-1.7B-GGUF:Q4_K_M", "hf.co/mradermacher/LFM3-1.7B-Uncensored-GGUF:Q4_K_M", "hf.co/mradermacher/LFM3-1.7B-Uncensored-GGUF:Q8_0", "hf.co/profullstack/not-a-lawyer-agent-GGUF:latest", "hf.co/profullstack/saas-business-strategist-agent-GGUF:latest", "hf.co/profullstack/tax-guy-agent-GGUF:latest", "hf.co/unsloth/gemma-4-E2B-it-qat-GGUF:UD-Q4_K_XL", "hf.co/unsloth/gemma-4-E4B-it-qat-GGUF:UD-Q4_K_XL", "huihui_ai/qwen3.5-abliterated:0.8b", "huihui_ai/qwen3.5-abliterated:2b", "huihui_ai/qwen3.5-abliterated:4b", "huihui_ai/qwen3.5-abliterated:9b", "huihui_ai/qwen3.8-abliterated:27b", "jaahas/qwen3.5-uncensored:2b", "nemotron-3-nano:30b", "nemotron-3-nano:4b", "openbmb/minicpm-v4.7:1b", "openbmb/minicpm-v4.7:35b-a3b", "qwen2.5-coder:1.5b", "qwen2.5-coder:14b", "qwen2.5-coder:7b", "qwen2.5:0.5b", "qwen2.5:1.5b", "qwen3-coder:30b", "qwen3.8:27b", "qwen3:4b", "qwen3:4b-instruct-2507-q4_K_M", "qwen3:8b"];

const PRICES = {
  default_model_price: { input_per_m_usd: 0.03, output_per_m_usd: 0.12 },
  models: [{ model: "qwen3:8b", input_per_m_usd: 0.015, output_per_m_usd: 0.06 }],
};

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

describe("/models page", () => {
  const catalog = buildCatalog({ ids: V1_MODELS, prices: PRICES, experts: { "tax-info": "Tax info" } }, new Date(0));
  const html = renderToStaticMarkup(createElement(CatalogView, { catalog, liveOk: true }));

  test("renders every catalog model id", () => {
    expect(CATALOG.models.length).toBeGreaterThanOrEqual(100);
    for (const m of CATALOG.models) expect(html).toContain(esc(m.id));
  });

  test("renders every /v1/models id", () => {
    for (const id of V1_MODELS) expect(html).toContain(esc(id));
  });

  test("counts every row once and anchors every section", () => {
    expect(catalog.count).toBe(V1_MODELS.length + CATALOG.models.length);
    expect(catalog.sections.reduce((n, s) => n + s.rows.length, 0)).toBe(catalog.count);
    for (const s of catalog.sections) expect(html).toContain(`id="${s.id}"`);
  });

  test("hosted models are live, priced and installable; later families say coming soon", () => {
    expect(html).toContain("https://huggingface.co/BAAI/bge-m3");
    const rows = hostedRows();
    const by = (id: string) => rows.find((r) => r.id === id)!;
    expect(by("BAAI/bge-m3")).toMatchObject({ live: true, installable: true, price: "$0.02 / 1M tokens" });
    expect(by("BAAI/bge-reranker-v2-m3")).toMatchObject({ live: true, installable: true, price: "$0.03 / 1M tokens", endpoint: "POST /v1/rerank" });
    expect(by("rasyosef/splade-mini")).toMatchObject({ live: true, endpoint: "POST /v1/embeddings" });
    expect(by("urchade/gliner_multi-v2.1")).toMatchObject({ live: true, installable: true, endpoint: "POST /v1/extract", price: "$0.05 / 1M tokens" });
    expect(by("colbert-ir/colbertv2.0")).toMatchObject({ live: true, installable: true, endpoint: "POST /v1/rerank" });
    expect(by("stabilityai/TripoSR")).toMatchObject({ live: true, installable: true, endpoint: "POST /v1/tasks/3d", price: "$0.05 / model", task: "photo to 3D" });
    expect(by("openai/whisper-large-v3-turbo")).toMatchObject({ live: false, note: "coming in phase 3" });
    const stella = by("NovaSearch/stella_en_400M_v5");
    expect(stella).toMatchObject({ live: false, installable: false, price: "not offered" });
    expect(stella.note).toContain("trust_remote_code");
    // Every phase-1 family row that is hosted is installable; nothing else is.
    expect(rows.filter((r) => r.installable).length).toBe(MODELS.length);
    expect(catalog.hosted).toBe(MODELS.length);
    expect(hostedRows(CATALOG, false).every((r) => !r.live)).toBe(true);
    expect(html).toContain("https://c0mpute.com/v1/embeddings");
    expect(html).toContain("https://c0mpute.com/v1/rerank");
    expect(html).not.toContain("/v1/sie");
  });

  test("shows live status from the network when the board reports", () => {
    const rows = hostedRows(CATALOG, true, undefined, { "sentence-transformers/all-MiniLM-L6-v2": { status: "warm", warm_nodes: 2 } });
    expect(rows.find((r) => r.id === "sentence-transformers/all-MiniLM-L6-v2")).toMatchObject({ status: "warm", warm_nodes: 2 });
    expect(rows.find((r) => r.id === "BAAI/bge-m3")).toMatchObject({ status: "cold" });
    expect(badgeOf("loading")?.label).toBe("Installing");
    expect(badgeOf("error")?.label).toBe("Install failed");
    expect(badgeOf(null)).toBeNull();
  });

  test("every hosted model shows an Install button without JS or a session", () => {
    const n = (h: string) => (h.match(/<button[^>]*>Install<\/button>/g) ?? []).length;
    expect(n(html)).toBe(MODELS.length);
    expect(html).not.toContain("Install on demand");
    const warm = buildCatalog({ ids: [] }, new Date(0), CATALOG, true, undefined, { "sentence-transformers/all-MiniLM-L6-v2": { status: "warm", warm_nodes: 2 } });
    expect(n(renderToStaticMarkup(createElement(CatalogView, { catalog: warm, liveOk: true })))).toBe(MODELS.length - 1);
    expect(progressText("m", { status: "loading", node: "n", eta_s: 21514 })).toContain("~6.0 h left");
    expect(signInUrl("sparse")).toBe("/signin?next=%2Fmodels%23sparse");
  });

  test("never lists an excluded (non-commercial or gated) model", () => {
    for (const e of CATALOG.excluded) {
      expect(CATALOG.models.some((m) => m.hf === e.hf || m.id === e.hf)).toBe(false);
    }
    for (const m of CATALOG.models) for (const l of m.license.split("+")) expect(["apache-2.0", "mit"]).toContain(l);
  });
});

describe("catalog", () => {
  test("groups catalog models by family", () => {
    const by = (id: string) => sectionOf(CATALOG.models.find((m) => m.id === id)!);
    expect(by("BAAI/bge-m3")).toBe("text-embeddings");
    expect(by("BAAI/bge-reranker-v2-m3")).toBe("rerankers");
    expect(by("prithivida/Splade_PP_en_v2")).toBe("sparse");
    expect(by("colbert-ir/colbertv2.0")).toBe("multi-vector");
    expect(by("vidore/colqwen2.5-v0.2")).toBe("visual-documents");
    expect(by("openai/clip-vit-base-patch32")).toBe("image-embeddings");
    expect(by("knowledgator/gliclass-small-v1.0")).toBe("zero-shot");
    expect(by("urchade/gliner_multi_pii-v1")).toBe("entities");
    expect(by("microsoft/Florence-2-base")).toBe("ocr");
    expect(by("openai/whisper-large-v3-turbo")).toBe("speech");
    expect(by("google/owlv2-base-patch16-ensemble")).toBe("detection");
  });

  test("prices chat models from the rate card", () => {
    const rows = chatRows({ ids: ["qwen3:8b", "qwen3:4b", "auto", "expert:tax-info"], prices: PRICES, experts: { "tax-info": "Tax info" } });
    expect(rows[0].price).toBe("$0.015 in / $0.060 out per 1M tokens");
    expect(rows[1].price).toBe("$0.030 in / $0.12 out per 1M tokens");
    expect(rows[2].section).toBe("router");
    expect(rows[3]).toMatchObject({ section: "experts", task: "Tax info" });
  });

  test("reads sizes from ids", () => {
    expect(sizeOf("Qwen/Qwen3-Embedding-0.6B")).toBe("0.6B");
    expect(sizeOf("ibm-granite/granite-embedding-30m-sparse")).toBe("30M");
    expect(sizeOf("BAAI/bge-m3")).toBeNull();
  });
});
