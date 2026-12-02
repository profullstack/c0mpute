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

let cache: { at: number; list: StoreExtension[] } | null = null;
const TTL_MS = 10 * 60_000;

/** The TronBrowser store's live listings (cached ten minutes; the last good copy on an error). */
export async function storeExtensions(fetcher: typeof fetch = fetch, now = Date.now()): Promise<StoreExtension[]> {
  if (cache && now - cache.at < TTL_MS) return cache.list;
  try {
    const r = await fetcher(`${TRONBROWSER_STORE}/api/store/extensions?limit=100`, { signal: AbortSignal.timeout(8000), headers: { accept: "application/json" } });
    if (!r.ok) throw new Error(`store answered ${r.status}`);
    const j = (await r.json()) as { extensions?: Record<string, unknown>[] };
    const list = (j.extensions ?? [])
      .filter((x) => validSlug(x.slug) && (x.status === undefined || x.status === "live"))
      .map((x): StoreExtension => {
        const slug = String(x.slug);
        const ver = (x.version ?? null) as { version?: unknown } | null;
        const icon = typeof x.iconUrl === "string" && /^(https:|data:image\/)/.test(x.iconUrl) && x.iconUrl.length < 200_000 ? x.iconUrl : null;
        const home = typeof x.homepageUrl === "string" && /^https:\/\//.test(x.homepageUrl) ? x.homepageUrl : null;
        return {
          slug,
          name: String(x.name ?? slug).slice(0, 80),
          summary: String(x.summary ?? "").slice(0, 300),
          version: ver?.version ? String(ver.version) : null,
          icon_url: icon,
          homepage_url: home,
          store_url: `${TRONBROWSER_STORE}/store/extension.html?slug=${encodeURIComponent(slug)}`,
          bundled: bundled(slug),
        };
      })
      .sort((a, b) => Number(b.bundled) - Number(a.bundled) || a.name.localeCompare(b.name));
    cache = { at: now, list };
    return list;
  } catch (e) {
    if (cache) return cache.list;
    throw e;
  }
}
