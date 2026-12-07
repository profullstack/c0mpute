import { json } from "@/lib/chat/server";
import { sitePublicKey } from "@/lib/rtc/relays";

export const dynamic = "force-dynamic";

/**
 * GET /api/v1/rtc/relay-key: the X25519 public key relays pin (DIP 0051).
 * `c0mpute rtc-relay on` fetches it; the relay derives its TURN secret from
 * it and its own key, and this site derives the same secret from the relay's
 * advertised key. Nothing secret is in this answer.
 */
export function GET() {
  const key = sitePublicKey();
  if (!key) return json({ error: { code: "not_configured", message: "this deployment has no relay key (RTC_RELAY_SITE_KEY)" } }, 503);
  return json({ x25519: key, dip: "0051" }, 200, { "cache-control": "public, max-age=300" });
}
