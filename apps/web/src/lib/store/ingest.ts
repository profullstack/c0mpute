// Ingest = fetch a marketplace repo at a pinned commit (the GitHub tarball;
// no git binary), parse its manifests, keep each plugin's files at that
// commit, scan them (scan.ts) and only then list them. Nothing fetched is
// ever executed here: files are parsed as text and stored as a bundle.

import { blankEntry, buildPlugin, cleanName, githubRepo, joinPath, worthKeeping, ManifestError, parseMarketplaceJson, readMarketplace, type FileTree, type Marketplace, type MarketplaceEntry, type PluginBuild } from "./manifest";
import { scanPlugin, type ScanDeps, type ScanReport } from "./scan";
import { readTarGzStream, sha256, writeTarGz } from "./tar";
import type { PluginRow, StoreDb, Trust } from "./db";

export type GithubDeps = { fetch?: typeof fetch; token?: string | null; api?: string; codeload?: string };

export type MarketplaceInput =
  | { kind: "github"; repo: string; ref?: string; path?: string }
  | { kind: "url"; url: string };

export type IngestOptions = {
  trusted: Trust;
  addedBy: string | null;
  /** Ingest only these plugins (the backfill picks plugins one by one). */
  only?: string[];
  /** Pin this commit instead of the branch head (40 hex). */
  sha?: string;
  /**
   * Plugins to add by path when the repo's manifest does not name them (a
   * single skill folder in a skills repo). Also sets a category when the
   * manifest has none.
   */
  extra?: { name: string; path: string; category?: string }[];
  /** Signals already known (the backfill's research): no GitHub API calls for them. */
  signals?: Partial<Signals>;
  /** At most this many plugins from one marketplace. */
  maxPlugins?: number;
  onProgress?: (line: string) => void;
};

export type IngestResult = {
  marketplace: string;
  display_name: string;
  source: string;
  commit_sha: string;
  plugins: { name: string; id: string; verdict: ScanReport["verdict"]; kind: string; reasons: string[] }[];
  skipped: { name: string; reason: string }[];
};

export class IngestError extends Error {
  constructor(
    message: string,
    public status = 400,
  ) {
    super(message);
  }
}

const SHA_RE = /^[0-9a-f]{40}$/;

/** What a person typed after `/plugin marketplace add`. */
export function parseMarketplaceInput(raw: string): MarketplaceInput | null {
  const t = String(raw ?? "").trim();
  if (!t) return null;
  // raw.githubusercontent.com/<o>/<r>/<ref>/.claude-plugin/marketplace.json is that repo at that ref.
  let m = /^https:\/\/raw\.githubusercontent\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/([^/]+)\/(?:.*\/)?\.claude-plugin\/marketplace\.json$/.exec(t);
  if (m) return { kind: "github", repo: `${m[1]}/${m[2]}`, ref: m[3] };
  m = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/blob\/([^/]+)\/\.claude-plugin\/marketplace\.json$/.exec(t);
  if (m) return { kind: "github", repo: `${m[1]}/${m[2]}`, ref: m[3] };
  const gh = githubRepo(t);
  if (gh) return { kind: "github", repo: gh.repo, ...(gh.ref ? { ref: gh.ref } : {}), ...(gh.path ? { path: gh.path } : {}) };
  if (/^https:\/\/[^\s]+\.json(\?[^\s]*)?$/i.test(t)) return { kind: "url", url: t };
  return null;
}

export const sourceKey = (i: MarketplaceInput) => (i.kind === "github" ? `github:${i.repo.toLowerCase()}${i.path ? `/${i.path}` : ""}` : `url:${i.url}`);

