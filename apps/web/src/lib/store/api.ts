// What the store's API and pages show about a plugin. Never the bundle bytes,
// never an owner's env values.

import type { PluginRow } from "./db";
import { invocations, storeUrl } from "./service";

export function installCommand(p: Pick<PluginRow, "name" | "marketplace" | "verdict">, unique = true): string {
  return `/plugin install ${p.name}${unique ? "" : `@${p.marketplace}`}${p.verdict === "warn" ? " --force" : ""}`;
}

export function publicPlugin(p: PluginRow, site: string, o: { full?: boolean; unique?: boolean } = {}) {
  return {
    id: p.id,
    name: p.name,
    marketplace: p.marketplace,
    trusted: p.trusted ?? "user",
    version: p.version,
    kind: p.kind,
    description: p.description,
    category: p.category || "other",
    license: p.license,
    keywords: p.keywords,
    author: p.author,
    homepage: p.homepage,
    repo: p.repo ? `https://github.com/${p.repo}` : null,
    path: p.path,
    commit_sha: p.commit_sha,
    stars: p.stars,
    forks: p.forks,
    contributors: p.contributors,
    last_commit: p.last_commit,
    requires: p.requires,
    has_hooks: p.has_hooks,
    verdict: p.verdict,
    status: p.status,
    rescan_pending: p.rescan === "pending" ? { upstream_sha: p.upstream_sha } : null,
    install_command: p.verdict === "block" ? null : installCommand(p, o.unique !== false),
    commands: invocations(p),
    skills: p.components.skills.map((s) => ({ name: s.name, description: s.description, user_invocable: s.userInvocable, scripts: s.scripts.length, references: s.references.length })),
    slash_commands: p.components.commands.map((c) => ({ name: c.name, description: c.description })),
    agents: p.components.agents.map((a) => ({ name: a.name, description: a.description })),
    mcp_servers: p.components.mcp.map((m) => ({ name: m.name, transport: m.transport, url: m.url ?? null, desktop_only: m.transport === "stdio" })),
    hooks: p.components.hooks,
    files: p.files_count,
    bundle_bytes: p.bundle_bytes,
    scan: p.scan ? (o.full ? p.scan : { verdict: p.scan.verdict, reasons: p.scan.reasons, summary: p.scan.summary, scanned_at: p.scan.scanned_at }) : null,
    url: storeUrl(site, p),
    api_url: `${site}/api/v1/store/plugins/${encodeURIComponent(p.name)}?m=${encodeURIComponent(p.marketplace)}`,
    updated_at: p.updated_at,
  };
}
