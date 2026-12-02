// Plugin marketplace manifests: the public interchange format agent plugin
// marketplaces use (a repo with `.claude-plugin/marketplace.json`, plugins with
// `.claude-plugin/plugin.json`, `skills/<name>/SKILL.md`, `commands/*.md`,
// `agents/*.md`, `.mcp.json`, hooks), plus plain skill repos (a root SKILL.md,
// or skills/*/SKILL.md with no manifest at all). Everything here is pure: it
// reads a file tree (path -> bytes) and never touches the network, a disk or a
// process, and it never runs anything it reads. All of it is untrusted data.

import { splitFrontMatter, str, strList, type Yaml } from "./frontmatter";

export type FileTree = Map<string, Uint8Array>;

export type PluginSource =
  | { type: "path"; path: string }
  | { type: "github"; repo: string; ref?: string; sha?: string; path?: string }
  | { type: "unsupported"; reason: string };

export type Person = { name: string; email?: string; url?: string };

export type MarketplaceEntry = {
  name: string;
  source: PluginSource;
  description: string;
  version: string;
  category: string;
  author: Person | null;
  homepage: string;
  license: string;
  keywords: string[];
  /** Fields a marketplace entry may carry for a plugin without its own plugin.json. */
  inline: Record<string, unknown>;
};

export type Marketplace = { name: string; owner: Person | null; description: string; plugins: MarketplaceEntry[]; synthesized: boolean };

export type SkillDef = {
  name: string;
  description: string;
  /** The skill folder, relative to the plugin root ("." for a root SKILL.md). */
  dir: string;
  argumentHint: string;
  allowedTools: string[];
  /** Typed as /<name> by a person (default true). */
  userInvocable: boolean;
  /** Only a person may start it; the model is not offered it. */
  modelInvocable: boolean;
  env: string[];
  optionalEnv: string[];
  bins: string[];
  scripts: string[];
  references: string[];
};

export type CommandDef = { name: string; description: string; argumentHint: string; allowedTools: string[]; file: string };
export type AgentDef = { name: string; description: string; file: string };
export type McpServerDef = { name: string; transport: "http" | "sse" | "stdio"; url?: string; command?: string; args?: string[]; env: string[] };
export type HookDef = { event: string; type: string; command: string };

export type Requires = { bins: string[]; env: string[]; optional_env: string[]; network: boolean };

export type PluginKind = "skill" | "commands" | "mcp" | "agents" | "hooks" | "mixed" | "empty";

export type PluginBuild = {
  name: string;
  version: string;
  description: string;
  category: string;
  license: string;
  keywords: string[];
  author: Person | null;
  homepage: string;
  kind: PluginKind;
  skills: SkillDef[];
  commands: CommandDef[];
  agents: AgentDef[];
  mcp: McpServerDef[];
  hooks: HookDef[];
  requires: Requires;
  /** Kept files, relative to the plugin root. */
  files: FileTree;
  skipped: { path: string; reason: string }[];
  warnings: string[];
};

export const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const MAX_FILE_BYTES = 512 * 1024;
export const MAX_BINARY_BYTES = 64 * 1024;
export const MAX_PLUGIN_BYTES = 12 * 1024 * 1024;
export const MAX_PLUGIN_FILES = 1500;

const dec = new TextDecoder("utf-8", { fatal: false });
export const text = (b: Uint8Array | undefined) => (b ? dec.decode(b) : "");

export class ManifestError extends Error {}

function jsonOf(files: FileTree, path: string): Record<string, unknown> | null {
  const b = files.get(path);
  if (!b) return null;
  try {
    const v = JSON.parse(text(b).replace(/^\uFEFF/, ""));
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch (e) {
    throw new ManifestError(`${path}: not valid JSON (${e instanceof Error ? e.message : e})`);
  }
}

const s = (v: unknown, max = 2000) => (typeof v === "string" ? v.trim().slice(0, max) : typeof v === "number" ? String(v) : "");
const list = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => s(x, 200)).filter(Boolean).slice(0, 50) : typeof v === "string" && v.trim() ? [v.trim()] : []);

function person(v: unknown): Person | null {
  if (typeof v === "string" && v.trim()) return { name: v.trim().slice(0, 200) };
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const name = s(o.name, 200);
  if (!name) return null;
  const p: Person = { name };
  if (s(o.email, 200)) p.email = s(o.email, 200);
  if (s(o.url, 300)) p.url = s(o.url, 300);
  return p;
}

