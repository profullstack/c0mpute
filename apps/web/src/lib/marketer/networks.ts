// Where a rented marketer posts (DIP 0039). Bluesky (handle + app password)
// and Mastodon (instance + access token) need no OAuth dance, so the marketer
// publishes to them itself, the same calls myna's adapters make
// (mynaposter packages/core/src/net/adapters). Every other network gets a
// hand-off card: the text plus a link that opens the network's composer.
//
// Pure apart from `fetch`, which the caller passes in (tests fake it).

export type Fetch = typeof fetch;

export const AUTO_NETWORKS = ["bluesky", "mastodon"] as const;
export type AutoNetwork = (typeof AUTO_NETWORKS)[number];
export const HANDOFF_NETWORKS = ["x", "linkedin", "reddit", "hackernews"] as const;
export type HandoffNetwork = (typeof HANDOFF_NETWORKS)[number];
export type Network = AutoNetwork | HandoffNetwork;

/** Most characters a post may have on each network (Bluesky counts graphemes; we count code points, which is never more). */
export const LIMITS: Record<Network, number> = { bluesky: 300, mastodon: 500, x: 280, linkedin: 1300, reddit: 300, hackernews: 80 };

export const NETWORK_LABEL: Record<Network, string> = {
  bluesky: "Bluesky",
  mastodon: "Mastodon",
  x: "X",
  linkedin: "LinkedIn",
  reddit: "Reddit",
  hackernews: "Hacker News",
};

export type BlueskyCreds = { handle: string; app_password: string };
export type MastodonCreds = { instance: string; token: string };
export type Creds = { bluesky?: BlueskyCreds; mastodon?: MastodonCreds };

export type Published = { url: string; ref: string };
export type Stats = { likes: number; reposts: number; replies: number };

const BSKY = "https://bsky.social";
const BSKY_PUBLIC = "https://public.api.bsky.app";
const TIMEOUT = 20_000;

