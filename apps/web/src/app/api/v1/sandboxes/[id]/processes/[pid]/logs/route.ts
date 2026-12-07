import { json } from "@/lib/chat/server";
import { sandboxCaller, sandboxErrorResponse, sandboxProcesses, sandboxService } from "@/lib/sandbox/server";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string; pid: string }> };

/** GET /api/v1/sandboxes/<id>/processes/<pid>/logs[?tail=200]: the last lines of its stdout and stderr. */
export async function GET(req: Request, { params }: Ctx) {
  const { id, pid } = await params;
  const who = await sandboxCaller(req, { sandbox: id, scope: "processes" });
  if (who instanceof Response) return who;
  try {
    const s = await sandboxService().load(who, id);
    const tail = Number(new URL(req.url).searchParams.get("tail") ?? 200);
    return json(await sandboxProcesses().logs(s, pid, tail), 200, { "cache-control": "no-store" });
  } catch (e) {
    return sandboxErrorResponse(e);
  }
}
