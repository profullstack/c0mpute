import { parseNative, type Task } from "@/lib/sie/api";
import { billingBlock, handleSie, preflight } from "@/lib/sie/server";
import { json } from "@/lib/chat/server";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

const TASKS: Task[] = ["encode", "score", "extract"];

/**
 * POST /v1/sie/encode | /v1/sie/score | /v1/sie/extract: SIE's native API
 * (sparse, multivector/ColBERT, NER/GLiNER, classification, OCR, detection,
 * speech) on c0mpute nodes. Body = SIE's request plus "model"; the answer is
 * SIE's JSON plus `x_c0mpute` (cost, worker, job).
 */
export async function POST(req: Request, ctx: { params: Promise<{ task: string }> }) {
  const { task } = await ctx.params;
  if (!TASKS.includes(task as Task)) return json({ error: { message: "use /v1/sie/encode, /v1/sie/score or /v1/sie/extract", code: "not_found" } }, 404);
  return handleSie(req, (b) => parseNative(task as Task, b), (_call, ok) => ({ ...ok.response, x_c0mpute: billingBlock(ok) }));
}

export function OPTIONS() {
  return preflight();
}
