import { json, rateLimit } from "@/lib/chat/server";
import { sandboxCaller, sandboxErrorResponse, sandboxService } from "@/lib/sandbox/server";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/** How long a POST waits for the command before answering 202 with the run id. */
const WAIT_MS = 240_000;

type Ctx = { params: Promise<{ id: string }> };

/**
 * POST /api/v1/sandboxes/<id>/exec {cmd, stdin?, timeout_secs?, max_usd?, max_wait_secs?, wait?: false}
 *   200 {object: "sandbox.run", status: "done" | "failed", exit_code, stdout, stderr, state_saved, cost_usd}
 *   202 {status: "running"}: poll GET /api/v1/sandboxes/<id>/runs/<run id>
 *   409 busy: one command at a time per sandbox
 * The command runs in /work with the files from earlier commands; what it
 * leaves in /work is kept for the next one.
 */
export async function POST(req: Request, { params }: Ctx) {
  const { id } = await params;
  const who = await sandboxCaller(req, { write: true, sandbox: id, scope: "exec" });
  if (who instanceof Response) return who;
  if (!rateLimit(`sandbox:${who.id}`, 1200).ok) return json({ error: { message: "too many commands this hour", code: "slow_down" } }, 429);
  try {
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    const wait = !(body && body.wait === false);
    const v = await sandboxService().exec(who, id, body, wait ? WAIT_MS : 0);
    return json(v, v.status === "running" ? 202 : 200, { "cache-control": "no-store" });
  } catch (e) {
    return sandboxErrorResponse(e);
  }
}