async function ghFetch(deps: GithubDeps, url: string, accept = "application/vnd.github+json"): Promise<Response> {
  const headers: Record<string, string> = { accept, "user-agent": "c0mpute-store/1 (+https://c0mpute.com/store)", "x-github-api-version": "2022-11-28" };
  if (deps.token && url.startsWith(deps.api ?? "https://api.github.com")) headers.authorization = `Bearer ${deps.token}`;
  return (deps.fetch ?? fetch)(url, { headers, signal: AbortSignal.timeout(60_000), redirect: "follow" });
}

async function ghJson(deps: GithubDeps, path: string): Promise<{ status: number; json: unknown; headers: Headers }> {
  const r = await ghFetch(deps, `${deps.api ?? "https://api.github.com"}${path}`);
  const json = await r.json().catch(() => null);
  return { status: r.status, json, headers: r.headers };
}

/** The commit a ref (or the default branch) points at, and its date. */
export async function resolveCommit(deps: GithubDeps, repo: string, ref?: string): Promise<{ sha: string; date: string | null }> {
  const r = await ghJson(deps, `/repos/${repo}/commits/${encodeURIComponent(ref || "HEAD")}`);
  if (r.status === 404 || r.status === 422) throw new IngestError(`github.com/${repo}${ref ? `@${ref}` : ""} not found (or private)`, 404);
  if (r.status === 403 || r.status === 429) throw new IngestError("GitHub rate limit reached; try again in a few minutes", 503);
  const o = r.json as { sha?: string; commit?: { committer?: { date?: string } } } | null;
  if (r.status !== 200 || !o?.sha || !SHA_RE.test(o.sha)) throw new IngestError(`GitHub answered ${r.status} for ${repo}`, 502);
  return { sha: o.sha, date: o.commit?.committer?.date ?? null };
}

export type Signals = { stars: number | null; forks: number | null; contributors: number | null; license: string | null; last_commit: string | null; archived: boolean };

export async function repoSignals(deps: GithubDeps, repo: string): Promise<Signals> {
  const out: Signals = { stars: null, forks: null, contributors: null, license: null, last_commit: null, archived: false };
  const r = await ghJson(deps, `/repos/${repo}`);
  if (r.status === 200 && r.json && typeof r.json === "object") {
    const o = r.json as { stargazers_count?: number; forks_count?: number; license?: { spdx_id?: string } | null; pushed_at?: string; archived?: boolean };
    out.stars = Number.isFinite(o.stargazers_count) ? Number(o.stargazers_count) : null;
    out.forks = Number.isFinite(o.forks_count) ? Number(o.forks_count) : null;
    out.license = o.license?.spdx_id && o.license.spdx_id !== "NOASSERTION" ? o.license.spdx_id : null;
    out.last_commit = o.pushed_at ?? null;
    out.archived = o.archived === true;
  }
  const c = await ghJson(deps, `/repos/${repo}/contributors?per_page=1&anon=1`);
  if (c.status === 200) {
    const last = /[?&]page=(\d+)>;\s*rel="last"/.exec(c.headers.get("link") ?? "");
    out.contributors = last ? Number(last[1]) : Array.isArray(c.json) ? c.json.length : null;
  }
  return out;
}

/** The repo's files at `sha` (regular files only, top folder stripped). */
export async function fetchTree(deps: GithubDeps, repo: string, sha: string): Promise<FileTree> {
  if (!SHA_RE.test(sha)) throw new IngestError("a 40-hex commit sha is required");
  const r = await ghFetch(deps, `${deps.codeload ?? "https://codeload.github.com"}/${repo}/tar.gz/${sha}`, "application/octet-stream");
  if (!r.ok) throw new IngestError(`could not download ${repo}@${sha.slice(0, 12)} (HTTP ${r.status})`, 502);
  const len = Number(r.headers.get("content-length") ?? 0);
  if (len > 80 * 1024 * 1024) throw new IngestError(`${repo} is over 80 MB`, 413);
  if (!r.body) throw new IngestError(`empty download for ${repo}`, 502);
  try {
    // Streamed and filtered as it unpacks: only files a plugin could keep are held in memory.
    return await readTarGzStream(r.body as unknown as AsyncIterable<Uint8Array>, { stripTop: true, keep: worthKeeping });
  } catch (e) {
    throw new IngestError(`could not read ${repo}@${sha.slice(0, 12)}: ${e instanceof Error ? e.message : e}`, 502);
  }
}

