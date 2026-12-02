// What each `/plugin …` store command does, as plain text the chat shows.
// The same functions back the REST API, the MCP tools and the CLI.

import type { StoreCommand } from "./commands";
import { STORE_HELP } from "./commands";
import type { InstallRow, MarketplaceRow, PluginRow, StoreDb } from "./db";
import { ingestMarketplace, IngestError, parseMarketplaceInput, sourceKey, type IngestDeps } from "./ingest";
import { reportText } from "./scan";
import { runPolicy } from "./policy";

export const MAX_USER_MARKETPLACES = 20;
export const MAX_USER_MARKETPLACE_PLUGINS = 50;

export type ServiceCtx = {
  owner: string;
  /** Can this person pay for network runs (CoinPay account)? */
  canRun: boolean;
  site: string;
  ingest: Omit<IngestDeps, "db">;
  db: StoreDb;
  /** Add a remote MCP server as one of the person's chat plugins; returns a one-line outcome. */
  addMcp?: (url: string, title: string) => Promise<string>;
  /** The person's chat plugins (remote MCP servers), for `/plugin ls` from a client that does not answer it itself. */
  listMcp?: () => Promise<string>;
  onProgress?: (line: string) => void;
};

const short = (sha: string | null | undefined) => (sha ? sha.slice(0, 12) : "?");
const k = (n: number | null) => (n === null ? "?" : n >= 10_000 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
const badge = (t?: string) => (t === "first-party" ? "first-party" : t === "vetted" ? "vetted" : "user");

export const storeUrl = (site: string, p: { name: string; marketplace: string }) => `${site}/store/${encodeURIComponent(p.name)}${p.marketplace ? `?m=${encodeURIComponent(p.marketplace)}` : ""}`;

export function invocations(c: Pick<PluginRow, "components">): string[] {
  const out: string[] = [];
  for (const s of c.components.skills) if (s.userInvocable) out.push(`/${s.name}${s.argumentHint ? ` ${s.argumentHint.replace(/^\/?\S+\s+/, "").slice(0, 60)}` : ""}`);
  for (const cmd of c.components.commands) out.push(`/${cmd.name}${cmd.argumentHint ? ` ${cmd.argumentHint.slice(0, 60)}` : ""}`);
  return out;
}

function needsLine(p: Pick<PluginRow, "requires">): string {
  const r = p.requires;
  const parts: string[] = [];
  if (r.bins.length) parts.push(`bins ${r.bins.join(", ")}`);
  if (r.network) parts.push("network");
  if (r.env.length) parts.push(`env ${r.env.join(", ")}`);
  if (r.optional_env.length) parts.push(`optional env ${r.optional_env.slice(0, 8).join(", ")}${r.optional_env.length > 8 ? ` +${r.optional_env.length - 8}` : ""}`);
  return parts.join("; ") || "nothing";
}

export function pluginLine(p: PluginRow): string {
  return `${`${p.name}@${p.marketplace}`.padEnd(34)} ${`★${k(p.stars)}`.padEnd(7)} ${p.verdict.padEnd(5)} ${badge(p.trusted).padEnd(11)} ${(p.description ?? "").replace(/\s+/g, " ").slice(0, 90)}`;
}

export async function runStoreCommand(cmd: StoreCommand, ctx: ServiceCtx): Promise<string> {
  try {
    switch (cmd.verb) {
      case "help":
        return `${cmd.error ? `// ${cmd.error}\n\n` : ""}${STORE_HELP}`;
      case "search":
        return await search(ctx, cmd.q);
      case "info":
        return await info(ctx, cmd.name, cmd.marketplace);
      case "install":
        return await install(ctx, cmd.name, cmd.marketplace, cmd.force);
      case "uninstall":
        return (await ctx.db.removeInstall(ctx.owner, cmd.name)) ? `// uninstalled ${cmd.name} (its env vars were deleted too). MCP servers it added stay in /plugin ls; remove them with /plugin rm <name>.` : `// ${cmd.name} is not installed (/plugin list shows yours)`;
      case "list":
        return await listInstalled(ctx);
      case "env":
        return await envInfo(ctx, cmd.name, cmd.clear);
      case "marketplace-list":
        return await marketplaceList(ctx);
      case "marketplace-add":
        return await marketplaceAdd(ctx, cmd.source);
      case "marketplace-remove":
        return await marketplaceRemove(ctx, cmd.name);
      case "marketplace-update":
        return await marketplaceUpdate(ctx, cmd.name);
    }
  } catch (e) {
    if (e instanceof IngestError) return `// ${e.message}`;
    throw e;
  }
}

async function search(ctx: ServiceCtx, q: string): Promise<string> {
  const rows = await ctx.db.search({ q, owner: ctx.owner, limit: 25 });
  if (!rows.length) return `// nothing in the store matches "${q}". Browse ${ctx.site}/store, or add a marketplace: /plugin marketplace add <owner/repo>`;
  return [`${q ? `store results for "${q}"` : "top of the c0mpute plugin store"} (${rows.length}):`, ...rows.map(pluginLine), "", "install: /plugin install <name>   details: /plugin info <name>"].join("\n");
}

async function pick(ctx: ServiceCtx, name: string, marketplace: string | null): Promise<{ p: PluginRow; others: PluginRow[] } | string> {
  const rows = await ctx.db.pluginsNamed(name, ctx.owner, marketplace ?? undefined);
  if (!rows.length) {
    const near = (await ctx.db.search({ q: name, owner: ctx.owner, limit: 5 })).map((r) => `${r.name}@${r.marketplace}`);
    return `// no plugin named ${name}${marketplace ? `@${marketplace}` : ""} in the store or your marketplaces.${near.length ? ` Did you mean: ${near.join(", ")}?` : ""} Add a marketplace with /plugin marketplace add <owner/repo>.`;
  }
  return { p: rows[0], others: rows.slice(1) };
}

async function info(ctx: ServiceCtx, name: string, marketplace: string | null): Promise<string> {
  const r = await pick(ctx, name, marketplace);
  if (typeof r === "string") return r;
  const { p, others } = r;
  const lines = [
    `${p.name} ${p.version ?? ""} (${p.kind}) from ${p.marketplace} [${badge(p.trusted)}]`,
    p.description ?? "",
    `repo: ${p.repo ? `https://github.com/${p.repo}${p.path ? `/tree/${p.commit_sha}/${p.path}` : ""}` : "?"}  pinned ${short(p.commit_sha)}`,
    `★ ${k(p.stars)}  forks ${k(p.forks)}  contributors ${k(p.contributors)}  license ${p.license ?? "?"}  last commit ${p.last_commit?.slice(0, 10) ?? "?"}`,
    `needs: ${needsLine(p)}`,
    invocations(p).length ? `commands: ${invocations(p).join("  ")}` : "",
    p.components.mcp.length ? `MCP servers: ${p.components.mcp.map((m) => `${m.name} (${m.transport === "stdio" ? "local, desktop only" : m.url})`).join(", ")}` : "",
    p.scan ? reportText(p.scan) : "scan: none",
    p.rescan === "pending" ? `upstream moved to ${short(p.upstream_sha)}: a re-scan is pending (installs stay on ${short(p.commit_sha)})` : "",
    p.verdict === "block" ? "not installable: blocked by the scan" : `install: /plugin install ${p.name}@${p.marketplace}${p.verdict === "warn" ? " --force" : ""}`,
    `report: ${storeUrl(ctx.site, p)}`,
    others.length ? `also in: ${others.map((o) => `${o.name}@${o.marketplace}`).join(", ")}` : "",
  ];
  return lines.filter(Boolean).join("\n");
}

async function install(ctx: ServiceCtx, name: string, marketplace: string | null, force: boolean): Promise<string> {
  const r = await pick(ctx, name, marketplace);
  if (typeof r === "string") return r;
  const { p, others } = r;
  if (p.verdict === "block" || p.status === "blocked") return `// ${p.name}@${p.marketplace} is blocked by the security scan and cannot be installed.\n${p.scan ? reportText(p.scan) : ""}`;
  if (!p.bundle_sha) return `// ${p.name}@${p.marketplace} has no stored files yet; try again after the next scan`;
  if (p.verdict === "warn" && !force) {
    return [`// ${p.name}@${p.marketplace} needs your confirmation: the scan raised warnings.`, p.scan ? reportText(p.scan, 20) : "", `full report: ${storeUrl(ctx.site, p)}`, `to install it anyway: /plugin install ${p.name}@${p.marketplace} --force`].filter(Boolean).join("\n");
  }
  const existing = await ctx.db.install(ctx.owner, p.name);
  if (existing && existing.plugin_id !== p.id) return `// you already have a different ${p.name} installed (${existing.marketplace}); /plugin uninstall ${p.name} first`;
  await ctx.db.putInstall({
    owner: ctx.owner,
    name: p.name,
    plugin_id: p.id,
    marketplace: p.marketplace,
    version: p.version,
    commit_sha: p.commit_sha,
    bundle_sha: p.bundle_sha,
    verdict: p.verdict,
    forced: p.verdict === "warn" && force,
    enabled: true,
    components: p.components,
    requires: p.requires,
  });
  const out = [`// installed ${p.name}${p.version ? ` ${p.version}` : ""} from ${p.marketplace} (pinned ${short(p.commit_sha)}, scan ${p.verdict.toUpperCase()}${p.verdict === "warn" ? ", installed with --force" : ""})`];
  if (existing) out[0] = out[0].replace("installed", existing.commit_sha === p.commit_sha ? "reinstalled" : `updated ${short(existing.commit_sha)} ->`);
  const inv = invocations(p);
  if (inv.length) out.push(`use it: ${inv.join("  ")}`);
  const modelSkills = p.components.skills.filter((s) => s.modelInvocable);
  if (modelSkills.length) out.push(`the model also sees ${modelSkills.map((s) => s.name).join(", ")} and can load ${modelSkills.length > 1 ? "them" : "it"} when a question matches`);
  for (const m of p.components.mcp) {
    if (m.transport === "stdio") out.push(`MCP ${m.name}: a local (stdio) server: desktop only, not added to web chat`);
    else if (ctx.addMcp && m.url) out.push(`MCP ${m.name} (${m.url}): ${await ctx.addMcp(m.url, `${p.name} ${m.name}`).catch((e) => `not added (${e instanceof Error ? e.message : e})`)}`);
  }
  if (p.components.agents.length) out.push(`agents (${p.components.agents.map((a) => a.name).join(", ")}): listed only; c0mpute chat has no sub-agents yet`);
  if (p.components.hooks.length) out.push(`hooks (${p.components.hooks.length}): desktop only, not run by c0mpute`);
  const pol = runPolicy(p.name);
  if (pol.note) out.push(`on c0mpute: ${pol.note}`);
  const scripts = p.components.skills.some((s) => s.scripts.length);
  if (scripts) out.push(`its scripts run on the c0mpute network when the model calls them, billed to you per run ($0.001 + $0.0001/s, up to 5 min)${ctx.canRun ? "" : "; sign in with CoinPay and top up to run them"}`);
  const env = [...p.requires.env, ...p.requires.optional_env];
  if (env.length) out.push(`env it can use: ${p.requires.env.length ? `required ${p.requires.env.join(", ")}; ` : ""}${p.requires.optional_env.length ? `optional ${p.requires.optional_env.slice(0, 10).join(", ")}` : ""}. Set them (encrypted, only for this plugin's runs) at ${storeUrl(ctx.site, p)}, never in the chat.`);
  if (others.length) out.push(`(also available: ${others.map((o) => `${o.name}@${o.marketplace}`).join(", ")})`);
  return out.join("\n");
}

async function listInstalled(ctx: ServiceCtx): Promise<string> {
  const rows = await ctx.db.installs(ctx.owner);
  const mcp = ctx.listMcp ? await ctx.listMcp().catch(() => "") : "";
  if (!rows.length) return [`// no store plugins installed. /plugin search <query> or browse ${ctx.site}/store`, mcp].filter(Boolean).join("\n\n");
  const lines = ["installed store plugins:"];
  for (const i of rows) {
    const env = await ctx.db.envKeys(ctx.owner, i.name);
    lines.push(`${i.name.padEnd(22)} ${(i.version ?? "").padEnd(9)} ${i.marketplace.padEnd(22)} pinned ${short(i.commit_sha)}  scan ${i.verdict}${i.forced ? " (forced)" : ""}${env.length ? `  env set: ${env.join(", ")}` : ""}`);
    const inv = invocations(i);
    if (inv.length) lines.push(`  ${inv.join("  ")}`);
  }
  if (mcp) lines.push("", mcp);
  return lines.join("\n");
}

async function envInfo(ctx: ServiceCtx, name: string, clear: string | null): Promise<string> {
  const i = await ctx.db.install(ctx.owner, name);
  if (!i) return `// ${name} is not installed`;
  if (clear) {
    await ctx.db.setEnv(ctx.owner, name, clear, null);
    return `// ${clear} removed from ${name}`;
  }
  const set = new Set(await ctx.db.envKeys(ctx.owner, name));
  const row = (k: string, req: boolean) => `  ${k.padEnd(28)} ${req ? "required" : "optional"}  ${set.has(k) ? "set" : "not set"}`;
  const lines = [`${name} env vars (only ever injected into ${name}'s own runs):`, ...i.requires.env.map((k) => row(k, true)), ...i.requires.optional_env.map((k) => row(k, false))];
  for (const k of set) if (!i.requires.env.includes(k) && !i.requires.optional_env.includes(k)) lines.push(`  ${k.padEnd(28)} extra     set`);
  if (lines.length === 1) lines.push("  (it declares none)");
  lines.push(`set or change them at ${storeUrl(ctx.site, { name, marketplace: i.marketplace })} (or PUT /api/v1/store/installed/${name}/env); never type a secret into the chat`);
  return lines.join("\n");
}

function mktLine(m: MarketplaceRow & { mine?: boolean }): string {
  return `${m.id.padEnd(26)} ${badge(m.trusted).padEnd(11)} ${String(m.plugin_count).padStart(3)} plugins  ${m.repo ? `github.com/${m.repo}` : m.source}  @${short(m.commit_sha)}${m.upstream_sha ? `  (upstream ${short(m.upstream_sha)}: re-scan pending)` : ""}`;
}

async function marketplaceList(ctx: ServiceCtx): Promise<string> {
  const rows = await ctx.db.marketplaces(ctx.owner);
  if (!rows.length) return "// no marketplaces yet";
  return ["marketplaces (c0mpute store first; yours marked user):", ...rows.map(mktLine), "", "add one: /plugin marketplace add <owner/repo>"].join("\n");
}

async function marketplaceAdd(ctx: ServiceCtx, raw: string): Promise<string> {
  const input = parseMarketplaceInput(raw);
  if (!input) return "// usage: /plugin marketplace add <owner/repo | https://github.com/owner/repo | https://…/marketplace.json>";
  const existing = await ctx.db.marketplaceBySource(sourceKey(input));
  if (existing) {
    await ctx.db.linkMarketplace(ctx.owner, existing.id);
    const plugins = await ctx.db.pluginsOf(existing.id);
    return [`// ${existing.id} is already in the store (${badge(existing.trusted)}, pinned ${short(existing.commit_sha)}, scanned): ${plugins.length} plugin(s)`, ...plugins.slice(0, 30).map(pluginLine), "", `install: /plugin install <name>@${existing.id}`].join("\n");
  }
  if ((await ctx.db.linkedCount(ctx.owner)) >= MAX_USER_MARKETPLACES) return `// at most ${MAX_USER_MARKETPLACES} marketplaces per account; remove one first (/plugin marketplace remove <name>)`;
  const res = await ingestMarketplace(input, { trusted: "user", addedBy: ctx.owner, maxPlugins: MAX_USER_MARKETPLACE_PLUGINS, onProgress: ctx.onProgress }, { db: ctx.db, ...ctx.ingest });
  await ctx.db.linkMarketplace(ctx.owner, res.marketplace);
  const plugins = await ctx.db.pluginsOf(res.marketplace);
  const lines = [`// added marketplace ${res.marketplace} (${input.kind === "github" ? `github.com/${input.repo}` : input.url}, pinned ${short(res.commit_sha)}): ${res.plugins.length} plugin(s), each scanned with ThreatCrush`];
  for (const p of plugins) lines.push(pluginLine(p));
  for (const s of res.skipped) lines.push(`  skipped ${s.name}: ${s.reason}`);
  if (plugins.length) lines.push("", `install: /plugin install ${plugins[0].name}${plugins.length > 1 ? `@${res.marketplace}` : ""}`);
  return lines.join("\n");
}

async function marketplaceRemove(ctx: ServiceCtx, name: string): Promise<string> {
  const m = await ctx.db.marketplace(name);
  if (!m) return `// no marketplace ${name} (/plugin marketplace list)`;
  const removed = await ctx.db.unlinkMarketplace(ctx.owner, name);
  if (m.trusted !== "user") return removed ? `// ${name} removed from your list; it stays in the c0mpute store` : `// ${name} is part of the c0mpute store (${badge(m.trusted)}); it cannot be removed, only not used`;
  return removed ? `// removed marketplace ${name}. Plugins you installed from it stay installed (pinned) until you /plugin uninstall them.` : `// ${name} is not one of your marketplaces`;
}

async function marketplaceUpdate(ctx: ServiceCtx, name: string | null): Promise<string> {
  const rows = (await ctx.db.marketplaces(ctx.owner)).filter((m) => (name ? m.id === name : m.mine));
  if (!rows.length) return name ? `// no marketplace ${name} you can update` : "// you have not added any marketplaces (the c0mpute store updates itself after review)";
  const out: string[] = [];
  for (const m of rows) {
    if (m.trusted !== "user") {
      out.push(`// ${m.id} is reviewed by c0mpute: new upstream commits are re-scanned before they are listed${m.upstream_sha ? ` (pending: ${short(m.upstream_sha)})` : " (up to date)"}`);
      continue;
    }
    const input = m.repo ? ({ kind: "github", repo: m.repo } as const) : parseMarketplaceInput(m.source.replace(/^url:/, ""));
    if (!input) {
      out.push(`// ${m.id}: cannot update from ${m.source}`);
      continue;
    }
    const before = m.commit_sha;
    const res = await ingestMarketplace(input, { trusted: "user", addedBy: m.added_by, maxPlugins: MAX_USER_MARKETPLACE_PLUGINS, onProgress: ctx.onProgress }, { db: ctx.db, ...ctx.ingest });
    out.push(`// ${m.id}: ${before === res.commit_sha ? "already at" : `${short(before)} ->`} ${short(res.commit_sha)}, ${res.plugins.length} plugin(s) re-scanned (${res.plugins.map((p) => `${p.name} ${p.verdict}`).join(", ")}). Installed plugins stay pinned; reinstall to move.`);
  }
  return out.join("\n");
}

/** Installed rows for one owner, enabled only (chat injection, runner). */
export const activeInstalls = async (db: StoreDb, owner: string): Promise<InstallRow[]> => (await db.installs(owner)).filter((i) => i.enabled);
