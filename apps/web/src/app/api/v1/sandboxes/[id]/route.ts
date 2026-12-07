import { json } from "@/lib/chat/server";
import { sandboxCaller, sandboxErrorResponse, sandboxService } from "@/lib/sandbox/server";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** GET /api/v1/sandboxes/<id>: the sandbox and its recent runs. */
export async function GET(req: Request, { params }: Ctx) {
  const { id } = await params;
  const who = await sandboxCaller(req, { sandbox: id, scope: "any" });
  if (who instanceof Response) return who;
  try {
    return json(await sandboxService().get(who, id), 200, { "cache-control": "no-store" });
  } catch (e) {
    return sandboxErrorResponse(e);
  }
}

/** DELETE /api/v1/sandboxes/<id>: delete it and its files. */
export async function DELETE(req: Request, { params }: Ctx) {
  const { id } = await params;
  // Account only: a sandbox token can use a sandbox, never delete it.
  const who = await sandboxCaller(req, { write: true, sandbox: id, scope: null });
  if (who instanceof Response) return who;
  try {
    return json(await sandboxService().remove(who, id), 200, { "cache-control": "no-store" });
  } catch (e) {
    return sandboxErrorResponse(e);
  }
}
