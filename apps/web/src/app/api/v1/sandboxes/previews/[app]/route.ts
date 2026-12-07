import { clientIp, json, rateLimit } from "@/lib/chat/server";
import { hostBackend } from "@/lib/sandbox/server";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ app: string }> };

/**
 * GET /api/v1/sandboxes/previews/<app_id> -> {peer, name}: which rent host
 * serves a running sandbox process preview (DIP 0055). Public: gateways ask
 * it for an app id they have no apps record for, then check that
 * app_id = app_id_for(<that peer's ed25519 key>, name) before forwarding, so
 * this answer can only point a preview at the host whose key it is bound to.
 * 404 when no running process has that preview.
 */
export async function GET(req: Request, { params }: Ctx) {
  if (!rateLimit(`sbx-preview:${clientIp(req)}`, 6000).ok) return json({ error: { message: "slow down", code: 429 } }, 429);
  const { app } = await params;
  const hit = await hostBackend()
    .resolvePreview(app)
    .catch(() => null);
  if (!hit) return json({ error: { message: "no running sandbox preview has this app id", code: "not_found" } }, 404, { "cache-control": "no-store" });
  return json({ app_id: app, peer: hit.peer, name: hit.name }, 200, { "cache-control": "no-store" });
}
