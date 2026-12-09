import { parseRerank, toRerank } from "@/lib/models/api";
import { billingBlock, handleModelCall, preflight } from "@/lib/models/hosting";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * POST /v1/rerank: Cohere/Jina-style reranking from models c0mpute hosts.
 *   { model: "Alibaba-NLP/gte-reranker-modernbert-base", query, documents: string[] | {text}[], top_n?, return_documents? }
 *   200 { results: [{ index, relevance_score, document? }], usage, x_c0mpute }
 */
export function POST(req: Request) {
  return handleModelCall(req, parseRerank, (call, ok) => ({ ...toRerank(call, ok.result, ok.tokens), x_c0mpute: billingBlock(ok) }));
}

export function OPTIONS() {
  return preflight();
}
