import { json } from "@/lib/chat/server";
import { sandboxCaller, sandboxErrorResponse, sandboxService } from "@/lib/sandbox/server";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string; run: string }> };

/** GET /api/v1/sandboxes/<id>/runs/<run>: one command's result (status "running" until it finishes). */
export async function GET(req: Request, { params }: Ctx) {
  const { id, run } = await params;
  const who = await sandboxCaller(req, { sandbox: id, scope: "exec" });
  if (who instanceof Response) return who;
  try {
    return json(await sandboxService().runStatus(who, id, run), 200, { "cache-control": "no-store" });
  } catch (e) {
    return sandboxErrorResponse(e);
  }
}
