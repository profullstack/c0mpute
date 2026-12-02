import { currentUser, json, unauthorized } from "@/lib/chat/server";
import { execService, ownedShellNodes } from "@/lib/exec/server";

export const dynamic = "force-dynamic";

/**
 * `/connect shell`: the nodes the person's own `$(cmd)` can run on in chat.
 *
 *   GET /api/v1/exec/shell-nodes
 *     200 {data: [{peer_id, node, label, online, ready}]}
 *
 * Only nodes linked to this account with their identity key (verified, the
 * same bar as fleet commands). `ready`: the node is polling now with
 * `[shell] owner_exec = true` in its config.toml, so it takes commands.
 * OAuth app keys are refused: a shell on someone's machine is not an app's.
 */
export async function GET(req: Request) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  if (user.token_kind === "oauth") return json({ error: { message: "app keys cannot run commands on your nodes", code: 403 } }, 403);
  const svc = execService();
  const nodes = await ownedShellNodes(user.id);
  return json({ data: nodes.map((n) => ({ ...n, ready: svc.ownerReady(n.peer_id) })) }, 200, { "cache-control": "no-store" });
}
