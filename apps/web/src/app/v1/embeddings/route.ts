import { parseEmbeddings, toOpenAIEmbeddings } from "@/lib/models/api";
import { billingBlock, handleModelCall, preflight } from "@/lib/models/hosting";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * POST /v1/embeddings: OpenAI-compatible embeddings from models c0mpute hosts.
 *   Authorization: Bearer c0k_...
 *   { model: "sentence-transformers/all-MiniLM-L6-v2", input: string | string[], encoding_format?: "float" | "base64", input_type?: "query" | "document" }
 * Dense models answer float vectors; sparse (SPLADE) models answer
 * `{indices, values}` per input. Billed per input token to the compute
 * balance (https://c0mpute.com/models#text-embeddings).
 */
export function POST(req: Request) {
  return handleModelCall(req, parseEmbeddings, (call, ok) => ({ ...toOpenAIEmbeddings(call, ok.result, ok.tokens), x_c0mpute: billingBlock(ok) }));
}

export function OPTIONS() {
  return preflight();
}
