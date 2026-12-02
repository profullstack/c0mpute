import { storeListings, validSlug } from "@/lib/rentals/extensions";

export const dynamic = "force-dynamic";

/**
 * GET /api/store/extensions/<slug>: one browser plugin hosted on the c0mpute
 * network, in the TronBrowser store's listing shape (404 {"error":"not found"}
 * like tronbrowser.dev). tron-headless reads `.version.bundleUrl` (a zip on a
 * c0mpute gateway) or else `.installUrl`.
 */
export async function GET(_req: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  if (!validSlug(slug)) return Response.json({ error: "not found" }, { status: 404 });
  try {
    const { list } = await storeListings();
    const x = list.find((l) => l.slug === slug);
    if (!x) return Response.json({ error: "not found" }, { status: 404 });
    return Response.json(x, { headers: { "cache-control": "public, max-age=300", "access-control-allow-origin": "*" } });
  } catch (e) {
    return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 502 });
  }
}
