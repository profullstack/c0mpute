import { parseExtract, toExtract } from "@/lib/models/api";
import { billingBlock, handleModelCall, preflight } from "@/lib/models/hosting";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * POST /v1/extract: find things in text with models c0mpute hosts.
 *   { model, input: string | string[], labels: string[], threshold?, multi_label? }
 * A GLiNER model answers `data[].entities` [{ text, label, start, end, score }];
 * a zero-shot model answers `data[].labels` [{ label, score }], best first.
 */
export function POST(req: Request) {
  return handleModelCall(req, parseExtract, (call, ok) => ({ ...toExtract(call, ok.result, ok.tokens), x_c0mpute: billingBlock(ok) }));
}

export function OPTIONS() {
  return preflight();
}