export type IngestDeps = { db: StoreDb; github: GithubDeps; scan: ScanDeps };

function subTree(files: FileTree, dir: string): FileTree {
  if (!dir) return files;
  const out: FileTree = new Map();
  for (const [p, b] of files) if (p.startsWith(`${dir}/`)) out.set(p.slice(dir.length + 1), b);
  return out;
}

// One ingest at a time per process: each holds a repo's files and bundles in
// memory, and the app runs in a 1 GB container.
let lane: Promise<unknown> = Promise.resolve();

/** Ingest (or re-ingest) a marketplace and the plugins in it (queued behind any ingest already running). */
export function ingestMarketplace(input: MarketplaceInput, opts: IngestOptions, deps: IngestDeps): Promise<IngestResult> {
  const run = lane.then(() => ingestNow(input, opts, deps));
  lane = run.catch(() => {});
  return run;
}

async function ingestNow(input: MarketplaceInput, opts: IngestOptions, deps: IngestDeps): Promise<IngestResult> {
  const say = opts.onProgress ?? (() => {});
  const source = sourceKey(input);
  let manifest: Marketplace;
  let rootTree: FileTree | null = null;
  let repo: string | null = null;
  let commit: { sha: string; date: string | null };

  if (input.kind === "github") {
    repo = input.repo;
    commit = opts.sha && SHA_RE.test(opts.sha) ? { sha: opts.sha, date: null } : await resolveCommit(deps.github, input.repo, input.ref);
    say(`fetching github.com/${input.repo} at ${commit.sha.slice(0, 12)}…`);
    const full = await fetchTree(deps.github, input.repo, commit.sha);
    rootTree = subTree(full, input.path ?? "");
    try {
      manifest = readMarketplace(rootTree, input.path ? `${input.repo}/${input.path}` : input.repo);
    } catch (e) {
      if (!opts.extra?.length) throw new IngestError(e instanceof ManifestError ? e.message : String(e));
      manifest = { name: cleanName(input.repo.split("/")[1]) || "plugins", owner: null, description: "", plugins: [], synthesized: true };
    }
  } else {
    const r = await (deps.github.fetch ?? fetch)(input.url, { headers: { "user-agent": "c0mpute-store/1" }, signal: AbortSignal.timeout(20_000) });
    if (!r.ok) throw new IngestError(`could not fetch ${input.url} (HTTP ${r.status})`, 502);
    const body = await r.text();
    if (body.length > 1024 * 1024) throw new IngestError("marketplace.json over 1 MB");
    try {
      manifest = parseMarketplaceJson(body);
    } catch (e) {
      throw new IngestError(e instanceof Error ? e.message : String(e));
    }
    commit = { sha: sha256(body).slice(0, 40), date: null };
  }

  // Marketplace id: its own name, unless another source already took it.
  let id = cleanName(manifest.name) || "marketplace";
  const byId = await deps.db.marketplace(id);
  if (byId && byId.source !== source) {
    const existing = await deps.db.marketplaceBySource(source);
    id = existing?.id ?? cleanName(`${id}-${(repo ?? "url").split("/")[0]}`);
  }

  for (const x of opts.extra ?? []) {
    const name = cleanName(x.name);
    const cat = x.category ? cleanName(x.category) : "";
    const have = manifest.plugins.find((e) => e.name === name);
    if (have) {
      if (cat && !have.category) have.category = cat;
      continue;
    }
    manifest.plugins.push({ ...blankEntry(name), source: { type: "path", path: x.path.split(",")[0].trim() || "." }, category: cat });
  }
  const max = opts.maxPlugins ?? 100;
  const entries = manifest.plugins.filter((e) => !opts.only || opts.only.includes(e.name));
  if (opts.only) for (const n of opts.only) if (!entries.some((e) => e.name === n)) throw new IngestError(`${manifest.name} has no plugin named ${n}`, 404);
  const result: IngestResult = { marketplace: id, display_name: manifest.name, source, commit_sha: commit.sha, plugins: [], skipped: [] };
  const trees = new Map<string, FileTree>();
  if (repo && rootTree) trees.set(`${repo}@${commit.sha}`, rootTree);
  const signals = new Map<string, Signals>();
  const sig = async (r: string) => {
    if (opts.signals && !signals.has(r)) signals.set(r, { stars: null, forks: null, contributors: null, license: null, last_commit: null, archived: false, ...opts.signals });
    if (!signals.has(r)) signals.set(r, await repoSignals(deps.github, r).catch(() => ({ stars: null, forks: null, contributors: null, license: null, last_commit: null, archived: false })));
    return signals.get(r)!;
  };

  for (const entry of entries.slice(0, max)) {
    try {
      const built = await buildEntry(entry);
      if (!built) continue;
      const { plugin, prepo, psha, ppath, date } = built;
      if (plugin.kind === "empty") {
        result.skipped.push({ name: entry.name, reason: "no skills, commands, agents or MCP servers found" });
        continue;
      }
      say(`scanning ${plugin.name} (${plugin.files.size} files)…`);
      const report = await scanPlugin(plugin, deps.scan);
      const gz = writeTarGz(plugin.files);
      const bsha = sha256(gz);
      await deps.db.putBundle(bsha, gz);
      const s = prepo ? await sig(prepo) : null;
      const pid = `${id}/${plugin.name}`;
      await deps.db.upsertPlugin({
        id: pid,
        marketplace: id,
        name: plugin.name,
        version: plugin.version || null,
        kind: plugin.kind,
        description: plugin.description || null,
        category: plugin.category || null,
        license: plugin.license || s?.license || null,
        keywords: plugin.keywords,
        author: plugin.author?.name ?? null,
        homepage: plugin.homepage || (prepo ? `https://github.com/${prepo}` : null),
        repo: prepo,
        path: ppath || null,
        commit_sha: psha,
        stars: s?.stars ?? null,
        forks: s?.forks ?? null,
        contributors: s?.contributors ?? null,
        last_commit: date ?? s?.last_commit ?? null,
        signals_at: s ? new Date().toISOString() : null,
        requires: plugin.requires,
        has_hooks: plugin.hooks.length > 0,
        components: { skills: plugin.skills, commands: plugin.commands, agents: plugin.agents, mcp: plugin.mcp, hooks: plugin.hooks },
        scan: report,
        verdict: report.verdict,
        status: report.verdict === "block" ? "blocked" : "listed",
        bundle_sha: bsha,
        bundle_bytes: gz.length,
        files_count: plugin.files.size,
      });
      result.plugins.push({ name: plugin.name, id: pid, verdict: report.verdict, kind: plugin.kind, reasons: report.reasons });
    } catch (e) {
      result.skipped.push({ name: entry.name, reason: e instanceof Error ? e.message : String(e) });
    }
  }
  if (entries.length > max) result.skipped.push({ name: `(${entries.length - max} more)`, reason: `only the first ${max} plugins of a marketplace are ingested` });

  await deps.db.upsertMarketplace({
    id,
    source,
    repo,
    display_name: manifest.name,
    owner_name: manifest.owner?.name ?? null,
    description: manifest.description || null,
    trusted: opts.trusted,
    added_by: opts.addedBy,
    commit_sha: commit.sha,
    plugin_count: opts.only ? (await deps.db.pluginsOf(id)).length + result.plugins.filter((p) => !p.id).length : result.plugins.length,
  });
  if (!opts.only) await deps.db.removePluginsNotIn(id, result.plugins.map((p) => p.id));
  return result;

  async function buildEntry(entry: MarketplaceEntry): Promise<{ plugin: PluginBuild; prepo: string | null; psha: string; ppath: string; date: string | null } | null> {
    const src = entry.source;
    if (src.type === "unsupported") {
      result.skipped.push({ name: entry.name, reason: src.reason });
      return null;
    }
    if (src.type === "path") {
      if (!rootTree || !repo) {
        result.skipped.push({ name: entry.name, reason: "a relative plugin source needs the marketplace repo (add it as owner/repo, not a JSON URL)" });
        return null;
      }
      const p = joinPath("", src.path);
      if (p === null) {
        result.skipped.push({ name: entry.name, reason: `source path ${src.path} leaves the repo` });
        return null;
      }
      const ppath = input.kind === "github" && input.path ? [input.path, p].filter(Boolean).join("/") : p;
      return { plugin: buildPlugin(rootTree, p, entry), prepo: repo, psha: commit.sha, ppath, date: commit.date };
    }
    // Another GitHub repo: pinned to the marketplace's sha when it gives one, else its head now.
    const sameRepo = repo && src.repo.toLowerCase() === repo.toLowerCase() && !src.ref && !src.sha;
    const c = sameRepo ? commit : src.sha ? { sha: src.sha, date: null } : await resolveCommit(deps.github, src.repo, src.ref);
    const key = `${src.repo}@${c.sha}`;
    if (!trees.has(key)) {
      say(`fetching github.com/${src.repo} at ${c.sha.slice(0, 12)}…`);
      trees.set(key, await fetchTree(deps.github, src.repo, c.sha));
    }
    const tree = trees.get(key)!;
    return { plugin: buildPlugin(tree, src.path ?? "", entry), prepo: src.repo, psha: c.sha, ppath: src.path ?? "", date: c.date };
  }
}

