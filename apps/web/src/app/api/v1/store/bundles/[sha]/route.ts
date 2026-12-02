import { cloudSql } from "@/lib/chat/server";
import { storeDb } from "@/lib/store/server";

export const dynamic = "force-dynamic";

/**
 * GET /api/v1/store/bundles/<sha256>: a plugin's files at its pinned commit
 * (.tar.gz), for the exec host that runs a plugin script. Public plugins are
 * public source; a bundle only a blocked listing points at is never served.
 */
export async function GET(_req: Request, { params }: { params: Promise<{ sha: string }> }) {
  const { sha } = await params;
  if (!/^[0-9a-f]{64}$/.test(sha)) return new Response("not found", { status: 404 });
  const db = storeDb();
  await db.init();
  const ok =
    (await cloudSql.all(`SELECT 1 FROM store_plugins WHERE bundle_sha = ? AND verdict != 'block' LIMIT 1`, [sha])).length > 0 ||
    (await cloudSql.all(`SELECT 1 FROM store_installs WHERE bundle_sha = ? LIMIT 1`, [sha])).length > 0;
  if (!ok) return new Response("not found", { status: 404 });
  const gz = await db.bundle(sha);
  if (!gz) return new Response("not found", { status: 404 });
  return new Response(Buffer.from(gz), { headers: { "content-type": "application/gzip", "content-length": String(gz.length), "cache-control": "public, max-age=31536000, immutable" } });
}
