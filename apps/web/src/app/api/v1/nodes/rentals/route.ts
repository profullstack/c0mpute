import { checkNodeRequest } from "@/lib/accounts/node-auth";
import { clientIp, json, rateLimit, siteUrl } from "@/lib/chat/server";
import { rentalErrorResponse, rentalsService } from "@/lib/rentals/server";
import { parseHostState } from "@/lib/rentals/service";

export const dynamic = "force-dynamic";

/**
 * A rental host (a node with the `rent` role whose peer id is in
 * C0MPUTE_RENT_HOSTS) reports its boxes and fetches what to run (DIP 0038).
 * Body {peer_id, ts, signature, state}: the node signs
 * "c0mpute node poll v1\nsite: <site>\nnode: <peer_id>\nts: <ts>\nstate: <sha256 of state>"
 * with its identity key, so the reports (state) are covered by the signature.
 * Answer {rentals: [{id, kind, action: run|stop, expires, ssh_key?, password?}]}.
 */
export async function POST(req: Request) {
  if (!rateLimit(`rent-poll:${clientIp(req)}`, 1200).ok) return json({ error: { message: "slow down", code: 429 } }, 429);
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  if (typeof body.state !== "string") return json({ error: { message: "state is required", code: 400 } }, 400);
  const problem = checkNodeRequest(siteUrl(), body, "poll");
  if (problem) return json({ error: { message: problem, code: 401 } }, 401);
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(body.state);
  } catch {}
  const state = parseHostState(parsed);
  if (!state) return json({ error: { message: "state: a JSON object", code: 400 } }, 400);
  try {
    return json(await rentalsService().hostPoll(body.peer_id as string, state), 200, { "cache-control": "no-store" });
  } catch (e) {
    return rentalErrorResponse(e);
  }
}
