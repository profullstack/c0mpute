import { parseEmbeddings, toOpenAIEmbeddings } from "@/lib/sie/api";
import { billingBlock, handleSie, preflight } from "@/lib/sie/server";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * POST /v1/embeddings: OpenAI-compatible embeddings on c0mpute nodes (SIE).
 *   Authorization: Bearer c0k_...
 *   { model: "BAAI/bge-m3", input: string | string[], encoding_format?: "float" | "base64" }
 * Any allowlisted encode model (https://c0mpute.com/models#text-embeddings);
 * billed per input token to the compute balance.
 */
export function POST(req: Request) {
  return handleSie(req, parseEmbeddings, (call, ok) => ({ ...toOpenAIEmbeddings(call, ok.response, call.encoding, ok.usage.tokens), x_c0mpute: billingBlock(ok) }));
}

export function OPTIONS() {
  return preflight();
}
