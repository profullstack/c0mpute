import { currentUser, json, sameOrigin, unauthorized } from "@/lib/chat/server";
import { actorOf, isNetworkOperator, opBan, opBans, opUnban, type OpResult } from "@/lib/network/server";

export const dynamic = "force-dynamic";

const NO_STORE = { "cache-control": "no-store" };

/** Network operators only (c0mpute.com admin accounts). */
async function operator(req: Request) {
  const user = await currentUser(req);
  if (!user) return { error: unauthorized() };
  if (user.token_kind === "session" && !sameOrigin(req)) return { error: json({ error: { message: "cross-site request refused", code: 403 } }, 403) };
  if (!(await isNetworkOperator(user))) return { error: json({ error: { message: "network operators only", code: 403 } }, 403) };
  return { user, actor: actorOf(req, user) };
}

const answer = (r: OpResult, okStatus = 200) => (r.ok ? json(r, okStatus, NO_STORE) : json({ error: { message: r.error, code: r.status } }, r.status, NO_STORE));

/** GET /api/v1/network/bans[?all=1]: live bans and kicks (all: lifted and expired too) with reason, who, when, until. */
export async function GET(req: Request) {
  const o = await operator(req);
  if ("error" in o) return o.error;
  return answer(await opBans(new URL(req.url).searchParams.get("all") === "1"));
}

/** POST /api/v1/network/bans {node, reason?, duration?: "7d"}: ban a node network-wide (until unbanned without duration). */
export async function POST(req: Request) {
  const o = await operator(req);
  if ("error" in o) return o.error;
  const body = (await req.json().catch(() => ({}))) as { node?: unknown; reason?: unknown; duration?: unknown };
  return answer(await opBan(o.user, o.actor, body), 201);
}

/** DELETE /api/v1/network/bans {node} (or ?node=): lift every live ban and kick on the node. */
export async function DELETE(req: Request) {
  const o = await operator(req);
  if ("error" in o) return o.error;
  const body = (await req.json().catch(() => ({}))) as { node?: unknown };
  const node = body.node ?? new URL(req.url).searchParams.get("node");
  return answer(await opUnban(o.user, o.actor, { node }));
}
