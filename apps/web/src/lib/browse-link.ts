/**
 * c0mpute.com/browse links: https://c0mpute.com/browse#b=<base64url JSON>.
 * The fragment never reaches a server. Written by c0mpute.com
 * (lib/rentals/browser.ts) and the Rust node (c0mpute-core browse.rs).
 */

export type BrowseSession = {
  /** Rental id, rent_... (DIP 0041). */
  id: string;
  /** Host peer id. */
  w: string;
  /** The token this link carries (64 hex): control or view. */
  a: string;
  /** "control" drives the browser; "view" only watches. */
  m: "control" | "view";
  /** Control links also carry the view token, to share a watch-only link. */
  vt?: string;
  /** Expiry of the paid time when the link was made, unix seconds (it can run longer). */
  e: number;
};

export const BROWSE_STORE_NAME = "c0mpute.browse.v1";
export const BROWSE_GATEWAY_PREF = "c0mpute.browse.gateway";
export const DEFAULT_BROWSE_GATEWAY = "https://gateway.c0mpute.com";

const HEX64 = /^[0-9a-f]{64}$/;

function b64urlDecode(s: string): string {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4);
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function b64urlEncode(s: string): string {
  let bin = "";
  for (const b of new TextEncoder().encode(s)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function asSession(v: unknown): BrowseSession | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (o.v !== undefined && o.v !== 1) return null;
  const { id, w, a, m, vt, e } = o;
  if (typeof id !== "string" || !/^rent_[A-Za-z0-9_-]{6,34}$/.test(id)) return null;
  if (typeof w !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{30,80}$/.test(w)) return null;
  if (typeof a !== "string" || !HEX64.test(a)) return null;
  if (m !== "control" && m !== "view") return null;
  if (typeof e !== "number" || !Number.isFinite(e)) return null;
  const out: BrowseSession = { id, w, a, m, e };
  if (m === "control" && typeof vt === "string" && HEX64.test(vt)) out.vt = vt;
  return out;
}

/** Parse a full link, a fragment ("#b=..." / "b=...") or the bare base64. */
export function parseBrowseLink(input: string): BrowseSession | null {
  const s = input.trim();
  const m = /[#&?]?b=([A-Za-z0-9_-]+)/.exec(s);
  const raw = m ? m[1]! : /^[A-Za-z0-9_-]+$/.test(s) ? s : null;
  if (!raw) return null;
  try {
    return asSession(JSON.parse(b64urlDecode(raw)));
  } catch {
    return null;
  }
}

/** The watch-only link a control link can share. */
export function viewLinkFor(s: BrowseSession, base = "https://c0mpute.com/browse"): string | null {
  if (!s.vt) return s.m === "view" ? `${base}#b=${b64urlEncode(JSON.stringify({ v: 1, id: s.id, w: s.w, a: s.a, m: "view", e: s.e }))}` : null;
  return `${base}#b=${b64urlEncode(JSON.stringify({ v: 1, id: s.id, w: s.w, a: s.vt, m: "view", e: s.e }))}`;
}

export function bridgeWsUrl(gateway: string): string {
  const u = new URL(gateway);
  u.protocol = u.protocol === "http:" ? "ws:" : "wss:";
  u.pathname = "/browse/v1/ws";
  u.search = "";
  u.hash = "";
  return u.toString();
}

/** CDP modifiers bit field from a keyboard or mouse event. */
export function modifiers(e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): number {
  return (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
}

/**
 * Map a point on the displayed frame to page CSS pixels. The frame is drawn
 * with object-fit: contain, so letterboxing is taken out.
 */
export function toPage(
  px: number,
  py: number,
  box: { width: number; height: number },
  frame: { width: number; height: number },
  meta: { deviceWidth: number; deviceHeight: number },
): { x: number; y: number } | null {
  if (!box.width || !box.height || !frame.width || !frame.height) return null;
  const scale = Math.min(box.width / frame.width, box.height / frame.height);
  const ox = (box.width - frame.width * scale) / 2;
  const oy = (box.height - frame.height * scale) / 2;
  const fx = (px - ox) / scale;
  const fy = (py - oy) / scale;
  if (fx < 0 || fy < 0 || fx > frame.width || fy > frame.height) return null;
  return { x: (fx * meta.deviceWidth) / frame.width, y: (fy * meta.deviceHeight) / frame.height };
}

/** What the URL bar sends: a URL as typed, a bare host as https, anything else as a pit.world search. */
export function urlFromBar(input: string): string | null {
  const s = input.trim();
  if (!s) return null;
  if (/^(https?:\/\/|about:)/i.test(s)) return s;
  if (/^[^\s/]+\.[^\s]{2,}(\/.*)?$/.test(s)) return `https://${s}`;
  return `https://pit.world/search?q=${encodeURIComponent(s)}`;
}
