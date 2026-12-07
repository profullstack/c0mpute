import { json } from "@/lib/chat/server";
import { sandboxCaller, sandboxErrorResponse, sandboxService, sandboxTokens } from "@/lib/sandbox/server";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string; token: string }> };

/** DELETE /api/v1/sandboxes/<id>/tokens/<token id>: revoke a token at once. Account only. */
export async function DELETE(req: Request, { params }: Ctx) {
  const { id, token } = await params;
  const who = await sandboxCaller(req, { write: true, sandbox: id, scope: null });
  if (who instanceof Response) return who;
  try {
    const s = await sandboxService().load(who, id);
    return json(await sandboxTokens().revoke(s.id, token), 200, { "cache-control": "no-store" });
  } catch (e) {
    return sandboxErrorResponse(e);
  }
}
