import { checkNodeRequest } from "@/lib/accounts/node-auth";
import { clientIp, json, rateLimit, siteUrl } from "@/lib/chat/server";
import { cleanWsState } from "@/lib/workspace/service";
import { workspaceService } from "@/lib/workspace/server";

export const dynamic = "force-dynamic";

/**
 * A linked node's workspace poll (workspace_agent.rs). Body {peer_id, ts,
 * state, hold?, signature}: signed like the fleet poll ("c0mpute node poll
 * v1" with the state's SHA-256). Answers {commands}: the owner's queued
 * `workspace.*` requests, each signed by this site's fleet key, handed out
 * once. With hold, an empty answer waits up to 20 s for one.
 */
export async function POST(req: Request) {
  if (!rateLimit(`node-ws-poll:${clientIp(req)}`, 7200).ok) return json({ error: { message: "slow down", code: 429 } }, 429);
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const problem = checkNodeRequest(siteUrl(), body, "poll");
  if (problem) return json({ error: { message: problem, code: 401 } }, 401);
  let state = null;
  try {
    state = typeof body.state === "string" ? cleanWsState(JSON.parse(body.state)) : null;
  } catch {}
  const r = await workspaceService().poll(body.peer_id as string, state, body.hold !== false);
  return json(r);
}
