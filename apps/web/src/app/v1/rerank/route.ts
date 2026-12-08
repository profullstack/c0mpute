import { parseRerank, toRerank } from "@/lib/sie/api";
import { billingBlock, handleSie, preflight } from "@/lib/sie/server";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * POST /v1/rerank: Cohere/Jina-style reranking on c0mpute nodes (SIE).
 *   { model: "BAAI/bge-reranker-v2-m3", query, documents: string[] | {text}[], top_n?, return_documents? }
 *   200 { results: [{ index, relevance_score, document? }], usage, x_c0mpute }
 */
export function POST(req: Request) {
  return handleSie(req, parseRerank, (call, ok) => ({ ...toRerank(call, ok.response, ok.usage.tokens), x_c0mpute: billingBlock(ok) }));
}

export function OPTIONS() {
  return preflight();
}
