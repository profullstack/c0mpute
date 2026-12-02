#!/usr/bin/env bun
// Mirror the TronBrowser store's live extensions onto c0mpute hosting, so
// remote browser sessions (DIP 0041) fetch their plugins from the c0mpute
// network instead of tronbrowser.dev and GitHub releases.
//
//   bun scripts/mirror-browser-plugins.ts <dir> [--publish]
//
// Writes <dir>/index.json (TronBrowser store listing shape, `bundleUrl` /
// `installUrl` relative to the site root) and <dir>/x/<slug>-<version>.<zip|crx>,
// then with --publish runs `c0mpute hosting publish --name browser-plugins <dir>`
// (same identity + name = same site id, so re-running updates it in place).
// c0mpute.com/api/store/extensions serves it to the tron-headless containers
// (TRONBROWSER_STORE=https://c0mpute.com); see apps/web/src/lib/rentals/extensions.ts.

import { mkdirSync, readdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const UPSTREAM = process.env.TRONBROWSER_STORE ?? "https://tronbrowser.dev";
const SITE_NAME = "browser-plugins";
const MAX_BYTES = 30 * 1024 * 1024;
const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;

const dir = process.argv[2];
if (!dir) {
  console.error("usage: bun scripts/mirror-browser-plugins.ts <dir> [--publish]");
  process.exit(2);
}
const publish = process.argv.includes("--publish");

type Listing = Record<string, unknown> & { slug: string; status?: string; version?: { version?: string; bundleUrl?: string | null } | null; installUrl?: string | null };

// Download URLs come from the store's listings, so only https to these hosts
// (the store and GitHub's release hosts), checked again on every redirect.
const ALLOWED_HOSTS = new Set(["tronbrowser.dev", "github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com"]);
function allowed(raw: string): URL {
  const u = new URL(raw);
  if (u.protocol !== "https:" || !ALLOWED_HOSTS.has(u.hostname) || u.username || u.password || (u.port && u.port !== "443")) {
    throw new Error(`refusing ${u.protocol}//${u.hostname}: not an allowed plugin host`);
  }
  return u;
}

async function get(raw: string, accept?: string): Promise<Response> {
  let url = allowed(raw);
  for (let hop = 0; hop < 5; hop++) {
    const r = await fetch(url.href, { headers: accept ? { accept } : {}, signal: AbortSignal.timeout(60_000), redirect: "manual" });
    if (r.status >= 300 && r.status < 400 && r.headers.get("location")) {
      url = allowed(new URL(r.headers.get("location")!, url).href);
      continue;
    }
    if (!r.ok) throw new Error(`${url.hostname}${url.pathname}: ${r.status}`);
    return r;
  }
  throw new Error(`${raw}: too many redirects`);
}

const list = ((await (await get(`${UPSTREAM}/api/store/extensions?limit=100`, "application/json")).json()) as { extensions?: Listing[] }).extensions ?? [];
const xdir = join(dir, "x");
mkdirSync(xdir, { recursive: true });
const keep = new Set<string>();
const out: Listing[] = [];
for (const l of list) {
  if (!SLUG.test(String(l.slug)) || (l.status && l.status !== "live")) continue;
  const ver = String(l.version?.version ?? "0").replace(/[^0-9A-Za-z.-]/g, "");
  const zip = l.version?.bundleUrl;
  const src = zip || l.installUrl;
  if (!src) {
    console.error(`skip ${l.slug}: no bundleUrl or installUrl`);
    continue;
  }
  const ext = zip ? "zip" : "crx";
  const file = `${l.slug}-${ver}.${ext}`;
  keep.add(file);
  if (!existsSync(join(xdir, file))) {
    try {
      const buf = Buffer.from(await (await get(src)).arrayBuffer());
      if (buf.length > MAX_BYTES) throw new Error(`${buf.length} bytes is over the ${MAX_BYTES} cap`);
      writeFileSync(join(xdir, file), buf);
      console.log(`got ${file} (${buf.length} bytes)`);
    } catch (e) {
      console.error(`skip ${l.slug}: ${e instanceof Error ? e.message : String(e)}`);
      keep.delete(file);
      continue;
    }
  }
  // Relative to the site root; c0mpute.com makes them absolute on a gateway.
  out.push({
    ...l,
    version: { ...(l.version ?? {}), bundleUrl: zip ? `x/${file}` : null },
    installUrl: zip ? null : `x/${file}`,
    updateUrl: null,
    mirroredFrom: UPSTREAM,
  });
}
for (const f of readdirSync(xdir)) if (!keep.has(f)) rmSync(join(xdir, f));
writeFileSync(join(dir, "index.json"), JSON.stringify({ updatedAt: new Date().toISOString(), source: UPSTREAM, extensions: out }, null, 2));
writeFileSync(
  join(dir, "index.html"),
  `<!doctype html><meta charset="utf-8"><title>c0mpute browser plugins</title><h1>c0mpute browser plugins</h1><p>TronBrowser store extensions mirrored on the c0mpute network for remote browser sessions. Catalog: <a href="index.json">index.json</a>. Choose yours at <a href="https://c0mpute.com/browse#bw-plugins">c0mpute.com/browse</a>.</p><ul>${out.map((l) => `<li>${String(l.name ?? l.slug).replace(/[<&]/g, "")} ${l.version?.version ?? ""}</li>`).join("")}</ul>`,
);
console.log(`${out.length} plugins in ${dir}`);

if (publish) {
  const r = spawnSync("c0mpute", ["hosting", "publish", "--name", SITE_NAME, dir], { stdio: "inherit" });
  process.exit(r.status ?? 1);
}
