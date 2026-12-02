import { storeListings } from "@/lib/rentals/extensions";

export const dynamic = "force-dynamic";

/**
 * GET /api/store/extensions: browser plugins hosted on the c0mpute network,
 * in the TronBrowser store's API shape ({extensions: [listing]}), so a
 * TronBrowser pointed at TRONBROWSER_STORE=https://c0mpute.com (every remote
 * browser session) installs them from c0mpute gateways. Download URLs point
 * at the c0mpute-hosted copies (gateway /s/<site>/x/...).
 */
export async function GET() {
  try {
    const { list, from } = await storeListings();
    return Response.json({ extensions: list, source: from }, { headers: { "cache-control": "public, max-age=300", "access-control-allow-origin": "*" } });
  } catch (e) {
    return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 502 });
  }
}
