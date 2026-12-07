import { apiPreflight, withApiCors } from "@/lib/chat/api-cors";
import { currentUser, json, rateLimit, sameOrigin } from "@/lib/chat/server";
import { healthyRelays, siteKey } from "@/lib/rtc/relays";
import { clampTtl, iceServersFor, load, mintTurnCredential, pickRelays, relaySecret, validAccount } from "@/lib/rtc/turn";
import { createHash } from "node:crypto";

export const dynamic = "force-dynamic";

/** Credential mints per account per hour. */
const PER_HOUR = 240;

/** A session, a full API key, or an OAuth key with "call" (or "inference", which Pit Call already holds). */
const caller = async (req: Request) => (await currentUser(req, { scope: "call" })) ?? (await currentUser(req, { scope: "inference" }));

/** The account as a TURN username carries it: the id when it fits, else a stable hash of it. */
function turnAccount(id: string): string {
  return validAccount(id) ? id : `h${createHash("sha256").update(id).digest("hex").slice(0, 40)}`;
}

/**
 * POST (or GET) /api/v1/rtc/credentials {ttl?, region?, limit?}: short-lived
 * TURN credentials for healthy c0mpute relays near the caller (DIP 0051).
 * Each relay has its own secret, so each `ice_servers` TURN entry carries its
 * own `credential`; pass the whole list to `new RTCPeerConnection({ iceServers })`.
 * `ttl` is seconds (60 to 3600, default 600). `region` prefers relays that
 * advertise it. No relay up: an empty list (call direct, or retry).
 */
async function issue(req: Request, params: { ttl?: unknown; region?: unknown; limit?: unknown }) {
  const user = await caller(req);
  if (!user) {
    return json(
      { error: { code: "unauthorized", message: "Send Authorization: Bearer <token>: a c0mpute.com OAuth token with the call scope, or an API key." } },
      401,
      { "www-authenticate": 'Bearer realm="c0mpute", scope="call"' },
    );
  }
  if (!sameOrigin(req)) return json({ error: { code: "forbidden", message: "cross-site request" } }, 403);
  const rl = rateLimit(`rtc:${user.id}`, PER_HOUR);
  if (!rl.ok) return json({ error: { code: "rate_limited", message: "slow down" } }, 429, { "retry-after": String(rl.retryAfter) });
  const site = siteKey();
  if (!site) return json({ error: { code: "not_configured", message: "call relays are not configured on this deployment" } }, 503);
  const ttl = clampTtl(params.ttl);
  const region = typeof params.region === "string" ? params.region.slice(0, 32) : null;
  const limit = Number(params.limit) > 0 ? Number(params.limit) : 2;
  const now = Math.floor(Date.now() / 1000);
  const account = turnAccount(user.id);
  const relays = pickRelays(await healthyRelays(), { region, limit });
  const out = relays.map((r) => {
    const cred = mintTurnCredential(relaySecret(site, r.key, r.gen), account, now, ttl);
    return { relay: r, cred };
  });
  return json(
    {
      ice_servers: out.flatMap(({ relay, cred }) => iceServersFor(relay, cred)),
      relays: out.map(({ relay, cred }) => ({
        node: relay.node,
        host: relay.host,
        port: relay.port,
        ...(relay.tls_port ? { tls_port: relay.tls_port } : {}),
        ...(relay.region ? { region: relay.region } : {}),
        load: Math.round(load(relay) * 100) / 100,
        username: cred.username,
        credential: cred.credential,
      })),
      ttl,
      expires_at: now + ttl,
      ...(out.length === 0 ? { note: "no healthy relay right now: try a direct connection, or ask again shortly" } : {}),
    },
    200,
    { "cache-control": "no-store" },
  );
}

export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  return withApiCors(await issue(req, body && typeof body === "object" ? body : {}));
}

export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  return withApiCors(await issue(req, { ttl: q.get("ttl") ?? undefined, region: q.get("region") ?? undefined, limit: q.get("limit") ?? undefined }));
}

export function OPTIONS() {
  return apiPreflight();
}
