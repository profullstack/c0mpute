// Browser plugins for remote browser sessions (DIP 0041): extensions from the
// TronBrowser store (tronbrowser.dev/store) that the session's TronBrowser
// loads at start.
//
// The tron-headless image bundles MarkSyncr and CoinPay Wallet, so those are
// on unless switched off; anything else in the store is fetched by the
// container at boot (TRON_EXTENSIONS) and a bundled one is removed with
// TRON_EXTENSIONS_OFF. A person's choice is saved on their account
// (rent_prefs) and copied onto each browser session when it is created, so a
// change applies to the next session. Keep the slug rule in step with
// node/crates/c0mpute-core/src/rent.rs (valid_extension).

export const TRONBROWSER_STORE = "https://tronbrowser.dev";
/** Store slugs the image ships with, on by default. */
export const BUNDLED_EXTENSIONS = ["marksyncr", "coinpay-wallet"] as const;
/** At most this many store plugins fetched into one session. */
export const MAX_EXTENSIONS = 12;
const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;

export type ExtensionPrefs = { on: string[]; off: string[] };
export const NO_PREFS: ExtensionPrefs = { on: [], off: [] };

export const validSlug = (s: unknown): s is string => typeof s === "string" && SLUG.test(s);
const bundled = (s: string) => (BUNDLED_EXTENSIONS as readonly string[]).includes(s);

/**
 * Parse `{on: [...], off: [...]}` (store slugs). Bundled plugins are never in
 * `on` (they are on already) and only bundled ones can be in `off`. Returns a
 * message on a bad value.
 */
export function parsePrefs(v: unknown): ExtensionPrefs | string {
  if (!v || typeof v !== "object") return "extensions: {on: [store slugs], off: [bundled slugs]}";
  const o = v as Record<string, unknown>;
  const list = (x: unknown, name: string): string[] | string => {
    if (x === undefined || x === null) return [];
    if (!Array.isArray(x)) return `extensions.${name}: a list of store slugs`;
    const bad = x.find((s) => !validSlug(s));
    if (bad !== undefined) return `extensions.${name}: "${String(bad).slice(0, 40)}" is not a TronBrowser store slug`;
    return [...new Set(x as string[])];
  };
  const on = list(o.on, "on");
  if (typeof on === "string") return on;
  const off = list(o.off, "off");
  if (typeof off === "string") return off;
  const extra = on.filter((s) => !bundled(s));
  if (extra.length > MAX_EXTENSIONS) return `extensions.on: at most ${MAX_EXTENSIONS} store plugins`;
  const notBundled = off.find((s) => !bundled(s));
  if (notBundled) return `extensions.off: only the built-in plugins (${BUNDLED_EXTENSIONS.join(", ")}) can be switched off; "${notBundled}" is not one`;
  return { on: extra, off: off.filter((s) => !extra.includes(s)) };
}

/** Stored JSON (a column) back to prefs; anything unreadable is no prefs. */
export function readPrefs(raw: string | null | undefined): ExtensionPrefs {
  if (!raw) return NO_PREFS;
  try {
    const p = parsePrefs(JSON.parse(raw));
    return typeof p === "string" ? NO_PREFS : p;
  } catch {
    return NO_PREFS;
  }
}

/** Every plugin a session with these prefs runs (bundled ones first). */
export function enabledSlugs(p: ExtensionPrefs): string[] {
  return [...BUNDLED_EXTENSIONS.filter((s) => !p.off.includes(s)), ...p.on];
}

export type StoreExtension = { slug: string; name: string; summary: string; version: string | null; icon_url: string | null; homepage_url: string | null; store_url: string; bundled: boolean };

/**
 * The plugins are hosted on the c0mpute network: scripts/mirror-browser-plugins.ts
 * copies the TronBrowser store's live extensions into the c0mpute hosting site
 * "browser-plugins" (three self-healing copies), served by every gateway at
 * /s/<site_id>/. Its index.json is the catalog; tronbrowser.dev is only the
 * fallback when the mirror cannot be read.
 */
