import { currentUser, json, sameOrigin, unauthorized } from "@/lib/chat/server";
import { BUNDLED_EXTENSIONS, MAX_EXTENSIONS, storeExtensions } from "@/lib/rentals/extensions";
import { rentalErrorResponse, rentalsService } from "@/lib/rentals/server";

export const dynamic = "force-dynamic";

/**
 * Browser plugins for remote browser sessions (c0mpute.com/browse): extensions
 * from the TronBrowser store (tronbrowser.dev/store).
 *
 *   GET /api/v1/rentals/extensions
 *     {store: [{slug, name, summary, version, icon_url, store_url, bundled}],
 *      bundled: ["marksyncr", "coinpay-wallet"], max: 12,
 *      mine: {on, off, enabled} (signed in only)}
 *   PUT /api/v1/rentals/extensions {on: [store slugs], off: [built-in slugs]}
 *     saves the plugins your next sessions start with; 200 {mine}.
 *
 * A session can also set them once: POST /api/v1/rentals
 * {kind: "browser", minutes, extensions: {on, off}}. Built-in plugins
 * (MarkSyncr, CoinPay Wallet) are on unless listed in `off`.
 */
export async function GET(req: Request) {
  const user = await currentUser(req);
  let store: Awaited<ReturnType<typeof storeExtensions>> = [];
  let store_error: string | null = null;
  try {
    store = await storeExtensions();
  } catch (e) {
    store_error = `the TronBrowser store did not answer (${e instanceof Error ? e.message : String(e)})`;
  }
  try {
    const mine = user ? await rentalsService().extensionPrefs({ id: user.id, coinpay_sub: user.coinpay_sub ?? null }) : null;
    return json({ store, store_error, bundled: BUNDLED_EXTENSIONS, max: MAX_EXTENSIONS, mine }, 200, { "cache-control": "no-store" });
  } catch (e) {
    return rentalErrorResponse(e);
  }
}

export async function PUT(req: Request) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  if (user.token_kind === "session" && !sameOrigin(req)) return json({ error: { message: "cross-site request refused", code: 403 } }, 403);
  try {
    const mine = await rentalsService().saveExtensionPrefs({ id: user.id, coinpay_sub: user.coinpay_sub ?? null }, await req.json().catch(() => null));
    return json({ mine });
  } catch (e) {
    return rentalErrorResponse(e);
  }
}
