// TURN credentials for c0mpute relays (DIP 0053, the `rtc-relay` node role).
//
// No relay ever sends its secret to this site. Each relay node holds an X25519
// key and advertises the public half in its capability ad; this site holds
// one X25519 key (RTC_RELAY_SITE_KEY) whose public half every relay pinned
// when its operator ran `c0mpute rtc-relay on`. Both ends compute
//   secret = hex(HKDF-SHA256(X25519(node, site), salt "c0mpute-rtc-relay-v1",
//                info "turn-secret|<node pub hex>|<site pub hex>|<generation>"))
// and coturn on the relay uses it as `static-auth-secret`. This site then
// mints standard TURN REST credentials:
//   username = "<expiry unix seconds>:<account>"
//   password = base64(HMAC-SHA1(secret, username))
// Pure functions only (no "server-only"), so tests and jobs can import them.
import { createHmac, createPrivateKey, createPublicKey, diffieHellman, hkdfSync, timingSafeEqual } from "node:crypto";

const X25519_SPKI = Buffer.from("302a300506032b656e032100", "hex");
const X25519_PKCS8 = Buffer.from("302e020100300506032b656e04220420", "hex");
const SALT = Buffer.from("c0mpute-rtc-relay-v1");

export const DEFAULT_TTL_SECS = 600;
export const MAX_TTL_SECS = 3600;
export const MIN_TTL_SECS = 60;

const HEX64 = /^[0-9a-f]{64}$/;

/** 32 bytes from 64 hex characters or 43 base64url characters, else null. */
export function parseKey(raw: string | null | undefined): Buffer | null {
  const s = (raw ?? "").trim();
  if (HEX64.test(s.toLowerCase())) return Buffer.from(s.toLowerCase(), "hex");
  if (/^[A-Za-z0-9_-]{43}=?$/.test(s)) {
    const b = Buffer.from(s, "base64url");
    return b.length === 32 ? b : null;
  }
  return null;
}

function privateKey(raw: Buffer) {
  return createPrivateKey({ key: Buffer.concat([X25519_PKCS8, raw]), format: "der", type: "pkcs8" });
}

/** The site's public key (64 hex) for its private key. */
export function publicHex(secret: Buffer): string {
  const der = createPublicKey(privateKey(secret)).export({ format: "der", type: "spki" }) as Buffer;
  return der.subarray(der.length - 32).toString("hex");
}

/** The relay's TURN secret, derived here from the relay's advertised public key. */
export function relaySecret(siteSecret: Buffer, nodePubHex: string, generation: number): string {
  const nodePub = Buffer.from(nodePubHex.toLowerCase(), "hex");
  if (nodePub.length !== 32) throw new Error("relay key must be 32 bytes");
  const shared = diffieHellman({
    privateKey: privateKey(siteSecret),
    publicKey: createPublicKey({ key: Buffer.concat([X25519_SPKI, nodePub]), format: "der", type: "spki" }),
  });
  const info = `turn-secret|${nodePub.toString("hex")}|${publicHex(siteSecret)}|${generation}`;
  return Buffer.from(hkdfSync("sha256", shared, SALT, Buffer.from(info), 32)).toString("hex");
}

/** An account id fit for a TURN username: 1-64 of [A-Za-z0-9_.-]. */
export const validAccount = (a: string) => /^[A-Za-z0-9_.-]{1,64}$/.test(a);

export interface TurnCredential {
  username: string;
  credential: string;
  expires_at: number;
  ttl: number;
}

export function clampTtl(ttl: unknown): number {
  const n = Math.floor(Number(ttl));
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_TTL_SECS;
  return Math.min(MAX_TTL_SECS, Math.max(MIN_TTL_SECS, n));
}

/** A TURN REST credential: `<expiry>:<account>` and base64(HMAC-SHA1(secret, username)). */
export function mintTurnCredential(secret: string, account: string, nowSec: number, ttlSec: number = DEFAULT_TTL_SECS): TurnCredential {
  if (!validAccount(account)) throw new Error("account must be 1-64 of [A-Za-z0-9_.-]");
  const ttl = clampTtl(ttlSec);
  const expires_at = Math.floor(nowSec) + ttl;
  const username = `${expires_at}:${account}`;
  return { username, credential: createHmac("sha1", secret).update(username).digest("base64"), expires_at, ttl };
}

