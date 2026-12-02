import { json } from "@/lib/chat/server";
import { refreshSignals } from "@/lib/store/ingest";
import { githubDeps, isStoreAdmin, scanDeps, storeDb } from "@/lib/store/server";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/** POST /api/v1/store/admin/refresh: re-check stars/forks/contributors and mark plugins whose upstream moved for a re-scan. */
export async function POST(req: Request) {
  if (!isStoreAdmin(req)) return json({ error: { message: "store admins only", code: 401 } }, 401);
  const log: string[] = [];
  const db = storeDb();
  const r = await refreshSignals({ db, github: githubDeps(), scan: scanDeps() }, { onProgress: (l) => log.push(l) });
  return json({ ok: true, ...r, pending: (await db.pendingRescans()).map((p) => ({ id: p.id, pinned: p.commit_sha, upstream: p.upstream_sha })), log });
}
