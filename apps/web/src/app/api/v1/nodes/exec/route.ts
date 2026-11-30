import { checkNodeRequest } from "@/lib/accounts/node-auth";
import { clientIp, json, rateLimit, siteUrl } from "@/lib/chat/server";
import { execErrorResponse, execService } from "@/lib/exec/server";
import { parseHostState } from "@/lib/exec/service";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** How long a poll with nothing to say is held open for new work. */
const HOLD_MS = 20_000;
const MAX_EXEC_STATE_BYTES = 16 * 1024 * 1024;

/**
 * An exec host (a node with the `exec` role whose peer id is in
 * C0MPUTE_EXEC_HOSTS) long-polls for commands and reports results (DIP 0040).
 * Body {peer_id, ts, signature, state}: the node signs
 * "c0mpute node poll v1\nsite: <site>\nnode: <peer_id>\nts: <ts>\nstate: <sha256 of state>"
 * with its identity key, so the results inside `state` are covered by the
 * signature. Answer {jobs: [...], ack: [result ids taken]}.
 */
export async function POST(req: Request) {
  if (!rateLimit(`exec-poll:${clientIp(req)}`, 20_000).ok) return json({ error: { message: "slow down", code: 429 } }, 429);
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  if (typeof body.state !== "string") return json({ error: { message: "state is required", code: 400 } }, 400);
  // Results (up to 1 MiB stdout + 256 KiB stderr each) ride in the signed state.
  const problem = checkNodeRequest(siteUrl(), body, "poll", undefined, MAX_EXEC_STATE_BYTES);
  if (problem) return json({ error: { message: problem, code: 401 } }, 401);
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(body.state);
  } catch {}
  const state = parseHostState(parsed);
  if (!state) return json({ error: { message: "state: a JSON object", code: 400 } }, 400);
  try {
    return json(await execService().hostPoll(body.peer_id as string, state, { holdMs: HOLD_MS }), 200, { "cache-control": "no-store" });
  } catch (e) {
    return execErrorResponse(e);
  }
}