export const HANDLE = /^(?=.{3,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
/** Bluesky app passwords look like xxxx-xxxx-xxxx-xxxx; a main password is refused on purpose. */
export const APP_PASSWORD = /^[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$/i;

/** Cut to `max` code points at a word boundary, never mid-URL. */
export function fit(text: string, max: number): string {
  const t = text.replace(/\s+\n/g, "\n").trim();
  const cps = [...t];
  if (cps.length <= max) return t;
  let cut = cps.slice(0, max - 1).join("");
  const sp = cut.lastIndexOf(" ");
  if (sp > max * 0.6) cut = cut.slice(0, sp);
  // Do not leave half a link behind.
  cut = cut.replace(/\s*https?:\/\/\S*$/, "");
  return `${cut.trimEnd()}…`;
}

/** Bluesky link facets: byte offsets (UTF-8) of every http(s) URL in the text. */
export function linkFacets(text: string) {
  const enc = new TextEncoder();
  const out: { index: { byteStart: number; byteEnd: number }; features: { $type: string; uri: string }[] }[] = [];
  for (const m of text.matchAll(/https?:\/\/[^\s<>"')\]]+[^\s<>"')\].,;:!?]/g)) {
    const start = enc.encode(text.slice(0, m.index!)).length;
    out.push({ index: { byteStart: start, byteEnd: start + enc.encode(m[0]).length }, features: [{ $type: "app.bsky.richtext.facet#link", uri: m[0] }] });
  }
  return out;
}

async function call<T>(f: Fetch, url: string, init: RequestInit): Promise<T> {
  const r = await f(url, { ...init, redirect: "error", signal: AbortSignal.timeout(TIMEOUT) });
  const text = await r.text();
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {}
  if (!r.ok) {
    const b = (body ?? {}) as { message?: string; error?: string; error_description?: string };
    throw new Error(`${new URL(url).host} answered ${r.status}: ${String(b.message ?? b.error_description ?? b.error ?? text).slice(0, 200)}`);
  }
  return body as T;
}

type Session = { accessJwt: string; did: string; handle: string };

async function bskySession(f: Fetch, c: BlueskyCreds): Promise<Session> {
  return call<Session>(f, `${BSKY}/xrpc/com.atproto.server.createSession`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ identifier: c.handle, password: c.app_password }),
  });
}

/** Check credentials once, when the marketer is set up (nothing is posted). */
export async function verify(f: Fetch, net: AutoNetwork, creds: Creds): Promise<string> {
  if (net === "bluesky") {
    const s = await bskySession(f, creds.bluesky!);
    return `@${s.handle}`;
  }
  const m = creds.mastodon!;
  const a = await call<{ acct?: string; username?: string }>(f, `${m.instance}/api/v1/accounts/verify_credentials`, { headers: { authorization: `Bearer ${m.token}` } });
  return `@${a.acct ?? a.username ?? "?"}@${new URL(m.instance).host}`;
}

/** Publish one post. `idem` makes a Mastodon retry the same status. */
export async function publish(f: Fetch, net: AutoNetwork, creds: Creds, text: string, idem: string): Promise<Published> {
  if (net === "bluesky") {
    const s = await bskySession(f, creds.bluesky!);
    const body = fit(text, LIMITS.bluesky);
    const facets = linkFacets(body);
    const r = await call<{ uri: string }>(f, `${BSKY}/xrpc/com.atproto.repo.createRecord`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${s.accessJwt}` },
      body: JSON.stringify({
        repo: s.did,
        collection: "app.bsky.feed.post",
        record: { $type: "app.bsky.feed.post", text: body, createdAt: new Date().toISOString(), langs: ["en"], ...(facets.length ? { facets } : {}) },
      }),
    });
    const rkey = r.uri.split("/").pop() ?? "";
    return { url: `https://bsky.app/profile/${s.handle}/post/${rkey}`, ref: r.uri };
  }
  const m = creds.mastodon!;
  const st = await call<{ id: string; url?: string; uri?: string }>(f, `${m.instance}/api/v1/statuses`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${m.token}`, "idempotency-key": idem },
    body: JSON.stringify({ status: fit(text, LIMITS.mastodon), visibility: "public" }),
  });
  return { url: st.url ?? st.uri ?? `${m.instance}/web/statuses/${st.id}`, ref: st.id };
}

/** Likes, reposts and replies on a post we published (public reads, no session for Bluesky). */
export async function stats(f: Fetch, net: AutoNetwork, creds: Creds, ref: string): Promise<Stats | null> {
  try {
    if (net === "bluesky") {
      const r = await call<{ posts?: { likeCount?: number; repostCount?: number; replyCount?: number; quoteCount?: number }[] }>(
        f,
        `${BSKY_PUBLIC}/xrpc/app.bsky.feed.getPosts?uris=${encodeURIComponent(ref)}`,
        { headers: { accept: "application/json" } },
      );
      const p = r.posts?.[0];
      return p ? { likes: p.likeCount ?? 0, reposts: (p.repostCount ?? 0) + (p.quoteCount ?? 0), replies: p.replyCount ?? 0 } : null;
    }
    const m = creds.mastodon;
    if (!m) return null;
    const s = await call<{ favourites_count?: number; reblogs_count?: number; replies_count?: number }>(f, `${m.instance}/api/v1/statuses/${encodeURIComponent(ref)}`, {
      headers: { authorization: `Bearer ${m.token}` },
    });
    return { likes: s.favourites_count ?? 0, reposts: s.reblogs_count ?? 0, replies: s.replies_count ?? 0 };
  } catch {
    return null;
  }
}

/** A link that opens the network's composer with the post filled in (hand-off card). */
export function handoffLink(net: HandoffNetwork, text: string, url: string, title: string): string {
  const e = encodeURIComponent;
  switch (net) {
    case "x":
      return `https://x.com/intent/post?text=${e(text)}`;
    case "linkedin":
      return `https://www.linkedin.com/feed/?shareActive=true&text=${e(text)}`;
    case "reddit":
      return `https://www.reddit.com/submit?url=${e(url)}&title=${e(title || text)}`;
    case "hackernews":
      return `https://news.ycombinator.com/submitlink?u=${e(url)}&t=${e(title || text)}`;
  }
}
