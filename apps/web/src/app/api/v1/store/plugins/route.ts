import { currentUser, json, siteUrl } from "@/lib/chat/server";
import { publicPlugin } from "@/lib/store/api";
import { storeDb, storeOwner } from "@/lib/store/server";

export const dynamic = "force-dynamic";

/**
 * GET /api/v1/store/plugins?q=&category=&marketplace=&limit=
 * The c0mpute plugin store: first-party and vetted plugins (plus, signed in,
 * the marketplaces you added), each with its signals and scan verdict. Public.
 */
export async function GET(req: Request) {
  const u = new URL(req.url);
  const user = await currentUser(req).catch(() => null);
  try {
    const db = storeDb();
    const rows = await db.search({
      q: u.searchParams.get("q") ?? undefined,
      category: u.searchParams.get("category") ?? undefined,
      marketplace: u.searchParams.get("marketplace") ?? undefined,
      owner: user ? storeOwner(user) : null,
      limit: Number(u.searchParams.get("limit")) || 200,
    });
    const names = new Map<string, number>();
    for (const r of rows) names.set(r.name, (names.get(r.name) ?? 0) + 1);
    const data = rows.map((p) => publicPlugin(p, siteUrl(), { unique: names.get(p.name) === 1 }));
    return json(
      { object: "list", count: data.length, categories: await db.categories(), data },
      200,
      { "access-control-allow-origin": "*", "cache-control": user ? "no-store" : "public, max-age=60" },
    );
  } catch (e) {
    return json({ error: { message: e instanceof Error ? e.message : String(e), code: 500 } }, 500);
  }
}
