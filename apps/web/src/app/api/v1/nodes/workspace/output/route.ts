import { clientIp, json, rateLimit, siteUrl } from "@/lib/chat/server";
import { checkOutputRequest } from "@/lib/workspace/service";
import { workspaceService } from "@/lib/workspace/server";

export const dynamic = "force-dynamic";

/**
 * A node sends output for one of its workspace requests, and finally the
 * outcome. Body {peer_id, ts, id, payload, signature}: payload is a JSON
 * string {seq, chunks: [{s: "o"|"e", d}], done?}; the node signs
 * "c0mpute node workspace v1\nsite..\nnode..\nts..\nid..\npayload: <sha256>".
 */
export async function POST(req: Request) {
  if (!rateLimit(`node-ws-out:${clientIp(req)}`, 36_000).ok) return json({ error: { message: "slow down", code: 429 } }, 429);
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const problem = checkOutputRequest(siteUrl(), body);
  if (problem) return json({ error: { message: problem, code: 401 } }, 401);
  const r = await workspaceService().output(body.peer_id as string, body.id as string, body.payload as string);
  return "error" in r ? json({ error: { message: r.error, code: r.code } }, r.code) : json(r);
}
