// The c0mpute plugin store's tables, in the site database (created on first use):
//
//   store_marketplaces        a marketplace repo we ingested: first-party, vetted or user-added
//   store_marketplace_users   who added a user marketplace (it is visible to them only)
//   store_plugins             one row per (marketplace, plugin): the pinned commit, signals,
//                             what it contains, what it needs, the scan report and verdict
//   store_bundles             the plugin files at that commit (.tar.gz, base64), by sha256
//   store_installs            per owner (CoinPay sub, else c0mpute:<id>; never an email)
//   store_env                 env vars an owner set for one installed plugin, sealed
//                             (AES-256-GCM, C0MPUTE_CONNECTIONS_KEY, bound to owner|plugin|key)

import type { Sql } from "../chat/store";
import { openSecret, sealSecret } from "../tools/crypto";
import type { AgentDef, CommandDef, HookDef, McpServerDef, Requires, SkillDef } from "./manifest";
import type { ScanReport, Verdict } from "./scan";

export const STORE_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS store_marketplaces (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL UNIQUE,
    repo TEXT,
    display_name TEXT NOT NULL,
    owner_name TEXT,
    description TEXT,
    trusted TEXT NOT NULL,
    added_by TEXT,
    commit_sha TEXT,
    upstream_sha TEXT,
    plugin_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    checked_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS store_marketplace_users (
    owner TEXT NOT NULL,
    marketplace TEXT NOT NULL,
    added_at TEXT NOT NULL,
    PRIMARY KEY (owner, marketplace)
  )`,
  `CREATE TABLE IF NOT EXISTS store_plugins (
    id TEXT PRIMARY KEY,
    marketplace TEXT NOT NULL,
    name TEXT NOT NULL,
    version TEXT,
    kind TEXT NOT NULL,
    description TEXT,
    category TEXT,
    license TEXT,
    keywords TEXT NOT NULL DEFAULT '[]',
    author TEXT,
    homepage TEXT,
    repo TEXT,
    path TEXT,
    commit_sha TEXT NOT NULL,
    upstream_sha TEXT,
    rescan TEXT,
    stars INTEGER,
    forks INTEGER,
    contributors INTEGER,
    last_commit TEXT,
    signals_at TEXT,
    requires TEXT NOT NULL DEFAULT '{}',
    has_hooks INTEGER NOT NULL DEFAULT 0,
    components TEXT NOT NULL DEFAULT '{}',
    scan TEXT NOT NULL DEFAULT '{}',
    verdict TEXT NOT NULL,
    status TEXT NOT NULL,
    bundle_sha TEXT,
    bundle_bytes INTEGER NOT NULL DEFAULT 0,
    files_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS store_plugins_name ON store_plugins (name)`,
  `CREATE INDEX IF NOT EXISTS store_plugins_mkt ON store_plugins (marketplace)`,
  `CREATE TABLE IF NOT EXISTS store_bundles (
    sha TEXT PRIMARY KEY,
    data TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS store_installs (
    owner TEXT NOT NULL,
    name TEXT NOT NULL,
    plugin_id TEXT NOT NULL,
    marketplace TEXT NOT NULL,
    version TEXT,
    commit_sha TEXT NOT NULL,
    bundle_sha TEXT,
    verdict TEXT NOT NULL,
    forced INTEGER NOT NULL DEFAULT 0,
    enabled INTEGER NOT NULL DEFAULT 1,
    components TEXT NOT NULL DEFAULT '{}',
    requires TEXT NOT NULL DEFAULT '{}',
    installed_at TEXT NOT NULL,
    PRIMARY KEY (owner, name)
  )`,
  `CREATE TABLE IF NOT EXISTS store_env (
    owner TEXT NOT NULL,
    plugin TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (owner, plugin, key)
  )`,
];

export type Trust = "first-party" | "vetted" | "user";
export type PluginStatus = "listed" | "blocked" | "pending";

export type Components = { skills: SkillDef[]; commands: CommandDef[]; agents: AgentDef[]; mcp: McpServerDef[]; hooks: HookDef[] };

export type MarketplaceRow = {
  id: string;
  source: string;
  repo: string | null;
  display_name: string;
  owner_name: string | null;
  description: string | null;
  trusted: Trust;
  added_by: string | null;
  commit_sha: string | null;
  upstream_sha: string | null;
  plugin_count: number;
  created_at: string;
  updated_at: string;
  checked_at: string | null;
};

export type PluginRow = {
  id: string;
  marketplace: string;
  name: string;
  version: string | null;
  kind: string;
  description: string | null;
  category: string | null;
  license: string | null;
  keywords: string[];
  author: string | null;
  homepage: string | null;
  repo: string | null;
  path: string | null;
  commit_sha: string;
  upstream_sha: string | null;
  rescan: string | null;
  stars: number | null;
  forks: number | null;
  contributors: number | null;
  last_commit: string | null;
  signals_at: string | null;
  requires: Requires;
  has_hooks: boolean;
  components: Components;
  scan: ScanReport | null;
  verdict: Verdict;
  status: PluginStatus;
  bundle_sha: string | null;
  bundle_bytes: number;
  files_count: number;
  created_at: string;
  updated_at: string;
  /** Joined from the marketplace. */
  trusted?: Trust;
};

export type InstallRow = {
  owner: string;
  name: string;
  plugin_id: string;
  marketplace: string;
  version: string | null;
  commit_sha: string;
  bundle_sha: string | null;
  verdict: Verdict;
  forced: boolean;
  enabled: boolean;
  components: Components;
  requires: Requires;
  installed_at: string;
};

type Row = Record<string, unknown>;
const nowIso = () => new Date().toISOString();
const j = <T>(v: unknown, d: T): T => {
  try {
    return v ? (JSON.parse(String(v)) as T) : d;
  } catch {
    return d;
  }
};
const num = (v: unknown) => (v === null || v === undefined || v === "" ? null : Number(v));
const strOrNull = (v: unknown) => (v === null || v === undefined ? null : String(v));
const EMPTY_COMPONENTS: Components = { skills: [], commands: [], agents: [], mcp: [], hooks: [] };
const EMPTY_REQ: Requires = { bins: [], env: [], optional_env: [], network: false };

function toMarketplace(r: Row): MarketplaceRow {
  return {
    id: String(r.id),
    source: String(r.source),
    repo: strOrNull(r.repo),
    display_name: String(r.display_name),
    owner_name: strOrNull(r.owner_name),
    description: strOrNull(r.description),
    trusted: String(r.trusted) as Trust,
    added_by: strOrNull(r.added_by),
    commit_sha: strOrNull(r.commit_sha),
    upstream_sha: strOrNull(r.upstream_sha),
    plugin_count: Number(r.plugin_count ?? 0),
    created_at: String(r.created_at),
    updated_at: String(r.updated_at),
    checked_at: strOrNull(r.checked_at),
  };
}

function toPlugin(r: Row): PluginRow {
  return {
    id: String(r.id),
    marketplace: String(r.marketplace),
    name: String(r.name),
    version: strOrNull(r.version),
    kind: String(r.kind),
    description: strOrNull(r.description),
    category: strOrNull(r.category),
    license: strOrNull(r.license),
    keywords: j<string[]>(r.keywords, []),
    author: strOrNull(r.author),
    homepage: strOrNull(r.homepage),
    repo: strOrNull(r.repo),
    path: strOrNull(r.path),
    commit_sha: String(r.commit_sha),
    upstream_sha: strOrNull(r.upstream_sha),
    rescan: strOrNull(r.rescan),
    stars: num(r.stars),
    forks: num(r.forks),
    contributors: num(r.contributors),
    last_commit: strOrNull(r.last_commit),
    signals_at: strOrNull(r.signals_at),
    requires: { ...EMPTY_REQ, ...j<Partial<Requires>>(r.requires, {}) },
    has_hooks: Number(r.has_hooks) === 1,
    components: { ...EMPTY_COMPONENTS, ...j<Partial<Components>>(r.components, {}) },
    scan: j<ScanReport | null>(r.scan, null),
    verdict: String(r.verdict) as Verdict,
    status: String(r.status) as PluginStatus,
    bundle_sha: strOrNull(r.bundle_sha),
    bundle_bytes: Number(r.bundle_bytes ?? 0),
    files_count: Number(r.files_count ?? 0),
    created_at: String(r.created_at),
    updated_at: String(r.updated_at),
    ...(r.trusted ? { trusted: String(r.trusted) as Trust } : {}),
  };
}

function toInstall(r: Row): InstallRow {
  return {
    owner: String(r.owner),
    name: String(r.name),
    plugin_id: String(r.plugin_id),
    marketplace: String(r.marketplace),
    version: strOrNull(r.version),
    commit_sha: String(r.commit_sha),
    bundle_sha: strOrNull(r.bundle_sha),
    verdict: String(r.verdict) as Verdict,
    forced: Number(r.forced) === 1,
    enabled: Number(r.enabled) === 1,
    components: { ...EMPTY_COMPONENTS, ...j<Partial<Components>>(r.components, {}) },
    requires: { ...EMPTY_REQ, ...j<Partial<Requires>>(r.requires, {}) },
    installed_at: String(r.installed_at),
  };
}

const PUBLIC_TRUST = "('first-party','vetted')";
const P_COLS =
  "p.id, p.marketplace, p.name, p.version, p.kind, p.description, p.category, p.license, p.keywords, p.author, p.homepage, p.repo, p.path, p.commit_sha, p.upstream_sha, p.rescan, p.stars, p.forks, p.contributors, p.last_commit, p.signals_at, p.requires, p.has_hooks, p.components, p.scan, p.verdict, p.status, p.bundle_sha, p.bundle_bytes, p.files_count, p.created_at, p.updated_at, m.trusted";

export const envAad = (owner: string, plugin: string, key: string) => `store-env|${owner}|${plugin}|${key}`;

export function createStoreDb(sql: Sql, opts: { key: Buffer | null }) {
  let ready: Promise<void> | null = null;
  const init = () =>
    (ready ??= (async () => {
      for (const q of STORE_SCHEMA) await sql.run(q);
    })().catch((e) => {
      ready = null;
      throw e;
    }));

  /** Marketplaces an owner can see: the public ones plus the ones they added. */
  const visibleClause = (owner: string | null) =>
    owner ? `(m.trusted IN ${PUBLIC_TRUST} OR m.id IN (SELECT marketplace FROM store_marketplace_users WHERE owner = ?))` : `m.trusted IN ${PUBLIC_TRUST}`;
  const visibleParams = (owner: string | null) => (owner ? [owner] : []);

  return {
    keyConfigured: () => !!opts.key,
    init,

    // ── marketplaces ──
    async marketplaceBySource(source: string): Promise<MarketplaceRow | null> {
      await init();
      const r = await sql.all(`SELECT * FROM store_marketplaces WHERE source = ?`, [source]);
      return r[0] ? toMarketplace(r[0]) : null;
    },
    async marketplace(id: string): Promise<MarketplaceRow | null> {
      await init();
      const r = await sql.all(`SELECT * FROM store_marketplaces WHERE id = ?`, [id]);
      return r[0] ? toMarketplace(r[0]) : null;
    },
    async marketplaces(owner: string | null): Promise<(MarketplaceRow & { mine: boolean })[]> {
      await init();
      const rows = await sql.all(
        `SELECT m.*, ${owner ? "(SELECT COUNT(*) FROM store_marketplace_users u WHERE u.owner = ? AND u.marketplace = m.id)" : "0"} AS mine FROM store_marketplaces m WHERE ${visibleClause(owner)} ORDER BY CASE m.trusted WHEN 'first-party' THEN 0 WHEN 'vetted' THEN 1 ELSE 2 END, m.id`,
        owner ? [owner, owner] : [],
      );
      return rows.map((r) => ({ ...toMarketplace(r), mine: Number(r.mine) > 0 }));
    },
    async allMarketplaces(): Promise<MarketplaceRow[]> {
      await init();
      return (await sql.all(`SELECT * FROM store_marketplaces ORDER BY id`)).map(toMarketplace);
    },
    async upsertMarketplace(m: Omit<MarketplaceRow, "created_at" | "updated_at" | "checked_at" | "upstream_sha">): Promise<void> {
      await init();
      const t = nowIso();
      const existing = await this.marketplace(m.id);
      if (existing) {
        // Trust only goes up (user -> vetted -> first-party), never down by a user re-adding it.
        const rank = (x: Trust) => (x === "first-party" ? 2 : x === "vetted" ? 1 : 0);
        const trusted = rank(m.trusted) > rank(existing.trusted) ? m.trusted : existing.trusted;
        await sql.run(
          `UPDATE store_marketplaces SET source = ?, repo = ?, display_name = ?, owner_name = ?, description = ?, trusted = ?, commit_sha = ?, upstream_sha = NULL, plugin_count = ?, updated_at = ?, checked_at = ? WHERE id = ?`,
          [m.source, m.repo, m.display_name, m.owner_name, m.description, trusted, m.commit_sha, m.plugin_count, t, t, m.id],
        );
      } else {
        await sql.run(
          `INSERT INTO store_marketplaces (id, source, repo, display_name, owner_name, description, trusted, added_by, commit_sha, plugin_count, created_at, updated_at, checked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [m.id, m.source, m.repo, m.display_name, m.owner_name, m.description, m.trusted, m.added_by, m.commit_sha, m.plugin_count, t, t, t],
        );
      }
    },
    async linkMarketplace(owner: string, id: string): Promise<void> {
      await init();
      const r = await sql.all(`SELECT 1 FROM store_marketplace_users WHERE owner = ? AND marketplace = ?`, [owner, id]);
      if (!r.length) await sql.run(`INSERT INTO store_marketplace_users (owner, marketplace, added_at) VALUES (?, ?, ?)`, [owner, id, nowIso()]);
    },
    async unlinkMarketplace(owner: string, id: string): Promise<boolean> {
      await init();
      const r = await sql.all(`SELECT 1 FROM store_marketplace_users WHERE owner = ? AND marketplace = ?`, [owner, id]);
      if (!r.length) return false;
      await sql.run(`DELETE FROM store_marketplace_users WHERE owner = ? AND marketplace = ?`, [owner, id]);
      return true;
    },
    async linkedCount(owner: string): Promise<number> {
      await init();
      const r = await sql.all(`SELECT COUNT(*) AS n FROM store_marketplace_users WHERE owner = ?`, [owner]);
      return Number(r[0]?.n ?? 0);
    },
    async markUpstream(id: string, upstream: string | null): Promise<void> {
      await init();
      await sql.run(`UPDATE store_marketplaces SET upstream_sha = ?, checked_at = ? WHERE id = ?`, [upstream, nowIso(), id]);
    },
    async setTrust(id: string, trusted: Trust): Promise<void> {
      await init();
      await sql.run(`UPDATE store_marketplaces SET trusted = ?, updated_at = ? WHERE id = ?`, [trusted, nowIso(), id]);
    },

    // ── plugins ──
    async upsertPlugin(p: Omit<PluginRow, "created_at" | "updated_at" | "trusted" | "upstream_sha" | "rescan">): Promise<void> {
      await init();
      const t = nowIso();
      const cur = await sql.all(`SELECT created_at FROM store_plugins WHERE id = ?`, [p.id]);
      const vals = [
        p.marketplace, p.name, p.version, p.kind, p.description, p.category, p.license, JSON.stringify(p.keywords), p.author, p.homepage, p.repo, p.path, p.commit_sha,
        p.stars, p.forks, p.contributors, p.last_commit, p.signals_at, JSON.stringify(p.requires), p.has_hooks ? 1 : 0, JSON.stringify(p.components), JSON.stringify(p.scan ?? {}),
        p.verdict, p.status, p.bundle_sha, p.bundle_bytes, p.files_count,
      ];
      if (cur.length) {
        await sql.run(
          `UPDATE store_plugins SET marketplace = ?, name = ?, version = ?, kind = ?, description = ?, category = ?, license = ?, keywords = ?, author = ?, homepage = ?, repo = ?, path = ?, commit_sha = ?, stars = ?, forks = ?, contributors = ?, last_commit = ?, signals_at = ?, requires = ?, has_hooks = ?, components = ?, scan = ?, verdict = ?, status = ?, bundle_sha = ?, bundle_bytes = ?, files_count = ?, upstream_sha = NULL, rescan = NULL, updated_at = ? WHERE id = ?`,
          [...vals, t, p.id],
        );
      } else {
        await sql.run(
          `INSERT INTO store_plugins (marketplace, name, version, kind, description, category, license, keywords, author, homepage, repo, path, commit_sha, stars, forks, contributors, last_commit, signals_at, requires, has_hooks, components, scan, verdict, status, bundle_sha, bundle_bytes, files_count, created_at, updated_at, id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [...vals, t, t, p.id],
        );
      }
    },
    async removePluginsNotIn(marketplace: string, keep: string[]): Promise<void> {
      await init();
      const rows = await sql.all(`SELECT id FROM store_plugins WHERE marketplace = ?`, [marketplace]);
      for (const r of rows) if (!keep.includes(String(r.id))) await sql.run(`DELETE FROM store_plugins WHERE id = ?`, [r.id]);
    },
    async setSignals(id: string, s: { stars: number | null; forks: number | null; contributors: number | null; last_commit: string | null }): Promise<void> {
      await init();
      await sql.run(`UPDATE store_plugins SET stars = ?, forks = ?, contributors = ?, last_commit = ?, signals_at = ? WHERE id = ?`, [s.stars, s.forks, s.contributors, s.last_commit, nowIso(), id]);
    },
    async markRescan(id: string, upstream: string): Promise<void> {
      await init();
      await sql.run(`UPDATE store_plugins SET upstream_sha = ?, rescan = 'pending' WHERE id = ?`, [upstream, id]);
    },
    async pendingRescans(): Promise<PluginRow[]> {
      await init();
      return (await sql.all(`SELECT ${P_COLS} FROM store_plugins p JOIN store_marketplaces m ON m.id = p.marketplace WHERE p.rescan = 'pending'`)).map(toPlugin);
    },
    async plugin(id: string): Promise<PluginRow | null> {
      await init();
      const r = await sql.all(`SELECT ${P_COLS} FROM store_plugins p JOIN store_marketplaces m ON m.id = p.marketplace WHERE p.id = ?`, [id]);
      return r[0] ? toPlugin(r[0]) : null;
    },
    /** Plugins named `name` the owner can see (optionally in one marketplace), best trust first. */
    async pluginsNamed(name: string, owner: string | null, marketplace?: string): Promise<PluginRow[]> {
      await init();
      const rows = await sql.all(
        `SELECT ${P_COLS} FROM store_plugins p JOIN store_marketplaces m ON m.id = p.marketplace WHERE p.name = ? ${marketplace ? "AND p.marketplace = ?" : ""} AND ${visibleClause(owner)} ORDER BY CASE m.trusted WHEN 'first-party' THEN 0 WHEN 'vetted' THEN 1 ELSE 2 END, p.stars DESC`,
        [name, ...(marketplace ? [marketplace] : []), ...visibleParams(owner)],
      );
      return rows.map(toPlugin);
    },
    /** Search what the owner (or the public) can see. Blocked plugins are listed (with their verdict) only to admins. */
    async search(o: { q?: string; category?: string; marketplace?: string; owner?: string | null; includeBlocked?: boolean; limit?: number }): Promise<PluginRow[]> {
      await init();
      const where: string[] = [visibleClause(o.owner ?? null)];
      const params: unknown[] = [...visibleParams(o.owner ?? null)];
      if (!o.includeBlocked) where.push(`p.status = 'listed'`);
      if (o.category) {
        where.push(`p.category = ?`);
        params.push(o.category);
      }
      if (o.marketplace) {
        where.push(`p.marketplace = ?`);
        params.push(o.marketplace);
      }
      if (o.q?.trim()) {
        const terms = o.q.trim().toLowerCase().split(/\s+/).slice(0, 6);
        for (const t of terms) {
          where.push(`(lower(p.name) LIKE ? OR lower(p.description) LIKE ? OR lower(p.keywords) LIKE ? OR lower(p.category) LIKE ?)`);
          const like = `%${t.replace(/[%_]/g, "")}%`;
          params.push(like, like, like, like);
        }
      }
      const rows = await sql.all(
        `SELECT ${P_COLS} FROM store_plugins p JOIN store_marketplaces m ON m.id = p.marketplace WHERE ${where.join(" AND ")} ORDER BY CASE m.trusted WHEN 'first-party' THEN 0 WHEN 'vetted' THEN 1 ELSE 2 END, COALESCE(p.stars, 0) DESC, p.name LIMIT ${Math.min(500, Math.max(1, o.limit ?? 200))}`,
        params,
      );
      return rows.map(toPlugin);
    },
    async categories(): Promise<{ category: string; n: number }[]> {
      await init();
      const rows = await sql.all(
        `SELECT COALESCE(NULLIF(p.category, ''), 'other') AS category, COUNT(*) AS n FROM store_plugins p JOIN store_marketplaces m ON m.id = p.marketplace WHERE m.trusted IN ${PUBLIC_TRUST} AND p.status = 'listed' GROUP BY 1 ORDER BY n DESC`,
      );
      return rows.map((r) => ({ category: String(r.category), n: Number(r.n) }));
    },
    async pluginsOf(marketplace: string): Promise<PluginRow[]> {
      await init();
      return (await sql.all(`SELECT ${P_COLS} FROM store_plugins p JOIN store_marketplaces m ON m.id = p.marketplace WHERE p.marketplace = ? ORDER BY p.name`, [marketplace])).map(toPlugin);
    },

    // ── bundles ──
    async putBundle(sha: string, gz: Uint8Array): Promise<void> {
      await init();
      const r = await sql.all(`SELECT 1 FROM store_bundles WHERE sha = ?`, [sha]);
      if (r.length) return;
      await sql.run(`INSERT INTO store_bundles (sha, data, bytes, created_at) VALUES (?, ?, ?, ?)`, [sha, Buffer.from(gz).toString("base64"), gz.length, nowIso()]);
    },
    async bundle(sha: string): Promise<Uint8Array | null> {
      await init();
      const r = await sql.all(`SELECT data FROM store_bundles WHERE sha = ?`, [sha]);
      return r[0] ? new Uint8Array(Buffer.from(String(r[0].data), "base64")) : null;
    },

    // ── installs ──
    async installs(owner: string): Promise<InstallRow[]> {
      await init();
      return (await sql.all(`SELECT * FROM store_installs WHERE owner = ? ORDER BY name`, [owner])).map(toInstall);
    },
    async install(owner: string, name: string): Promise<InstallRow | null> {
      await init();
      const r = await sql.all(`SELECT * FROM store_installs WHERE owner = ? AND name = ?`, [owner, name]);
      return r[0] ? toInstall(r[0]) : null;
    },
    async putInstall(i: Omit<InstallRow, "installed_at">): Promise<void> {
      await init();
      await sql.run(`DELETE FROM store_installs WHERE owner = ? AND name = ?`, [i.owner, i.name]);
      await sql.run(
        `INSERT INTO store_installs (owner, name, plugin_id, marketplace, version, commit_sha, bundle_sha, verdict, forced, enabled, components, requires, installed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [i.owner, i.name, i.plugin_id, i.marketplace, i.version, i.commit_sha, i.bundle_sha, i.verdict, i.forced ? 1 : 0, i.enabled ? 1 : 0, JSON.stringify(i.components), JSON.stringify(i.requires), nowIso()],
      );
    },
    async removeInstall(owner: string, name: string): Promise<boolean> {
      await init();
      const had = await this.install(owner, name);
      if (!had) return false;
      await sql.run(`DELETE FROM store_installs WHERE owner = ? AND name = ?`, [owner, name]);
      await sql.run(`DELETE FROM store_env WHERE owner = ? AND plugin = ?`, [owner, name]);
      return true;
    },
    async installCount(pluginId: string): Promise<number> {
      await init();
      const r = await sql.all(`SELECT COUNT(*) AS n FROM store_installs WHERE plugin_id = ?`, [pluginId]);
      return Number(r[0]?.n ?? 0);
    },

    // ── env (sealed) ──
    async setEnv(owner: string, plugin: string, key: string, value: string | null): Promise<void> {
      await init();
      await sql.run(`DELETE FROM store_env WHERE owner = ? AND plugin = ? AND key = ?`, [owner, plugin, key]);
      if (value === null) return;
      await sql.run(`INSERT INTO store_env (owner, plugin, key, value, updated_at) VALUES (?, ?, ?, ?, ?)`, [owner, plugin, key, sealSecret(opts.key, value, envAad(owner, plugin, key)), nowIso()]);
    },
    async envKeys(owner: string, plugin: string): Promise<string[]> {
      await init();
      return (await sql.all(`SELECT key FROM store_env WHERE owner = ? AND plugin = ? ORDER BY key`, [owner, plugin])).map((r) => String(r.key));
    },
    /** The plaintext env for ONE plugin of ONE owner (only for that plugin's runs). Rows that do not open are skipped. */
    async envFor(owner: string, plugin: string): Promise<Record<string, string>> {
      await init();
      const out: Record<string, string> = {};
      if (!opts.key) return out;
      for (const r of await sql.all(`SELECT key, value FROM store_env WHERE owner = ? AND plugin = ?`, [owner, plugin])) {
        const v = openSecret(opts.key, String(r.value), envAad(owner, plugin, String(r.key)));
        if (v !== null) out[String(r.key)] = v;
      }
      return out;
    },
  };
}

export type StoreDb = ReturnType<typeof createStoreDb>;
