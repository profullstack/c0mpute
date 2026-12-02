// Rent-a-desktop over the c0mpute network (DIP 0038 + c0mpute-core desktop.rs).
//
// A rented desktop's VNC is on its host's loopback only. The renter reaches it
// over a libp2p stream to the host (`c0mpute rent connect`) or, in a browser,
// through a gateway's WebSocket bridge from the c0mpute.com/desktop app.
//
// The access token is derived, not stored: sha256("c0mpute-desktop-access:" +
// rental id + ":" + VNC password), hex. The host holds the id and password, so
// it checks tokens without another field in the signed poll; keep this in step
// with `access_token` in node/crates/c0mpute-core/src/desktop.rs.

import { createHash } from "node:crypto";

export const DESKTOP_APP_URL = "https://c0mpute.com/desktop";
export const DESKTOP_RESOLUTION = "1280x800";

export function accessToken(rentalId: string, password: string): string {
  return createHash("sha256").update(`c0mpute-desktop-access:${rentalId}:${password}`).digest("hex");
}

/**
 * The c0mpute.com/desktop link: everything after `#` stays in the browser.
 * `user` is set for a rented Mac (DIP 0044): macOS Screen Sharing signs in
 * with a user and password (Apple Remote Desktop auth, which noVNC speaks).
 */
export function desktopLink(p: { id: string; host: string; password: string; expiresAt: string; user?: string }, base = DESKTOP_APP_URL): string {
  const payload = {
    v: 1,
    id: p.id,
    w: p.host,
    a: accessToken(p.id, p.password),
    p: p.password,
    e: Math.floor(Date.parse(p.expiresAt) / 1000),
    r: DESKTOP_RESOLUTION,
    ...(p.user ? { u: p.user } : {}),
  };
  return `${base}#d=${Buffer.from(JSON.stringify(payload)).toString("base64url")}`;
}