/**
 * The daily refresh: new stars/forks/contributors, and whether upstream moved.
 * A new upstream commit is never installed or listed by itself: the plugin is
 * marked for a re-scan (an admin runs the ingest again to pick it up).
 */
export async function refreshSignals(deps: IngestDeps, o: { onProgress?: (line: string) => void; maxRepos?: number } = {}): Promise<{ checked: number; rescans: number }> {
  let checked = 0;
  let rescans = 0;
  // Oldest signals first, a few repos per run: unauthenticated GitHub allows 60 calls an hour (3 per repo here).
  const plugins: PluginRow[] = [];
  for (const m of await deps.db.allMarketplaces()) if (m.trusted !== "user") plugins.push(...(await deps.db.pluginsOf(m.id)));
  plugins.sort((a, b) => (a.signals_at ?? "").localeCompare(b.signals_at ?? ""));
  const repos = [...new Set(plugins.map((p) => p.repo).filter((r): r is string => !!r))].slice(0, o.maxRepos ?? 15);
  for (const repo of repos) {
    let s: Signals;
    let head: string | null;
    try {
      s = await repoSignals(deps.github, repo);
      head = (await resolveCommit(deps.github, repo)).sha;
    } catch (e) {
      o.onProgress?.(`${repo}: ${e instanceof Error ? e.message : e}`);
      if (e instanceof IngestError && e.status === 503) break; // rate limited: the next run goes on
      continue;
    }
    for (const p of plugins.filter((x) => x.repo === repo)) {
      await deps.db.setSignals(p.id, { stars: s.stars, forks: s.forks, contributors: s.contributors, last_commit: s.last_commit });
      checked++;
      if (head && head !== p.commit_sha) {
        await deps.db.markRescan(p.id, head);
        rescans++;
        o.onProgress?.(`${p.id}: upstream moved to ${head.slice(0, 12)} (pinned ${p.commit_sha.slice(0, 12)}): pending re-scan`);
      }
    }
  }
  return { checked, rescans };
}
