import { overCreateLimit } from "@/lib/accounts/create-limit";
import { clientIp, currentUser, json, sameOrigin, unauthorized } from "@/lib/chat/server";
import { rentalErrorResponse, rentalsService } from "@/lib/rentals/server";

export const dynamic = "force-dynamic";

/**
 * Rent-a-shell (DIP 0038), $5 a day from the c0mpute balance; rent-a-desktop
 * (DIP 0048): 60 free minutes a day, then billed by the 5 minutes at the
 * host's hourly rate, {kind: "desktop", minutes?, max_usd_per_hour?} (an older
 * client's {days} is read as a cap of days * 1440 minutes);
 * rent-a-mac (DIP 0044), 2x our cost a day: {kind: "mac", days, accept_apple_sla: true}
 * (Apple's macOS license: development, building and testing only); 409
 * no_mac_available when no Mac is free (GET /api/v1/rentals/mac says).
 *
 *   GET  /api/v1/rentals                                  your rentals, and `desktop`: free minutes left today and the hourly rate
 *   POST /api/v1/rentals {kind: "shell", days, ssh_key}   or {kind: "desktop", minutes, max_usd_per_hour, desktop?}
 *     desktop: "xfce" | "kde" | "gnome" (DIP 0049) is a VM of your own with that environment, where your user
 *     has passwordless sudo; left out, it is the standard Xfce container. 409 no_host when no host has it ready.
 *     or {kind: "browser", minutes, egress?: "direct"}: a remote browser (DIP 0041),
 *     $0.005/minute in 5-minute blocks up to `minutes`; egress "scallion" is 409
 *     scallion_unavailable until Scallion can carry client traffic.
 *     201 {rental}: status "pending"; a host starts it within a minute or two,
 *     then it is charged and "running" with `connect` (ssh command or https URL).
 *     402 {error: {code: "no_account" | "insufficient_balance", top_up_url}}
 *
 * A browser session or a full API key (`c0mpute login`); OAuth app keys are
 * refused (spending needs the person, not an app).
 */
export async function GET(req: Request) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  try {
    const buyer = { id: user.id, coinpay_sub: user.coinpay_sub ?? null, ip_bucket: clientIp(req) };
    return json({ data: await rentalsService().list(buyer), desktop: await rentalsService().desktopStatus(buyer) }, 200, { "cache-control": "no-store" });
  } catch (e) {
    return rentalErrorResponse(e);
  }
}

export async function POST(req: Request) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  if (user.token_kind === "session" && !sameOrigin(req)) return json({ error: { message: "cross-site request refused", code: 403 } }, 403);
  if (await overCreateLimit("rent-create", user.id, 20)) return json({ error: { message: "too many rentals this hour", code: "slow_down" } }, 429);
  try {
    const rental = await rentalsService().create({ id: user.id, coinpay_sub: user.coinpay_sub ?? null, ip_bucket: clientIp(req), name: user.username ?? null }, await req.json().catch(() => null));
    return json({ rental }, 201);
  } catch (e) {
    return rentalErrorResponse(e);
  }
}
