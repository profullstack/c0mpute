import { json, rateLimit } from "@/lib/chat/server";
import { sandboxCaller, sandboxErrorResponse, sandboxProcesses, sandboxService } from "@/lib/sandbox/server";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/**
 * POST /api/v1/sandboxes/<id>/processes {cmd, port?, max_minutes?: 5..1440 (default 60)}
 *   201 {object: "sandbox.process", id, state: "starting" | "running", preview_url, usd_per_minute, ...}
 *   501 not_implemented: no host on the network is offering sandbox processes right now (DIP 0055)
 *   503 hosts_full: every host that runs them is full
 * A command that keeps running past one exec (a dev server, a worker),
 * billed per minute in 5-minute blocks while it runs, up to max_minutes.
 * With `port`, its HTTPS preview is preview_url on the apps gateway.
 */
export async function POST(req: Request, { params }: Ctx) {
  const { id } = await params;
  const who = await sandboxCaller(req, { write: true, sandbox: id, scope: "processes" });
  if (who instanceof Response) return who;
  if (!rateLimit(`sandbox-proc:${who.id}`, 300).ok) return json({ error: { message: "too many processes this hour", code: "slow_down" } }, 429);
  try {
    const s = await sandboxService().load(who, id);
    return json(await sandboxProcesses().start(who, s, await req.json().catch(() => null)), 201, { "cache-control": "no-store" });
  } catch (e) {
    return sandboxErrorResponse(e);
  }
}

/** GET /api/v1/sandboxes/<id>/processes: this sandbox's processes, newest first (the last 50). */
export async function GET(req: Request, { params }: Ctx) {
  const { id } = await params;
  const who = await sandboxCaller(req, { sandbox: id, scope: "processes" });
  if (who instanceof Response) return who;
  try {
    const s = await sandboxService().load(who, id);
    return json({ object: "list", data: await sandboxProcesses().list(s) }, 200, { "cache-control": "no-store" });
  } catch (e) {
    return sandboxErrorResponse(e);
  }
}
