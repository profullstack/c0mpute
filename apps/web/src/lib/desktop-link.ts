/**
 * c0mpute desktop share links: https://c0mpute.com/desktop#d=<base64url JSON>.
 * The fragment never reaches a server. The shape is written by the Rust CLI
 * (node/crates/c0mpute-core/src/desktop.rs, Rental::share_link).
 */

export type SavedDesktop = {
  /** Rental id, rent_... (DIP 0038). */
  id: string;
  /** Worker peer id. */
  w: string;
  /** Access token, 64 hex. */
  a: string;
  /** VNC password (a rented Mac: the macOS password). */
  p: string;
  /** A rented Mac's macOS user (Apple Remote Desktop auth needs user + password). */
  u?: string;
  /** Expiry, unix seconds. */
  e: number;
  /** Screen size WxH. */
  r: string;
  /** Optional label the user gave it. */
  name?: string;
};

export const DEFAULT_GATEWAY = "https://gateway.c0mpute.com";
export const STORE_KEY = "c0mpute.desktops.v1";
export const GATEWAY_KEY = "c0mpute.desktop.gateway";

function b64urlDecode(s: string): string {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4);
  const bin = atob(b64);
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

export function b64urlEncode(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const HEX64 = /^[0-9a-f]{64}$/;

/** Validate one decoded payload. */
export function asDesktop(v: unknown): SavedDesktop | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (o.v !== undefined && o.v !== 1) return null;
  const { id, w, a, p, e, r, u } = o;
  if (typeof id !== "string" || !/^rent_[A-Za-z0-9_-]{6,34}$/.test(id)) return null;
  if (typeof w !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{30,80}$/.test(w)) return null;
  if (typeof a !== "string" || !HEX64.test(a)) return null;
  if (typeof p !== "string" || p.length < 1 || p.length > 64) return null;
  if (u !== undefined && (typeof u !== "string" || !/^[a-z_][a-z0-9_-]{0,31}$/.test(u))) return null;
  if (typeof e !== "number" || !Number.isFinite(e)) return null;
  const res = typeof r === "string" && /^\d{3,4}x\d{3,4}$/.test(r) ? r : "1280x800";
  return { id, w, a, p, e, r: res, ...(typeof u === "string" ? { u } : {}) };
}

/** Parse a share link, a bare fragment ("#d=..." or "d=...") or the base64 itself. */
export function parseLink(input: string): SavedDesktop | null {
  const t = input.trim();
  if (!t) return null;
  const hash = t.includes("#") ? t.slice(t.indexOf("#") + 1) : t;
  const enc = hash.startsWith("d=") ? hash.slice(2) : hash;
  try {
    return asDesktop(JSON.parse(b64urlDecode(enc.split("&")[0])));
  } catch {
    return null;
  }
}

export function shareLink(d: SavedDesktop, base = "https://c0mpute.com/desktop"): string {
  const { id, w, a, p, e, r, u } = d;
  return `${base}#d=${b64urlEncode(JSON.stringify({ v: 1, id, w, a, p, e, r, ...(u ? { u } : {}) }))}`;
}

/** Add or replace by id; newest first; drop ones that ended over a week ago. */
export function upsert(list: SavedDesktop[], d: SavedDesktop, nowSecs: number): SavedDesktop[] {
  const rest = list.filter((x) => x.id !== d.id && x.e > nowSecs - 7 * 86_400);
  const prev = list.find((x) => x.id === d.id);
  return [{ ...d, name: d.name ?? prev?.name }, ...rest];
}

export function timeLeft(expiresAt: number, nowSecs: number): string {
  const s = Math.floor(expiresAt - nowSecs);
  if (s <= 0) return "ended";
  const d = Math.floor(s / 86_400);
  const h = Math.floor((s % 86_400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return d > 0 ? `${d}d ${h}h left` : h > 0 ? `${h}h ${m}m left` : `${m}m left`;
}

/** wss URL of a gateway's desktop bridge. */
export function bridgeUrl(gateway: string): string {
  const u = new URL(gateway.trim() || DEFAULT_GATEWAY);
  u.protocol = u.protocol === "http:" ? "ws:" : "wss:";
  u.pathname = "/desktop/v1/ws";
  u.search = "";
  u.hash = "";
  return u.toString();
}

/** The first text message on the bridge WebSocket. */
export function bridgeHello(d: SavedDesktop): string {
  return JSON.stringify({ v: 1, w: d.w, id: d.id, token: d.a });
}
