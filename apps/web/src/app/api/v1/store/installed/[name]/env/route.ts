import { currentUser, json, rateLimit, sameOrigin, unauthorized } from "@/lib/chat/server";
import { storeDb, storeOwner } from "@/lib/store/server";

export const dynamic = "force-dynamic";

const KEY = /^[A-Z_][A-Z0-9_]{0,63}$/;

/** GET /api/v1/store/installed/<name>/env: which env vars are set for this plugin (names only, never values). */
export async function GET(req: Request, { params }: { params: Promise<{ name: string }> }) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  const { name } = await params;
  const db = storeDb();
  const owner = storeOwner(user);
  const i = await db.install(owner, name);
  if (!i) return json({ error: { message: `${name} is not installed`, code: 404 } }, 404);
  return json({ name, required: i.requires.env, optional: i.requires.optional_env, set: await db.envKeys(owner, name) });
}

/**
 * PUT /api/v1/store/installed/<name>/env {"env": {"KEY": "value" | null}}:
 * set (or with null, remove) env vars for ONE installed plugin. Stored sealed
 * (AES-256-GCM) and injected only into that plugin's own runs.
 */
export async function PUT(req: Request, { params }: { params: Promise<{ name: string }> }) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  if (user.token_kind === "oauth") return json({ error: { message: "an app key cannot change plugin secrets", code: 403 } }, 403);
  if (!sameOrigin(req)) return json({ error: { message: "cross-site request refused", code: 403 } }, 403);
  if (!rateLimit(`store-env:${user.id}`, 120).ok) return json({ error: { message: "too many changes this hour", code: 429 } }, 429);
  const { name } = await params;
  const db = storeDb();
  if (!db.keyConfigured()) return json({ error: { message: "plugin secrets are not configured on this server (C0MPUTE_CONNECTIONS_KEY)", code: 503 } }, 503);
  const owner = storeOwner(user);
  const i = await db.install(owner, name);
  if (!i) return json({ error: { message: `${name} is not installed`, code: 404 } }, 404);
  const body = (await req.json().catch(() => null)) as { env?: Record<string, unknown> } | null;
  const env = body?.env;
  if (!env || typeof env !== "object" || Array.isArray(env)) return json({ error: { message: 'body: {"env": {"KEY": "value" | null}}', code: 400 } }, 400);
  const entries = Object.entries(env);
  if (entries.length > 32) return json({ error: { message: "at most 32 variables per request", code: 400 } }, 400);
  const current = await db.envKeys(owner, name);
  if (new Set([...current, ...entries.filter(([, v]) => v !== null).map(([k]) => k)]).size > 32) return json({ error: { message: "at most 32 env vars per plugin", code: 400 } }, 400);
  for (const [k, v] of entries) {
    if (!KEY.test(k)) return json({ error: { message: `bad name ${k.slice(0, 40)}`, code: 400 } }, 400);
    if (v !== null && (typeof v !== "string" || v.length > 4096 || v.includes("\0"))) return json({ error: { message: `${k}: a string of at most 4096 characters, or null`, code: 400 } }, 400);
  }
  for (const [k, v] of entries) await db.setEnv(owner, name, k, v === null ? null : String(v));
  return json({ name, set: await db.envKeys(owner, name) });
}