/** Normalize a slug-ish name to what we key plugins by. */
export function cleanName(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "")
    .slice(0, 64);
}

/** "owner/repo" from a GitHub URL or "owner/repo" text, or null. */
export function githubRepo(raw: string): { repo: string; ref?: string; path?: string } | null {
  const t = raw.trim().replace(/\.git$/, "").replace(/\/$/, "");
  let m = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:\/tree\/([^/]+)(?:\/(.+))?)?$/.exec(t);
  if (m) return { repo: `${m[1]}/${m[2]}`, ...(m[3] ? { ref: m[3] } : {}), ...(m[4] ? { path: m[4] } : {}) };
  m = /^git@github\.com:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(t);
  if (m) return { repo: `${m[1]}/${m[2]}` };
  m = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(t);
  if (m && !m[1].startsWith(".")) return { repo: `${m[1]}/${m[2]}` };
  return null;
}

const SHA_RE = /^[0-9a-f]{40}$/;

export function parseSource(v: unknown): PluginSource {
  if (typeof v === "string") {
    const t = v.trim();
    // A string source is a path in the marketplace repo; only a URL names another repo.
    if (!/^(https?:\/\/|git@)/.test(t)) return { type: "path", path: t || "." };
    const gh = githubRepo(t);
    if (gh) return { type: "github", ...gh };
    return { type: "unsupported", reason: `source ${t.slice(0, 80)} is not a path or a GitHub repository` };
  }
  if (!v || typeof v !== "object") return { type: "unsupported", reason: "source is missing" };
  const o = v as Record<string, unknown>;
  const kind = s(o.source, 40);
  const ref = s(o.ref, 200) || undefined;
  const sha = SHA_RE.test(s(o.sha, 40)) ? s(o.sha, 40) : undefined;
  const path = s(o.path, 300) || undefined;
  if (kind === "github") {
    const gh = githubRepo(s(o.repo, 200));
    if (!gh) return { type: "unsupported", reason: "github source without owner/repo" };
    return { type: "github", repo: gh.repo, ...(ref ? { ref } : {}), ...(sha ? { sha } : {}), ...(path ? { path } : {}) };
  }
  if (kind === "url" || kind === "git" || kind === "git-subdir") {
    const gh = githubRepo(s(o.url, 300));
    if (!gh) return { type: "unsupported", reason: `${kind} sources are fetched from GitHub only (no git binary on our side): ${s(o.url, 80)}` };
    return { type: "github", repo: gh.repo, ...(ref ? { ref } : {}), ...(sha ? { sha } : {}), ...(path ? { path } : {}) };
  }
  if (kind === "npm") return { type: "unsupported", reason: "npm plugin sources are not supported yet" };
  return { type: "unsupported", reason: `unknown source type ${kind || "(none)"}` };
}

