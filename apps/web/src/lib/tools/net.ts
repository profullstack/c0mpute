// Outbound HTTP for c0mpute tools, with an SSRF guard.
//
// Every request a tool makes leaves from inside our network, so a URL a
// person or a model chose must never reach anything private: https only (a
// caller-chosen http:// target is refused), no credentials in the URL, no
// internal-looking hostnames, and every address the name resolves to must be
// public (loopback, RFC 1918, link-local, CGNAT, metadata, ULA, NAT64 and
// mapped forms refused; lib/chat/plugin-net.ts has the ranges). Redirects are
// followed by hand, at most 3, each hop checked again; with `allowOrigin` set
// (http.request through a connection) a redirect off that origin is refused,
// so a stored credential never follows it. Bodies are capped.

import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { isBlockedAddress, isPublicHostname } from "../chat/plugin-net";

export class ToolNetError extends Error {
  constructor(
    message: string,
    public status = 400,
  ) {
    super(message);
  }
}

export type Lookup = (host: string) => Promise<string[]>;
export const systemLookup: Lookup = async (host) => (await dnsLookup(host, { all: true, verbatim: true })).map((a) => a.address);

/** Parse and check a URL's shape (no DNS). */
export function checkUrl(raw: string, opts: { allowHttp?: boolean } = {}): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ToolNetError("not a URL");
  }
  if (u.protocol !== "https:" && !(opts.allowHttp && u.protocol === "http:")) throw new ToolNetError(`${u.protocol}// is refused: https only`);
  if (u.username || u.password) throw new ToolNetError("no credentials in URLs");
  u.hash = "";
  const host = u.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!isPublicHostname(host)) throw new ToolNetError(`${host} is not a public host`);
  return u;
}

/** Resolve the host and refuse unless every address is public. */
export async function assertPublic(u: URL, lookup: Lookup = systemLookup): Promise<void> {
  const host = u.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (isIP(host)) {
    if (isBlockedAddress(host)) throw new ToolNetError(`${host} is not a public address`);
    return;
  }
  let addrs: string[];
  try {
    addrs = await lookup(host);
  } catch {
    throw new ToolNetError(`${host} does not resolve`, 502);
  }
  if (!addrs.length) throw new ToolNetError(`${host} does not resolve`, 502);
  const bad = addrs.find((a) => isBlockedAddress(a));
  if (bad) throw new ToolNetError(`${host} resolves to a non-public address`);
}

export type SafeResponse = { status: number; headers: Headers; text: string; bytes: Uint8Array; truncated: boolean; url: string };

export type SafeFetchOpts = {
  /** Only this origin may be reached (a redirect elsewhere is refused). */
  allowOrigin?: string;
  /** Only URLs under this prefix may be reached (http.request). */
  allowPrefix?: string;
  allowHttp?: boolean;
  maxBytes?: number;
  timeoutMs?: number;
  maxRedirects?: number;
  lookup?: Lookup;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  /** Skip the guard for our own fixed, known API hosts (still https). */
  trusted?: boolean;
};

const UA = "c0mpute-tools/1 (+https://c0mpute.com/tools)";

async function readCapped(res: Response, max: number): Promise<{ text: string; bytes: Uint8Array; truncated: boolean }> {
  if (!res.body) return { text: "", bytes: new Uint8Array(0), truncated: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (n + value.length > max) {
      chunks.push(value.subarray(0, max - n));
      n = max;
      truncated = true;
      await reader.cancel().catch(() => {});
      break;
    }
    chunks.push(value);
    n += value.length;
  }
  const buf = new Uint8Array(n);
  let off = 0;
  for (const c of chunks) {
    buf.set(c, off);
    off += c.length;
  }
  return { text: new TextDecoder().decode(buf), bytes: buf, truncated };
}

export async function safeFetch(raw: string, init: RequestInit = {}, o: SafeFetchOpts = {}): Promise<SafeResponse> {
  const f = o.fetch ?? fetch;
  const max = o.maxBytes ?? 512 * 1024;
  const timeout = AbortSignal.timeout(o.timeoutMs ?? 20_000);
  const signal = o.signal ? AbortSignal.any([o.signal, timeout]) : timeout;
  let url = checkUrl(raw, { allowHttp: o.allowHttp });
  let method = (init.method ?? "GET").toUpperCase();
  let body = init.body;
  const headers = new Headers(init.headers);
  if (!headers.has("user-agent")) headers.set("user-agent", UA);
  for (let hop = 0; ; hop++) {
    if (o.allowOrigin && url.origin !== o.allowOrigin) throw new ToolNetError(`${url.origin} is outside this connection (${o.allowOrigin})`, 403);
    if (o.allowPrefix && !url.href.startsWith(o.allowPrefix)) throw new ToolNetError(`${url.href} is outside this connection's API base`, 403);
    if (!o.trusted) await assertPublic(url, o.lookup);
    let res: Response;
    try {
      res = await f(url.href, { method, headers, body, redirect: "manual", signal });
    } catch (e) {
      if (signal.aborted) throw new ToolNetError(`${url.host} did not answer in time`, 504);
      throw new ToolNetError(`${url.host} could not be reached: ${e instanceof Error ? e.message : e}`, 502);
    }
    const loc = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && loc) {
      await res.body?.cancel().catch(() => {});
      if (hop >= (o.maxRedirects ?? 3)) throw new ToolNetError("too many redirects", 502);
      const next = checkUrl(new URL(loc, url).href, { allowHttp: o.allowHttp });
      // A credential never follows a redirect to another origin.
      if (next.origin !== url.origin) {
        headers.delete("authorization");
        headers.delete("cookie");
      }
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === "POST")) {
        method = "GET";
        body = undefined;
        headers.delete("content-type");
      }
      url = next;
      continue;
    }
    const { text, bytes, truncated } = await readCapped(res, max);
    return { status: res.status, headers: res.headers, text, bytes, truncated, url: url.href };
  }
}
