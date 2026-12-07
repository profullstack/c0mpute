import { currentUser, json, sameOrigin, unauthorized } from "@/lib/chat/server";
import { actorOf, isNetworkOperator, opKick } from "@/lib/network/server";

export const dynamic = "force-dynamic";

/**
 * POST /api/v1/network/kick {node, reason?, cooldown_s?: 60}: drop a node from
 * the network now. Every node closes its connections within ~30 s and refuses
 * it for the cooldown; then it reconnects by itself and re-registers.
 * Network operators only; audit-logged.
 */
export async function POST(req: Request) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  if (user.token_kind === "session" && !sameOrigin(req)) return json({ error: { message: "cross-site request refused", code: 403 } }, 403);
  if (!(await isNetworkOperator(user))) return json({ error: { message: "network operators only", code: 403 } }, 403);
  const body = (await req.json().catch(() => ({}))) as { node?: unknown; reason?: unknown; cooldown_s?: unknown };
  const r = await opKick(user, actorOf(req, user), body);
  return r.ok ? json(r, 201, { "cache-control": "no-store" }) : json({ error: { message: r.error, code: r.status } }, r.status);
}
