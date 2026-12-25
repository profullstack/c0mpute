import { withApiCors } from "@/lib/chat/api-cors";
import { json } from "@/lib/chat/server";
import { billingBlock, handleModelCall, preflight } from "@/lib/models/hosting";
import { parseTask, taskBySlug, TASKS, toTask } from "@/lib/models/tasks";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * POST /v1/tasks/{cutout|upscale|3d|detect|speakers|forecast}
 *   { model?, image | audio | series, ... } -> the task's output, usage and x_c0mpute.
 */
export async function POST(req: Request, ctx: { params: Promise<{ task: string }> }) {
  const def = taskBySlug((await ctx.params).task);
  if (!def) return withApiCors(json({ error: { message: `unknown task; one of: ${TASKS.map((t) => t.slug).join(", ")}`, type: "c0mpute_error", code: "not_found" } }, 404));
  return handleModelCall(req, (body) => parseTask(def, body), (call, ok) => {
    const { tokens, ...bill } = billingBlock(ok);
    return { ...toTask(call, ok.result), x_c0mpute: { ...bill, units: tokens, free: ok.cost_usd === 0 } };
  });
}

export function OPTIONS() {
  return preflight();
}
