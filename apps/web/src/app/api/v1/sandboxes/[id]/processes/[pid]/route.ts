import { json } from "@/lib/chat/server";
import { sandboxCaller, sandboxErrorResponse, sandboxProcesses, sandboxService } from "@/lib/sandbox/server";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string; pid: string }> };

/** GET /api/v1/sandboxes/<id>/processes/<pid>: state, preview_url, paid minutes and cost. */
export async function GET(req: Request, { params }: Ctx) {
  const { id, pid } = await params;
  const who = await sandboxCaller(req, { sandbox: id, scope: "processes" });
  if (who instanceof Response) return who;
  try {
    const s = await sandboxService().load(who, id);
    return json(await sandboxProcesses().get(s, pid), 200, { "cache-control": "no-store" });
  } catch (e) {
    return sandboxErrorResponse(e);
  }
}

/** DELETE /api/v1/sandboxes/<id>/processes/<pid>: stop it (billing stops; paid blocks are not refunded). */
export async function DELETE(req: Request, { params }: Ctx) {
  const { id, pid } = await params;
  const who = await sandboxCaller(req, { write: true, sandbox: id, scope: "processes" });
  if (who instanceof Response) return who;
  try {
    const s = await sandboxService().load(who, id);
    return json(await sandboxProcesses().stop(s, pid), 200, { "cache-control": "no-store" });
  } catch (e) {
    return sandboxErrorResponse(e);
  }
}
