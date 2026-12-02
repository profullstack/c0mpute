import { json } from "@/lib/chat/server";
import { ingestMarketplace, IngestError, parseMarketplaceInput } from "@/lib/store/ingest";
import { githubDeps, isStoreAdmin, scanDeps, storeDb } from "@/lib/store/server";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * POST /api/v1/store/admin/ingest (Authorization: Bearer C0MPUTE_STORE_ADMIN_KEY)
 * {"source": "owner/repo", "plugins": ["name"]?, "sha": "<40 hex>"?, "trusted": "vetted" | "first-party",
 *  "extra": [{"name", "path", "category"?}]? (plugins the manifest does not name, by folder)}
 * Fetch at the pinned commit, scan on our side, list. Our scan result wins.
 */
export async function POST(req: Request) {
  if (!isStoreAdmin(req)) return json({ error: { message: "store admins only", code: 401 } }, 401);
  const b = (await req.json().catch(() => null)) as { source?: unknown; plugins?: unknown; sha?: unknown; trusted?: unknown; extra?: unknown; signals?: Record<string, unknown> } | null;
  const input = parseMarketplaceInput(typeof b?.source === "string" ? b.source : "");
  if (!input) return json({ error: { message: "source: owner/repo, a GitHub URL or a marketplace.json URL", code: 400 } }, 400);
  const trusted = b?.trusted === "first-party" ? "first-party" : b?.trusted === "user" ? "user" : "vetted";
  const only = Array.isArray(b?.plugins) ? b!.plugins.filter((x): x is string => typeof x === "string").map((x) => x.toLowerCase()) : undefined;
  const sha = typeof b?.sha === "string" && /^[0-9a-f]{40}$/.test(b.sha) ? b.sha : undefined;
  const extra = Array.isArray(b?.extra)
    ? (b!.extra as Record<string, unknown>[])
        .filter((x) => x && typeof x.name === "string" && typeof x.path === "string")
        .map((x) => ({ name: String(x.name), path: String(x.path), ...(typeof x.category === "string" ? { category: x.category } : {}) }))
    : undefined;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : null);
  const sg = b?.signals && typeof b.signals === "object" ? b.signals : null;
  const signals = sg
    ? { stars: n(sg.stars), forks: n(sg.forks), contributors: n(sg.contributors), last_commit: typeof sg.last_commit === "string" ? sg.last_commit.slice(0, 40) : null, license: typeof sg.license === "string" ? sg.license.slice(0, 60) : null }
    : undefined;
  const log: string[] = [];
  try {
    const db = storeDb();
    const r = await ingestMarketplace(input, { trusted, addedBy: "admin", only: only?.length ? only : undefined, sha, extra, signals, maxPlugins: 200, onProgress: (l) => log.push(l) }, { db, github: githubDeps(), scan: scanDeps() });
    // Re-ingesting a user marketplace as vetted/first-party raises its trust.
    if (trusted !== "user") await db.setTrust(r.marketplace, trusted);
    return json({ ok: true, result: r, log });
  } catch (e) {
    const status = e instanceof IngestError ? e.status : 500;
    return json({ ok: false, error: { message: e instanceof Error ? e.message : String(e), code: status }, log }, status);
  }
}
