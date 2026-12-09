import { DEFAULT_RATES, MODELS, ratesFrom } from "@/lib/sie/api";
import { env } from "@/lib/chat/server";
import allowlist from "../../../../../node/crates/c0mpute-core/src/sie_models.json";

export const dynamic = "force-dynamic";

/** GET /sie-models.json: the SIE models c0mpute nodes serve, their licenses, tasks and prices. Public. */
export function GET() {
  const r = ratesFrom(env);
  return Response.json(
    {
      sie_version: (allowlist as { sie_version: string }).sie_version,
      prices_usd: { encode_per_1m_tokens: r.encodePerM, score_per_1m_tokens: r.scorePerM, extract_per_1m_tokens: r.extractPerM, media_per_1k_items: r.mediaPer1k, defaults: DEFAULT_RATES },
      endpoints: { embeddings: "/v1/embeddings", rerank: "/v1/rerank", native: ["/v1/sie/encode", "/v1/sie/score", "/v1/sie/extract"] },
      models: MODELS.map((m) => ({ id: m.id, hf: m.hf, license: m.license, tasks: m.tasks, url: `https://huggingface.co/${m.hf}` })),
      not_offered: "non-commercial (CC-BY-NC, NSCL), gated and CUDA-only-bundle models",
    },
    { headers: { "cache-control": "public, max-age=300", "access-control-allow-origin": "*" } },
  );
}
