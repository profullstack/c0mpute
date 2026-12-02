#!/usr/bin/env bun
// Backfill the c0mpute plugin store from a vetted candidates file.
//
//   C0MPUTE_STORE_ADMIN_KEY=... bun scripts/store-ingest.ts plugin-candidates.json [--site https://c0mpute.com] [--only repo/name] [--dry-run]
//   C0MPUTE_STORE_ADMIN_KEY=... bun scripts/store-ingest.ts --refresh
//
// Each `include: true` entry is ingested by the site itself (POST
// /api/v1/store/admin/ingest): fetched at the entry's pinned commit_sha,
// parsed and re-scanned on our side (ThreatCrush code scanner + agent
// firewall). Our scan result wins over the candidate's own verdicts. Nothing
// from a plugin is downloaded or run on the machine that runs this script.
// `first_party: true` entries get the first-party badge.

type Candidate = {
  marketplace_repo: string;
  plugin_name: string;
  path_in_repo?: string;
  commit_sha: string;
  category?: string;
  first_party?: boolean;
  include?: boolean;
  stars?: number;
  forks?: number;
  contributors?: number;
  last_commit?: string;
  license?: string;
};

const args = process.argv.slice(2);
const flag = (n: string) => {
  const i = args.indexOf(n);
  return i >= 0 ? args[i + 1] : undefined;
};
const site = (flag("--site") ?? process.env.C0MPUTE_SITE_URL ?? "https://c0mpute.com").replace(/\/$/, "");
const key = process.env.C0MPUTE_STORE_ADMIN_KEY ?? "";
if (!key) {
  console.error("C0MPUTE_STORE_ADMIN_KEY is required (vault c0mpute--prod)");
  process.exit(2);
}

async function post(path: string, body: unknown) {
  const r = await fetch(`${site}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(330_000),
  });
  const j = (await r.json().catch(() => null)) as Record<string, unknown> | null;
  return { status: r.status, json: j };
}

if (args.includes("--refresh")) {
  const r = await post("/api/v1/store/admin/refresh", {});
  console.log(JSON.stringify(r.json, null, 2));
  process.exit(r.status === 200 ? 0 : 1);
}

const file = args.find((a) => a.endsWith(".json"));
if (!file) {
  console.error("usage: bun scripts/store-ingest.ts <candidates.json> [--site URL] [--only repo/name] [--dry-run] | --refresh");
  process.exit(2);
}
const all = (await Bun.file(file).json()) as Candidate[];
const only = flag("--only");
const todo = all.filter((c) => c.include === true && /^[0-9a-f]{40}$/.test(c.commit_sha) && (!only || `${c.marketplace_repo}/${c.plugin_name}` === only));
console.log(`${todo.length} of ${all.length} entries to ingest into ${site}`);
if (args.includes("--dry-run")) {
  for (const c of todo) console.log(`  ${c.marketplace_repo}@${c.commit_sha.slice(0, 12)} ${c.plugin_name} (${c.path_in_repo ?? "."})${c.first_party ? " first-party" : ""}`);
  process.exit(0);
}

const results: { entry: string; ok: boolean; verdict?: string; reasons?: string[]; error?: string }[] = [];
// One repo at a time per worker: entries of the same marketplace never race.
const groups = [...Map.groupBy(todo, (c) => c.marketplace_repo.toLowerCase()).values()];
let g = 0;
async function worker() {
  while (g < groups.length) {
    for (const c of groups[g++]) await one(c);
  }
}
async function one(c: Candidate) {
  {
    const entry = `${c.marketplace_repo}/${c.plugin_name}`;
    const body = {
      source: c.marketplace_repo,
      sha: c.commit_sha,
      plugins: [c.plugin_name.toLowerCase()],
      trusted: c.first_party ? "first-party" : "vetted",
      // Signals from the candidate's research (GitHub API data), so the site makes no API calls for them.
      signals: { stars: c.stars, forks: c.forks, contributors: c.contributors, last_commit: c.last_commit, license: c.license },
      extra: [{ name: c.plugin_name, path: c.path_in_repo ?? ".", ...(c.category ? { category: c.category } : {}) }],
    };
    try {
      const r = await post("/api/v1/store/admin/ingest", body);
      const res = r.json?.result as { plugins?: { name: string; verdict: string; reasons: string[] }[]; skipped?: { name: string; reason: string }[] } | undefined;
      const p = res?.plugins?.find((x) => x.name === c.plugin_name.toLowerCase()) ?? res?.plugins?.[0];
      if (r.status === 200 && p) {
        results.push({ entry, ok: true, verdict: p.verdict, reasons: p.reasons });
        console.log(`ok    ${entry.padEnd(60)} ${p.verdict}${p.reasons.length ? `  ${p.reasons.join("; ").slice(0, 160)}` : ""}`);
      } else {
        const why = (r.json?.error as { message?: string } | undefined)?.message ?? res?.skipped?.map((s) => `${s.name}: ${s.reason}`).join("; ") ?? `HTTP ${r.status}`;
        results.push({ entry, ok: false, error: why });
        console.log(`FAIL  ${entry.padEnd(60)} ${why}`);
      }
    } catch (e) {
      results.push({ entry, ok: false, error: e instanceof Error ? e.message : String(e) });
      console.log(`FAIL  ${entry.padEnd(60)} ${e instanceof Error ? e.message : e}`);
    }
  }
}
await Promise.all([worker(), worker()]);
const by = (v: string) => results.filter((r) => r.verdict === v).length;
console.log(`\ningested ${results.filter((r) => r.ok).length}/${todo.length}: pass ${by("pass")}, warn ${by("warn")}, block ${by("block")}; failed ${results.filter((r) => !r.ok).length}`);
process.exit(results.some((r) => !r.ok) ? 1 : 0);
