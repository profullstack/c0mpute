import { json } from "@/lib/chat/server";
import { gridCaller, gridError, gridService } from "@/lib/grid/server";

export const dynamic = "force-dynamic";

/**
 * Per-model usage (DIP 0054): GET ?scope=key:<id>|org:<id>|account&month=YYYY-MM
 *   -> { scope, month, cap_usd, models: [{ model, provider, requests, prompt_tokens, completion_tokens, cost_usd }], totals }
 */
export async function GET(req: Request) {
  const c = await gridCaller(req);
  if (c instanceof Response) return c;
  const q = new URL(req.url).searchParams;
  try {
    return json(await gridService().usage(c.id, q.get("scope") ?? "account", q.get("month") ?? undefined));
  } catch (e) {
    return gridError(e);
  }
}
