// Distributed browsing (DIP 0041): remote browser sessions on c0mpute nodes.
//
// A session is a rental of kind "browser": TronBrowser's headless image on a
// rent host, its Chrome DevTools Protocol endpoint on the host's loopback only.
// It is reached over the c0mpute network: the c0mpute.com/browse viewer goes
// through a gateway's WebSocket bridge (/browse/v1/ws), agents use
// `c0mpute rent cdp` (a local CDP endpoint) or the MCP browser_* tools.
//
// Tokens are derived, not stored, from the rental id and its secret (the
// `password` column): sha256("c0mpute-browse-control:" + id + ":" + secret)
// drives the browser, "...-view:..." only watches it (the host refuses every
// other CDP method). Keep in step with node/crates/c0mpute-core/src/browse.rs.

import { createHash } from "node:crypto";

export const BROWSE_APP_URL = "https://c0mpute.com/browse";
export const BROWSE_GATEWAY = "https://gateway.c0mpute.com";

function token(kind: "control" | "view", id: string, secret: string): string {
  return createHash("sha256").update(`c0mpute-browse-${kind}:${id}:${secret}`).digest("hex");
}

export const controlToken = (id: string, secret: string) => token("control", id, secret);
export const viewToken = (id: string, secret: string) => token("view", id, secret);

/** The c0mpute.com/browse link: everything after `#` stays in the browser. */
export function browseLink(p: { id: string; host: string; secret: string; expiresAt: string; mode: "control" | "view" }, base = BROWSE_APP_URL): string {
  const payload: Record<string, unknown> = { v: 1, id: p.id, w: p.host, e: Math.floor(Date.parse(p.expiresAt) / 1000), m: p.mode };
  if (p.mode === "control") {
    payload.a = controlToken(p.id, p.secret);
    payload.vt = viewToken(p.id, p.secret);
  } else {
    payload.a = viewToken(p.id, p.secret);
  }
  return `${base}#b=${Buffer.from(JSON.stringify(payload)).toString("base64url")}`;
}