/** What coturn checks: the password matches and the expiry has not passed. The account, or null. */
export function verifyTurnCredential(secret: string, username: string, credential: string, nowSec: number): string | null {
  const i = username.indexOf(":");
  if (i <= 0) return null;
  const exp = Number(username.slice(0, i));
  const account = username.slice(i + 1);
  if (!Number.isInteger(exp) || !validAccount(account)) return null;
  const want = Buffer.from(createHmac("sha1", secret).update(username).digest("base64"));
  const got = Buffer.from(credential);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  return exp > nowSec ? account : null;
}

/** How an account appears in the relay's receipts: only holders of the secret can link it. */
export function accountTag(secret: string, account: string): string {
  return createHmac("sha256", secret).update(`acct|${account}`).digest("hex").slice(0, 32);
}

/** One relay as the status aggregators list it (`rtc_relay` on a /nodes row). */
export interface RelayOffer {
  node: string;
  host: string;
  port: number;
  tls_port?: number;
  key: string;
  gen: number;
  realm?: string;
  region?: string;
  allocations: number;
  max_allocations: number;
  bps: number;
  capacity_bps: number;
}

const HOST = /^(?:[a-z0-9-]{1,63}\.)+[a-z0-9-]{1,63}$|^[0-9.]+$|^[0-9a-f:]+$/;

/** A relay offer from an aggregator row, re-checked, or null. */
export function parseRelayOffer(node: string, raw: unknown): RelayOffer | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const host = typeof r.host === "string" ? r.host.toLowerCase() : "";
  const key = typeof r.key === "string" ? r.key.toLowerCase() : "";
  const port = Number(r.port);
  const num = (v: unknown) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Math.floor(Number(v)) : 0);
  if (!HOST.test(host) || host.length > 253 || !HEX64.test(key) || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  const tls = Number(r.tls_port);
  return {
    node,
    host,
    port,
    ...(Number.isInteger(tls) && tls > 0 && tls <= 65535 ? { tls_port: tls } : {}),
    key,
    gen: Math.min(num(r.gen) || 1, 0xffffffff),
    ...(typeof r.realm === "string" && r.realm ? { realm: r.realm } : {}),
    ...(typeof r.region === "string" && r.region ? { region: r.region.toLowerCase() } : {}),
    allocations: num(r.allocations),
    max_allocations: num(r.max_allocations),
    bps: num(r.bps),
    capacity_bps: num(r.capacity_bps),
  };
}

/** How full a relay is, 0..1+: the worse of allocations and bandwidth. */
export function load(o: RelayOffer): number {
  const a = o.max_allocations > 0 ? o.allocations / o.max_allocations : 1;
  const b = o.capacity_bps > 0 ? o.bps / o.capacity_bps : 0;
  return Math.max(a, b);
}

/**
 * The relays to hand a caller: not full (under 90% of allocations and
 * bandwidth), in the caller's region first when one is asked for, then the
 * least loaded. Relays are only listed by aggregators while healthy.
 */
export function pickRelays(offers: RelayOffer[], opts: { region?: string | null; limit?: number } = {}): RelayOffer[] {
  const region = opts.region?.toLowerCase().trim() || null;
  const limit = Math.max(1, Math.min(4, opts.limit ?? 2));
  return offers
    .filter((o) => load(o) < 0.9)
    .sort((x, y) => {
      if (region) {
        const rx = x.region === region ? 0 : 1;
        const ry = y.region === region ? 0 : 1;
        if (rx !== ry) return rx - ry;
      }
      return load(x) - load(y) || x.node.localeCompare(y.node);
    })
    .slice(0, limit);
}

const hostPort = (host: string, port: number) => (host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`);

export interface IceServer {
  urls: string[];
  username?: string;
  credential?: string;
}

/** RTCPeerConnection `iceServers` entries for one relay and one credential. */
export function iceServersFor(o: RelayOffer, cred: TurnCredential): IceServer[] {
  const hp = hostPort(o.host, o.port);
  const turn = [`turn:${hp}?transport=udp`, `turn:${hp}?transport=tcp`];
  if (o.tls_port) turn.push(`turns:${hostPort(o.host, o.tls_port)}?transport=tcp`);
  return [{ urls: [`stun:${hp}`] }, { urls: turn, username: cred.username, credential: cred.credential }];
}
