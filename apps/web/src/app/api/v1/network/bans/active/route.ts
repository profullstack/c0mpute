import { json } from "@/lib/chat/server";
import { activeEntries } from "@/lib/network/server";

export const dynamic = "force-dynamic";

/**
 * GET /api/v1/network/bans/active: the kick/ban list every c0mpute node
 * enforces (polled every 30 s). Public, like an IRC ban list: board id, peer
 * id when known, kind, expiry (unix seconds, null = until unbanned) and a
 * ban's reason. No operator names.
 */
export async function GET() {
  try {
    const entries = await activeEntries();
    return json({ entries, generated_at: new Date().toISOString() }, 200, { "cache-control": "public, max-age=5" });
  } catch (e) {
    console.error("network bans: active list failed", e);
    // A 5xx makes nodes keep their last list rather than lift every ban.
    return json({ error: { message: "ban list unavailable", code: 503 } }, 503);
  }
}
