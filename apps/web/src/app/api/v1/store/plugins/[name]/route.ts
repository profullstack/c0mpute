import { currentUser, json, siteUrl } from "@/lib/chat/server";
import { publicPlugin } from "@/lib/store/api";
import { storeDb, storeOwner } from "@/lib/store/server";

export const dynamic = "force-dynamic";

/** GET /api/v1/store/plugins/<name>?m=<marketplace>: one listing with its full scan report. Public. */
export async function GET(req: Request, { params }: { params: Promise<{ name: string }> }) {
  const { name } = await params;
  const m = new URL(req.url).searchParams.get("m") ?? undefined;
  const user = await currentUser(req).catch(() => null);
  try {
    const db = storeDb();
    const rows = await db.pluginsNamed(decodeURIComponent(name).toLowerCase(), user ? storeOwner(user) : null, m);
    if (!rows.length) return json({ error: { message: `no plugin ${name} in the store`, code: 404 } }, 404, { "access-control-allow-origin": "*" });
    const [p, ...others] = rows;
    return json(
      { plugin: publicPlugin(p, siteUrl(), { full: true, unique: others.length === 0 }), installs: await db.installCount(p.id), also_in: others.map((o) => o.marketplace) },
      200,
      { "access-control-allow-origin": "*", "cache-control": "no-store" },
    );
  } catch (e) {
    return json({ error: { message: e instanceof Error ? e.message : String(e), code: 500 } }, 500);
  }
}
