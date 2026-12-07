// Server side of DIP 0051: which relays are up (from the status aggregators)
// and this site's relay key. See ./turn.ts for the derivation.
import { aggregatorUrls } from "../aggregators";
import { parseKey, parseRelayOffer, publicHex, type RelayOffer } from "./turn";

/** This site's X25519 private key for relays (RTC_RELAY_SITE_KEY: 64 hex or base64url), or null. */
export function siteKey(): Buffer | null {
  return parseKey(process.env.RTC_RELAY_SITE_KEY);
}

/** The public half relays pin (`c0mpute rtc-relay on` fetches it), or null when unset. */
export function sitePublicKey(): string | null {
  const k = siteKey();
  return k ? publicHex(k) : null;
}

let cache: { at: number; relays: RelayOffer[] } | null = null;
const CACHE_MS = 20_000;

/**
 * Healthy relays every configured aggregator lists, merged by node id (the
 * freshest row wins). Cached for 20 s; an empty list when none answered.
 */
export async function healthyRelays(now = Date.now()): Promise<RelayOffer[]> {
  if (cache && now - cache.at < CACHE_MS) return cache.relays;
  const best = new Map<string, { seen: number; offer: RelayOffer }>();
  await Promise.all(
    aggregatorUrls().map(async (base) => {
      try {
        const r = await fetch(`${base}/nodes`, { signal: AbortSignal.timeout(2_000), cache: "no-store" });
        if (!r.ok) return;
        const body = (await r.json()) as { nodes?: { id?: unknown; rtc_relay?: unknown; last_seen_s?: unknown }[] };
        for (const n of Array.isArray(body.nodes) ? body.nodes : []) {
          if (typeof n.id !== "string" || !n.rtc_relay) continue;
          const offer = parseRelayOffer(n.id, n.rtc_relay);
          if (!offer) continue;
          const seen = Number(n.last_seen_s) || 0;
          // A relay last heard over 3 minutes ago may be gone.
          if (seen > 180) continue;
          const cur = best.get(n.id);
          if (!cur || seen < cur.seen) best.set(n.id, { seen, offer });
        }
      } catch {
        // One aggregator down changes nothing.
      }
    }),
  );
  const relays = [...best.values()].map((b) => b.offer);
  cache = { at: now, relays };
  return relays;
}
