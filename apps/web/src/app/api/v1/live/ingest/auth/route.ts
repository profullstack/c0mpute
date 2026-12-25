import { json, liveStore } from "@/lib/chat/server";
import { isHouseSubject } from "@/lib/earnings/recorder";
import { ingestAuthorized, liveErr, tierFor } from "@/lib/live/http";

export const dynamic = "force-dynamic";

/**
 * POST /api/v1/live/ingest/auth (ingest nodes only) {stream_key}: whether a
 * key may publish, and on which tier. Asked before any media is accepted.
 */
export async function POST(req: Request) {
  if (!ingestAuthorized(req)) return json({ ok: false }, 401);
  try {
    const store = liveStore();
    const body = (await req.json().catch(() => null)) as { stream_key?: unknown } | null;
    const s = await store.byKey(body?.stream_key);
    if (!s) return json({ ok: false }, 403);
    const tier = await tierFor(store, { id: s.user_id, coinpay_sub: s.coinpay_sub });
    await store.setPaid(s.id, tier.paid);
    // Without a balance a stream runs for the day's free minutes, then a refused key ends it.
    // Our own accounts are exempt, and a house check that did not answer never cuts anyone off.
    if (!tier.paid && !(s.coinpay_sub && (await isHouseSubject(s.coinpay_sub).catch(() => true))) && !(await store.takeFreeMinute(s.user_id)))
      return json({ ok: false, error: "free minutes used up; add a balance to keep streaming" }, 403);
    return json({ ok: true, id: s.id, account: s.user_id, name: s.name, ...tier });
  } catch (e) {
    return liveErr(e);
  }
}