export function parseMarketplaceJson(raw: string): Marketplace {
  let v: unknown;
  try {
    v = JSON.parse(String(raw).replace(/^\uFEFF/, ""));
  } catch (e) {
    throw new ManifestError(`marketplace.json is not valid JSON (${e instanceof Error ? e.message : e})`);
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new ManifestError("marketplace.json must be an object");
  const o = v as Record<string, unknown>;
  const name = cleanName(s(o.name, 100));
  if (!name) throw new ManifestError("marketplace.json needs a name");
  if (!Array.isArray(o.plugins)) throw new ManifestError("marketplace.json needs a plugins array");
  const meta = (o.metadata && typeof o.metadata === "object" ? o.metadata : {}) as Record<string, unknown>;
  const pluginRoot = s(meta.pluginRoot, 200);
  const plugins: MarketplaceEntry[] = [];
  const seen = new Set<string>();
  for (const p of o.plugins.slice(0, 500)) {
    if (!p || typeof p !== "object") continue;
    const e = p as Record<string, unknown>;
    const pname = cleanName(s(e.name, 100));
    if (!pname || seen.has(pname)) continue;
    seen.add(pname);
    let source = parseSource(e.source ?? ".");
    if (source.type === "path" && pluginRoot && !source.path.startsWith("./") && !source.path.startsWith("../") && source.path !== ".") {
      source = { type: "path", path: `${pluginRoot.replace(/\/$/, "")}/${source.path}` };
    }
    const inline: Record<string, unknown> = {};
    for (const k of ["commands", "agents", "skills", "hooks", "mcpServers", "strict"]) if (k in e) inline[k] = e[k];
    plugins.push({
      name: pname,
      source,
      description: s(e.description, 1000),
      version: s(e.version, 40),
      category: cleanName(s(e.category, 60)),
      author: person(e.author),
      homepage: s(e.homepage, 300),
      license: s(e.license, 60),
      keywords: [...list(e.keywords), ...list(e.tags)].slice(0, 30),
      inline,
    });
  }
  return { name, owner: person(o.owner), description: s(o.description, 1000) || s(meta.description, 1000), plugins, synthesized: false };
}

/** Join a relative path onto a directory, refusing anything that climbs out. */
export function joinPath(dir: string, rel: string): string | null {
  const parts = `${dir}/${rel}`.split("/");
  const out: string[] = [];
  for (const p of parts) {
    if (!p || p === ".") continue;
    if (p === "..") {
      if (!out.length) return null;
      out.pop();
      continue;
    }
    out.push(p);
  }
  return out.join("/");
}

const under = (path: string, dir: string) => (dir === "" ? true : path === dir || path.startsWith(`${dir}/`));
const rel = (path: string, dir: string) => (dir === "" ? path : path === dir ? "" : path.slice(dir.length + 1));

/** The marketplace in a repo, or one we make for a single plugin / plain skill repo. */
export function readMarketplace(files: FileTree, repoName: string): Marketplace {
  const raw = files.get(".claude-plugin/marketplace.json");
  if (raw) return parseMarketplaceJson(text(raw));
  const base = cleanName(repoName.split("/").pop() ?? repoName) || "plugin";
  const pj = jsonOf(files, ".claude-plugin/plugin.json");
  if (pj) {
    const name = cleanName(s(pj.name, 100)) || base;
    return { name: base, owner: person(pj.author), description: s(pj.description, 1000), plugins: [entryFromPluginJson(name, pj)], synthesized: true };
  }
  // Plain skill repos: a root SKILL.md, or skills/<x>/SKILL.md, or a folder per skill.
  if (files.has("SKILL.md")) {
    const fm = splitFrontMatter(text(files.get("SKILL.md")));
    const name = cleanName(str(fm.data.name)) || base;
    return { name: base, owner: null, description: str(fm.data.description), plugins: [{ ...blankEntry(name), description: str(fm.data.description) }], synthesized: true };
  }
  const skillDirs = [...files.keys()].filter((p) => /^(skills\/|\.claude\/skills\/)?[^/]+\/SKILL\.md$/.test(p));
  if (skillDirs.length) return { name: base, owner: null, description: "", plugins: [blankEntry(base)], synthesized: true };
  if ([...files.keys()].some((p) => /^commands\/.+\.md$/.test(p) || p === ".mcp.json" || /^agents\/[^/]+\.md$/.test(p)))
    return { name: base, owner: null, description: "", plugins: [blankEntry(base)], synthesized: true };
  throw new ManifestError("no plugin here: no .claude-plugin/marketplace.json, .claude-plugin/plugin.json, SKILL.md, skills/, commands/, agents/ or .mcp.json");
}

export function blankEntry(name: string): MarketplaceEntry {
  return { name, source: { type: "path", path: "." }, description: "", version: "", category: "", author: null, homepage: "", license: "", keywords: [], inline: {} };
}

function entryFromPluginJson(name: string, pj: Record<string, unknown>): MarketplaceEntry {
  return {
    ...blankEntry(name),
    description: s(pj.description, 1000),
    version: s(pj.version, 40),
    author: person(pj.author),
    homepage: s(pj.homepage, 300) || s(pj.repository, 300),
    license: s(pj.license, 60),
    keywords: list(pj.keywords),
  };
}

// ── one plugin ────────────────────────────────────────────────────────────

const KEEP_DIRS = ["skills", ".claude/skills", "commands", "agents", "hooks", "scripts", "bin", "references", "templates", "assets", "lib", ".claude-plugin"];
const KEEP_ROOT_FILES = /^(SKILL\.md|README(\.md)?|LICEN[CS]E(\.\w+)?|COPYING|\.mcp\.json|requirements\.txt|pyproject\.toml|package\.json|setup\.py|NOTICE)$/i;
const DROP_SEGMENT = /(^|\/)(tests?|__tests__|fixtures|__pycache__|node_modules|\.git|\.github|\.venv|venv|dist-tests|docs)(\/|$)/;
const TEXT_EXT = /\.(md|markdown|txt|py|pyi|js|mjs|cjs|ts|tsx|jsx|sh|bash|zsh|fish|json|jsonc|ya?ml|toml|ini|cfg|conf|env\.example|csv|tsv|html?|css|xml|svg|rb|go|rs|java|kt|php|lua|pl|r|sql|graphql|tmpl|tpl|j2|jinja|mustache|hbs|lock)$/i;

export function isTextFile(path: string, b: Uint8Array): boolean {
  if (TEXT_EXT.test(path) || /(^|\/)(Makefile|Dockerfile|LICENSE|COPYING|NOTICE|README)$/.test(path)) {
    for (let i = 0; i < Math.min(b.length, 8192); i++) if (b[i] === 0) return false;
    return true;
  }
  return false;
}

/** Read-time filter for a repo tarball: what selectFiles could ever keep (so nothing else is held in memory). */
export function worthKeeping(path: string, size: number): boolean {
  if (size > MAX_FILE_BYTES || DROP_SEGMENT.test(path)) return false;
  return TEXT_EXT.test(path) || /(^|\/)(Makefile|Dockerfile|LICEN[CS]E|COPYING|NOTICE|README)$/i.test(path) || size <= MAX_BINARY_BYTES;
}

/** Files of the plugin (relative to its root) we keep, and what we dropped and why. */
export function selectFiles(files: FileTree, root: string): { kept: FileTree; skipped: { path: string; reason: string }[] } {
  const kept: FileTree = new Map();
  const skipped: { path: string; reason: string }[] = [];
  let total = 0;
  const rootHasSkill = files.has(root ? `${root}/SKILL.md` : "SKILL.md");
  const paths = [...files.keys()].filter((p) => under(p, root)).sort();
  // A folder of skills (<root>/<x>/SKILL.md): each <x> is kept whole.
  const skillFolders = new Set(paths.map((p) => rel(p, root)).filter((r) => /^[^/]+\/SKILL\.md$/.test(r)).map((r) => r.split("/")[0]));
  for (const full of paths) {
    const r = rel(full, root);
    if (!r) continue;
    const b = files.get(full)!;
    const top = r.split("/")[0];
    const inKeptDir = KEEP_DIRS.some((d) => r.startsWith(`${d}/`)) || skillFolders.has(top);
    if (!(KEEP_ROOT_FILES.test(r) || inKeptDir || (rootHasSkill && !r.includes("/") && TEXT_EXT.test(r)))) continue;
    if (DROP_SEGMENT.test(r)) continue;
    if (top === "assets" || /\/assets\//.test(r)) {
      if (!isTextFile(r, b) && b.length > MAX_BINARY_BYTES) {
        skipped.push({ path: r, reason: `binary asset over ${MAX_BINARY_BYTES / 1024} KB not stored` });
        continue;
      }
    }
    if (b.length > MAX_FILE_BYTES) {
      skipped.push({ path: r, reason: `over ${MAX_FILE_BYTES / 1024} KB` });
      continue;
    }
    if (!isTextFile(r, b) && b.length > MAX_BINARY_BYTES) {
      skipped.push({ path: r, reason: `binary file over ${MAX_BINARY_BYTES / 1024} KB` });
      continue;
    }
    if (kept.size >= MAX_PLUGIN_FILES || total + b.length > MAX_PLUGIN_BYTES) {
      skipped.push({ path: r, reason: "plugin size cap reached" });
      continue;
    }
    total += b.length;
    kept.set(r, b);
  }
  return { kept, skipped };
}

function frontMatterOf(files: FileTree, path: string) {
  return splitFrontMatter(text(files.get(path)));
}

function getPath(o: Yaml | undefined, path: string[]): Yaml | undefined {
  let cur: Yaml | undefined = o;
  for (const k of path) {
    if (!cur || typeof cur !== "object" || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, Yaml>)[k];
  }
  return cur;
}

/** Bins / env a SKILL.md declares (several community conventions). */
function declared(data: Record<string, Yaml>) {
  const req = [getPath(data, ["requires"]), getPath(data, ["metadata", "requires"]), getPath(data, ["metadata", "openclaw", "requires"]), getPath(data, ["metadata", "clawdbot", "requires"])];
  const bins = new Set<string>();
  const env = new Set<string>();
  const optional = new Set<string>();
  for (const r of req) {
    for (const b of strList(getPath(r, ["bins"]))) bins.add(b);
    for (const e of strList(getPath(r, ["env"]))) env.add(e);
    for (const e of strList(getPath(r, ["optionalEnv"]))) optional.add(e);
    for (const e of strList(getPath(r, ["optional_env"]))) optional.add(e);
  }
  const primary = str(getPath(data, ["metadata", "openclaw", "primaryEnv"]));
  if (primary) optional.add(primary);
  const ENV = /^[A-Z_][A-Z0-9_]{0,63}$/;
  return {
    bins: [...bins].filter((b) => /^[a-z0-9][a-z0-9._+-]{0,40}$/i.test(b)).slice(0, 20),
    env: [...env].filter((e) => ENV.test(e)).slice(0, 32),
    optionalEnv: [...optional].filter((e) => ENV.test(e) && !env.has(e)).slice(0, 32),
  };
}

const bool = (v: Yaml | undefined, d: boolean) => (typeof v === "boolean" ? v : typeof v === "string" ? !/^(false|no|0)$/i.test(v) : d);

export function readSkill(files: FileTree, dir: string, fallbackName: string): SkillDef | { error: string; dir: string } {
  const path = dir === "." || dir === "" ? "SKILL.md" : `${dir}/SKILL.md`;
  const fm = frontMatterOf(files, path);
  const folder = dir === "." || dir === "" ? fallbackName : (dir.split("/").pop() ?? fallbackName);
  const name = cleanName(str(fm.data.name)) || cleanName(folder);
  const description = str(fm.data.description).replace(/\s+/g, " ").slice(0, 1024);
  if (!name) return { error: "SKILL.md has no usable name", dir };
  if (!description) return { error: `skill ${name}: front matter has no description`, dir };
  const prefix = dir === "." || dir === "" ? "" : `${dir}/`;
  const inDir = [...files.keys()].filter((p) => p.startsWith(prefix) && p !== path).map((p) => p.slice(prefix.length));
  const d = declared(fm.data);
  return {
    name,
    description,
    dir: dir || ".",
    argumentHint: str(fm.data["argument-hint"]).slice(0, 200),
    allowedTools: strList(fm.data["allowed-tools"]).slice(0, 30),
    userInvocable: bool(fm.data["user-invocable"], true),
    modelInvocable: !bool(fm.data["disable-model-invocation"], false),
    env: d.env,
    optionalEnv: d.optionalEnv,
    bins: d.bins,
    scripts: inDir.filter((p) => p.startsWith("scripts/")).slice(0, 500),
    references: inDir.filter((p) => !p.startsWith("scripts/") && /\.(md|txt|markdown)$/i.test(p)).slice(0, 200),
  };
}

function readCommand(files: FileTree, path: string, base: string): CommandDef | null {
  const fm = frontMatterOf(files, path);
  // commands/sub/name.md is /sub:name
  const name = base
    .replace(/\.md$/i, "")
    .split("/")
    .map(cleanName)
    .filter(Boolean)
    .join(":");
  if (!name) return null;
  const firstLine = fm.body.trim().split(/\r?\n/)[0]?.replace(/^#+\s*/, "") ?? "";
  return {
    name,
    description: (str(fm.data.description) || firstLine).replace(/\s+/g, " ").slice(0, 300),
    argumentHint: str(fm.data["argument-hint"]).slice(0, 200),
    allowedTools: strList(fm.data["allowed-tools"]).slice(0, 30),
    file: path,
  };
}

function mcpServers(v: unknown): McpServerDef[] {
  const o = (v && typeof v === "object" && !Array.isArray(v) ? ((v as Record<string, unknown>).mcpServers ?? v) : null) as Record<string, unknown> | null;
  if (!o || typeof o !== "object") return [];
  const out: McpServerDef[] = [];
  for (const [name, cfgRaw] of Object.entries(o).slice(0, 20)) {
    if (!cfgRaw || typeof cfgRaw !== "object") continue;
    const c = cfgRaw as Record<string, unknown>;
    const type = s(c.type, 20).toLowerCase();
    const url = s(c.url, 500);
    const env = c.env && typeof c.env === "object" ? Object.keys(c.env as object).slice(0, 32) : [];
    const headers = c.headers && typeof c.headers === "object" ? Object.values(c.headers as object).map(String) : [];
    for (const h of headers) for (const m of h.matchAll(/\$\{([A-Z_][A-Z0-9_]*)\}/g)) env.push(m[1]);
    if (url && (type === "http" || type === "sse" || type === "streamable-http" || !type)) out.push({ name: cleanName(name) || "mcp", transport: type === "sse" ? "sse" : "http", url, env: [...new Set(env)] });
    else if (s(c.command, 200)) out.push({ name: cleanName(name) || "mcp", transport: "stdio", command: s(c.command, 200), args: list(c.args).slice(0, 30), env });
  }
  return out;
}

function hooksOf(v: unknown): HookDef[] {
  const root = (v && typeof v === "object" ? ((v as Record<string, unknown>).hooks ?? v) : null) as Record<string, unknown> | null;
  if (!root || typeof root !== "object") return [];
  const out: HookDef[] = [];
  for (const [event, groups] of Object.entries(root).slice(0, 30)) {
    if (!Array.isArray(groups)) continue;
    for (const g of groups.slice(0, 20)) {
      const hs = (g && typeof g === "object" ? (g as Record<string, unknown>).hooks : null) as unknown;
      for (const h of Array.isArray(hs) ? hs.slice(0, 20) : []) {
        if (!h || typeof h !== "object") continue;
        const o = h as Record<string, unknown>;
        out.push({ event: event.slice(0, 60), type: s(o.type, 30) || "command", command: s(o.command, 500) || s(o.prompt, 500) });
      }
    }
  }
  return out;
}

const NET_RE = /\b(requests\.|urllib|http\.client|httpx|aiohttp|fetch\(|axios|https?:\/\/|curl |wget |socket\.|net\.connect)/;

/** Build one plugin from the repo tree it lives in (`root` = its folder in that tree, "" for the repo root). */
export function buildPlugin(files: FileTree, root: string, entry: MarketplaceEntry): PluginBuild {
  root = root === "." ? "" : root.replace(/^\.\//, "").replace(/\/$/, "");
  const { kept, skipped } = selectFiles(files, root);
  const warnings: string[] = [];
  const pj = (() => {
    try {
      return jsonOf(kept, ".claude-plugin/plugin.json");
    } catch (e) {
      warnings.push(e instanceof Error ? e.message : String(e));
      return null;
    }
  })();
  const meta: Record<string, unknown> = { ...(entry.inline ?? {}), ...(pj ?? {}) };
  const name = entry.name || cleanName(s(meta.name, 100));

  // Skills: skills/<x>/SKILL.md, .claude/skills/<x>/SKILL.md, extra paths in the manifest, or a root SKILL.md.
  const skillDirs = new Set<string>();
  for (const p of kept.keys()) {
    const m = /^((?:skills|\.claude\/skills)\/[^/]+|[^/]+)\/SKILL\.md$/.exec(p);
    if (m) skillDirs.add(m[1]);
  }
  for (const extra of list(meta.skills)) {
    const d = joinPath("", extra);
    if (d === null) continue;
    if (kept.has(`${d}/SKILL.md`)) skillDirs.add(d);
    for (const p of kept.keys()) {
      const m = new RegExp(`^(${d.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/[^/]+)/SKILL\\.md$`).exec(p);
      if (m) skillDirs.add(m[1]);
    }
  }
  if (kept.has("SKILL.md")) skillDirs.add(".");
  const skills: SkillDef[] = [];
  for (const d of [...skillDirs].sort()) {
    const sk = readSkill(kept, d, name);
    if ("error" in sk) warnings.push(sk.error);
    else if (!skills.some((x) => x.name === sk.name)) skills.push(sk);
  }

  // Commands: commands/**.md plus manifest paths.
  const commandFiles = new Map<string, string>();
  for (const p of kept.keys()) if (/^commands\/.+\.md$/i.test(p)) commandFiles.set(p, p.slice("commands/".length));
  for (const extra of list(meta.commands)) {
    const d = joinPath("", extra);
    if (d === null) continue;
    for (const p of kept.keys()) {
      if (p === d && p.endsWith(".md")) commandFiles.set(p, p.split("/").pop()!);
      else if (p.startsWith(`${d}/`) && p.endsWith(".md")) commandFiles.set(p, p.slice(d.length + 1));
    }
  }
  const commands: CommandDef[] = [];
  for (const [p, base] of [...commandFiles].sort()) {
    const c = readCommand(kept, p, base);
    if (c && !commands.some((x) => x.name === c.name)) commands.push(c);
  }

  const agents: AgentDef[] = [];
  for (const p of [...kept.keys()].sort()) {
    if (!/^agents\/[^/]+\.md$/i.test(p)) continue;
    const fm = frontMatterOf(kept, p);
    agents.push({ name: cleanName(str(fm.data.name)) || cleanName(p.slice(7, -3)), description: str(fm.data.description).replace(/\s+/g, " ").slice(0, 300), file: p });
  }

  let mcp: McpServerDef[] = [];
  try {
    if (meta.mcpServers && typeof meta.mcpServers === "object") mcp = mcpServers(meta.mcpServers);
    else if (typeof meta.mcpServers === "string") {
      const p = joinPath("", meta.mcpServers);
      if (p) mcp = mcpServers(jsonOf(kept, p));
    } else if (kept.has(".mcp.json")) mcp = mcpServers(jsonOf(kept, ".mcp.json"));
  } catch (e) {
    warnings.push(e instanceof Error ? e.message : String(e));
  }

  let hooks: HookDef[] = [];
  try {
    if (meta.hooks && typeof meta.hooks === "object") hooks = hooksOf(meta.hooks);
    else if (typeof meta.hooks === "string") {
      const p = joinPath("", meta.hooks);
      if (p) hooks = hooksOf(jsonOf(kept, p));
    } else if (kept.has("hooks/hooks.json")) hooks = hooksOf(jsonOf(kept, "hooks/hooks.json"));
  } catch (e) {
    warnings.push(e instanceof Error ? e.message : String(e));
  }

  const bins = new Set<string>();
  const env = new Set<string>();
  const optional = new Set<string>();
  for (const sk of skills) {
    sk.bins.forEach((b) => bins.add(b));
    sk.env.forEach((e) => env.add(e));
    sk.optionalEnv.forEach((e) => optional.add(e));
    for (const sc of sk.scripts) {
      if (/\.py$/.test(sc)) bins.add("python3");
      else if (/\.(m?js|cjs|ts)$/.test(sc)) bins.add("node");
      else if (/\.(sh|bash)$/.test(sc)) bins.add("sh");
    }
  }
  for (const m of mcp) m.env.forEach((e) => optional.add(e));
  let network = mcp.length > 0;
  for (const [p, b] of kept) {
    if (network) break;
    if (/\.(py|m?js|cjs|ts|sh|bash)$/.test(p) && NET_RE.test(text(b))) network = true;
  }
  const kinds = [skills.length && "skill", commands.length && "commands", mcp.length && "mcp", agents.length && "agents"].filter(Boolean) as PluginKind[];
  const kind: PluginKind = kinds.length > 1 ? "mixed" : kinds[0] ?? (hooks.length ? "hooks" : "empty");

  return {
    name,
    version: entry.version || s(meta.version, 40) || (skills.length === 1 ? "" : ""),
    description: (entry.description || s(meta.description, 1000) || skills[0]?.description || "").slice(0, 1000),
    category: entry.category || cleanName(s(meta.category, 60)),
    license: entry.license || s(meta.license, 60),
    keywords: entry.keywords.length ? entry.keywords : list(meta.keywords),
    author: entry.author ?? person(meta.author),
    homepage: entry.homepage || s(meta.homepage, 300),
    kind,
    skills,
    commands,
    agents,
    mcp,
    hooks,
    requires: { bins: [...bins].sort(), env: [...env].sort(), optional_env: [...optional].filter((e) => !env.has(e)).sort(), network },
    files: kept,
    skipped,
    warnings,
  };
}

/** Markdown files the model may read as instructions: these go through the agent firewall. */
export function instructionFiles(p: PluginBuild): string[] {
  return [...p.files.keys()].filter((f) => /\.(md|markdown|txt)$/i.test(f) && !/^(README|LICEN[CS]E|CHANGELOG|CONTRIBUTING|CODE_OF_CONDUCT|SECURITY)(\.\w+)?$/i.test(f.split("/").pop() ?? ""));
}

/** Files the code scanner reads. */
export function codeFiles(p: PluginBuild): string[] {
  return [...p.files.keys()].filter((f) => /\.(py|m?js|cjs|ts|tsx|jsx|sh|bash|zsh|rb|go|php|pl|lua|json|ya?ml|toml|ini|cfg|env|html?)$/i.test(f) || /(^|\/)(Dockerfile|Makefile)$/.test(f));
}