export const PLUGINS_GATEWAY = "https://gateway.c0mpute.com";
export const DEFAULT_PLUGINS_SITE = "5729fa00929ab2b04925";
export function pluginsSiteBase(site = process.env.C0MPUTE_BROWSER_PLUGINS_SITE || DEFAULT_PLUGINS_SITE, gateway = process.env.C0MPUTE_BROWSER_PLUGINS_GATEWAY || PLUGINS_GATEWAY): string | null {
  return /^[0-9a-f]{20}$/.test(site) ? `${gateway.replace(/\/+$/, "")}/s/${site}/` : null;
}

/** A store listing (TronBrowser store API shape) with its download URLs made absolute. */
export type Listing = Record<string, unknown> & { slug: string; version?: Record<string, unknown> | null };

let cache: { at: number; list: Listing[]; from: string } | null = null;
const TTL_MS = 10 * 60_000;

const absolute = (u: unknown, base: string): string | null => {
  if (typeof u !== "string" || !u) return null;
  try {
    const url = new URL(u, base);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
};

/** Live listings: the c0mpute-hosted mirror first, tronbrowser.dev if it cannot be read (cached ten minutes; the last good copy on an error). */
export async function storeListings(fetcher: typeof fetch = fetch, now = Date.now()): Promise<{ list: Listing[]; from: string }> {
  if (cache && now - cache.at < TTL_MS) return cache;
  const base = pluginsSiteBase();
  const sources = [base ? `${base}index.json` : null, `${TRONBROWSER_STORE}/api/store/extensions?limit=100`].filter((x): x is string => !!x);
  let last: unknown = null;
  for (const src of sources) {
    try {
      const r = await fetcher(src, { signal: AbortSignal.timeout(8000), headers: { accept: "application/json" } });
      if (!r.ok) throw new Error(`${new URL(src).host} answered ${r.status}`);
      const j = (await r.json()) as { extensions?: Record<string, unknown>[] };
      const list = (j.extensions ?? [])
        .filter((x) => validSlug(x.slug) && (x.status === undefined || x.status === "live"))
        .map((x): Listing => {
          const v = (x.version && typeof x.version === "object" ? x.version : {}) as Record<string, unknown>;
          return { ...x, slug: String(x.slug), version: { ...v, bundleUrl: absolute(v.bundleUrl, src) }, installUrl: absolute(x.installUrl, src) };
        });
      cache = { at: now, list, from: src };
      return cache;
    } catch (e) {
      last = e;
    }
  }
  if (cache) return cache;
  throw last instanceof Error ? last : new Error(String(last));
}

/** The catalog as the /browse plugins panel shows it. */
export async function storeExtensions(fetcher: typeof fetch = fetch, now = Date.now()): Promise<StoreExtension[]> {
  const { list } = await storeListings(fetcher, now);
  return list
    .map((x): StoreExtension => {
      const slug = x.slug;
      const icon = typeof x.iconUrl === "string" && /^(https:|data:image\/)/.test(x.iconUrl) && x.iconUrl.length < 200_000 ? x.iconUrl : null;
      const home = typeof x.homepageUrl === "string" && /^https:\/\//.test(x.homepageUrl) ? x.homepageUrl : null;
      return {
        slug,
        name: String(x.name ?? slug).slice(0, 80),
        summary: String(x.summary ?? "").slice(0, 300),
        version: x.version?.version ? String(x.version.version) : null,
        icon_url: icon,
        homepage_url: home,
        store_url: `${TRONBROWSER_STORE}/store/extension.html?slug=${encodeURIComponent(slug)}`,
        bundled: bundled(slug),
      };
    })
    .sort((a, b) => Number(b.bundled) - Number(a.bundled) || a.name.localeCompare(b.name));
}
