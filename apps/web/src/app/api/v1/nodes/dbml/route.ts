import { checkNodeRequest } from "@/lib/accounts/node-auth";
import { clientIp, json, rateLimit, siteUrl } from "@/lib/chat/server";
import { dbmlErrorResponse, dbmlService } from "@/lib/dbml/server";
import { parseNodeState } from "@/lib/dbml/service";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** How long a poll with nothing to say is held open for new work. */
const HOLD_MS = 20_000;
/** Answers (a scaffold can be a few hundred KiB) ride in the signed state. */
const MAX_STATE_BYTES = 8 * 1024 * 1024;

/**
 * A node with the `dbml` role (on by default, DIP 0045) long-polls for schema
 * calls and reports answers. Any node may poll: answers are checked by
 * re-running them here. Body {peer_id, ts, signature, state}: the node signs
 * "c0mpute node poll v1\nsite: <site>\nnode: <peer_id>\nts: <ts>\nstate: <sha256 of state>"
 * with its identity key. Answer {jobs: [{id, op, body}], ack: [answer ids taken]}.
 */
export async function POST(req: Request) {
  if (!rateLimit(`dbml-poll:${clientIp(req)}`, 20_000).ok) return json({ error: { message: "slow down", code: 429 } }, 429);
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  if (typeof body.state !== "string") return json({ error: { message: "state is required", code: 400 } }, 400);
  const problem = checkNodeRequest(siteUrl(), body, "poll", undefined, MAX_STATE_BYTES);
  if (problem) return json({ error: { message: problem, code: 401 } }, 401);
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(body.state);
  } catch {}
  const state = parseNodeState(parsed);
  if (!state) return json({ error: { message: "state: a JSON object", code: 400 } }, 400);
  try {
    return json(await dbmlService().nodePoll(body.peer_id as string, state, { holdMs: HOLD_MS }), 200, { "cache-control": "no-store" });
  } catch (e) {
    return dbmlErrorResponse(e);
  }
}
