// Installed store plugins at run time. Their files live in our store (the
// bundle pinned at install), never on this server's disk, and nothing in them
// runs here:
//
//   $(c0plugin load <skill>)               the full SKILL.md (free, answered here)
//   $(c0plugin read <skill|plugin> <path>) one reference file (free)
//   $(c0plugin files <skill|plugin>)       what the plugin ships (free)
//   $(c0plugin run <skill|plugin> -- <command>)
//        <command> runs on the c0mpute network (network exec, DIP 0040) in a
//        fresh container with the plugin's files unpacked under /work/p, the
//        skill folder as the working directory and ONLY this plugin's env vars
//        (the ones the owner set for it) injected. Billed as a normal exec run.
//
// The model reaches these through moshscript (`$(...)`), so they work in every
// chat surface that runs moshscript: the web chat, the TUI and `c0mpute chat`.

import { text, type FileTree, type SkillDef } from "./manifest";
import type { InstallRow, StoreDb } from "./db";
import { readTarGz, sha256 } from "./tar";
import { runPolicy } from "./policy";
import type { ExecOpts, ExecOutcome, HostExec } from "../mosh/sandbox";

export const RUN_DIR = "/work/p";
export const RUN_TIMEOUT_SECS = 300;
/** A plugin run's cap: $0.001 + $0.0001/s for 300 s, with headroom. */
export const RUN_MAX_USD = 0.035;
/** Bundles up to this size go in on stdin (no network needed to fetch them). */
export const STDIN_BUNDLE_BYTES = 700 * 1024;
const READ_MAX = 64 * 1024;

const cache = new Map<string, FileTree>();
/** The files of a bundle (sha256-checked), from a small in-memory cache. */
export async function bundleFiles(db: StoreDb, sha: string): Promise<FileTree | null> {
  const hit = cache.get(sha);
  if (hit) {
    cache.delete(sha);
    cache.set(sha, hit);
    return hit;
  }
  const gz = await db.bundle(sha);
  if (!gz || sha256(gz) !== sha) return null;
  const files = readTarGz(gz);
  cache.set(sha, files);
  while (cache.size > 8) cache.delete(cache.keys().next().value as string);
  return files;
}

export type Target = { install: InstallRow; skill: SkillDef | null };

/** A skill name, a plugin name, or plugin:skill, among this owner's enabled installs. */
export function resolveTarget(installs: InstallRow[], name: string): Target | null {
  const n = name.toLowerCase();
  const on = installs.filter((i) => i.enabled);
  if (n.includes(":")) {
    const [p, s] = n.split(":");
    const i = on.find((x) => x.name === p);
    const sk = i?.components.skills.find((k) => k.name === s);
    return i && sk ? { install: i, skill: sk } : null;
  }
  for (const i of on) {
    const sk = i.components.skills.find((k) => k.name === n);
    if (sk) return { install: i, skill: sk };
  }
  const i = on.find((x) => x.name === n);
  if (!i) return null;
  return { install: i, skill: i.components.skills.length === 1 ? i.components.skills[0] : null };
}

const skillPath = (sk: SkillDef | null, file = "SKILL.md") => (!sk || sk.dir === "." ? file : `${sk.dir}/${file}`);

const shq = (s: string) => `'${s.replace(/'/g, `'"'"'`)}'`;

/** The shell a plugin run executes: unpack the pinned bundle (sha256-checked), cd, run. */
export function runScript(o: { bundleSha: string; bundleUrl: string | null; skillDir: string; command: string }): string {
  const dir = o.skillDir === "." || !o.skillDir ? RUN_DIR : `${RUN_DIR}/${o.skillDir}`;
  const fetchLine = o.bundleUrl ? `wget -q -O /work/b.tgz ${shq(o.bundleUrl)}` : "base64 -d > /work/b.tgz";
  return [
    "set -e",
    `mkdir -p ${RUN_DIR} /work/home`,
    fetchLine,
    `echo ${shq(`${o.bundleSha}  /work/b.tgz`)} | sha256sum -c -s`,
    `tar -xzf /work/b.tgz -C ${RUN_DIR}`,
    "rm -f /work/b.tgz",
    `export HOME=/work/home CLAUDE_PLUGIN_ROOT=${RUN_DIR} SKILL_DIR=${shq(dir)} CLAUDE_SKILL_DIR=${shq(dir)} C0MPUTE_PLUGIN=1`,
    `cd ${shq(dir)}`,
    "set +e",
    o.command,
  ].join("\n");
}

export function imageFor(bins: string[], command: string): string {
  if (/\bnode\b|\bnpx\b/.test(command) && !/\bpython/.test(command)) return "node";
  if (/\bpython3?\b|\.py\b|\bpip\b/.test(command) || bins.includes("python3") || bins.includes("python")) return "python";
  if (bins.includes("node")) return "node";
  return "alpine";
}

const local = (stdout: string, ok = true, stderr = ""): ExecOutcome => ({
  ok,
  code: ok ? 0 : 1,
  stdout,
  stderr,
  cost_usd: 0,
  duration_ms: 0,
  host: "c0mpute.com (plugin store)",
  image: "local",
  timed_out: false,
});

export type RunnerDeps = {
  db: StoreDb;
  owner: string;
  /** https://c0mpute.com: where an exec host downloads a bundle from. */
  site: string;
  /** The person's network exec (billed to them). */
  exec: HostExec;
};

/** `c0plugin …` → the parsed request, or null when the command is not one. */
export function parseC0plugin(cmd: string): { op: string; target: string; rest: string } | null {
  const m = /^\s*c0plugin\s+(load|read|files|run|ls)\s+([A-Za-z0-9._:-]+)(?:\s+([\s\S]*))?$/.exec(String(cmd ?? ""));
  if (!m) return null;
  return { op: m[1], target: m[2], rest: (m[3] ?? "").trim() };
}

/** One `c0plugin …` command for this owner, or null when `cmd` is an ordinary command. */
export async function pluginCommand(d: RunnerDeps, cmd: string, opts: ExecOpts): Promise<ExecOutcome | null> {
  const p = parseC0plugin(cmd);
  if (!p) return /^\s*c0plugin\b/.test(cmd) ? local("", false, "usage: c0plugin load <skill> | read <skill> <path> | files <skill> | run <skill> -- <command>") : null;
  const installs = await d.db.installs(d.owner);
  const t = resolveTarget(installs, p.target);
  if (!t) return local("", false, `c0plugin: no installed plugin or skill named ${p.target} (/plugin list shows yours)`);
  if (!t.install.bundle_sha) return local("", false, `c0plugin: ${t.install.name} has no stored files`);
  const files = await bundleFiles(d.db, t.install.bundle_sha);
  if (!files) return local("", false, `c0plugin: ${t.install.name}'s files are missing from the store; reinstall it`);

  if (p.op === "files" || p.op === "ls") {
    const prefix = t.skill && t.skill.dir !== "." ? `${t.skill.dir}/` : "";
    const list = [...files.keys()].filter((f) => f.startsWith(prefix)).map((f) => f.slice(prefix.length));
    return local(list.slice(0, 400).join("\n") + (list.length > 400 ? `\n… ${list.length - 400} more` : ""));
  }
  if (p.op === "load") {
    const path = skillPath(t.skill);
    const body = text(files.get(path));
    if (!body) return local("", false, `c0plugin: ${p.target} has no SKILL.md (try c0plugin files ${p.target})`);
    return local(body.slice(0, 120_000));
  }
  if (p.op === "read") {
    const rel = p.rest.replace(/^\.\//, "");
    if (!rel || rel.includes("..") || rel.startsWith("/")) return local("", false, "usage: c0plugin read <skill> <relative path>");
    const path = t.skill && t.skill.dir !== "." ? `${t.skill.dir}/${rel}` : rel;
    const b = files.get(path) ?? files.get(rel);
    if (!b) return local("", false, `c0plugin: ${p.target} has no file ${rel}`);
    const s = text(b);
    return local(s.length > READ_MAX ? `${s.slice(0, READ_MAX)}\n… (cut at ${READ_MAX / 1024} KB of ${Math.round(s.length / 1024)} KB)` : s);
  }
  // run
  const command = p.rest.replace(/^--\s*/, "").trim();
  if (!command) return local("", false, "usage: c0plugin run <skill> -- <command>");
  const policy = runPolicy(t.install.name);
  if (policy.deny?.test(command)) return local("", false, `c0plugin: refused on c0mpute: ${policy.note || "this command is not allowed for this plugin"}. Run the research command directly with flags instead.`);
  const gz = await d.db.bundle(t.install.bundle_sha);
  if (!gz) return local("", false, `c0plugin: ${t.install.name}'s files are missing from the store; reinstall it`);
  const viaStdin = gz.length <= STDIN_BUNDLE_BYTES && !t.install.requires.network;
  const script = runScript({
    bundleSha: t.install.bundle_sha,
    bundleUrl: viaStdin ? null : `${d.site.replace(/\/$/, "")}/api/v1/store/bundles/${t.install.bundle_sha}`,
    skillDir: t.skill?.dir ?? ".",
    command,
  });
  // Only this plugin's env, only for this run. Never logged, never shown to the model.
  // The plugin's run policy (policy.ts) wins over anything the owner set.
  const env = { ...(await d.db.envFor(d.owner, t.install.name)), ...policy.env };
  return d.exec(script, {
    ...opts,
    image: opts.image ?? imageFor(t.install.requires.bins, command),
    network: !viaStdin || t.install.requires.network,
    timeout_secs: Math.min(Math.max(opts.timeout_secs ?? RUN_TIMEOUT_SECS, 30), RUN_TIMEOUT_SECS),
    max_usd: Math.min(Math.max(opts.max_usd ?? RUN_MAX_USD, RUN_MAX_USD), 0.05),
    ...(viaStdin ? { stdin: Buffer.from(gz).toString("base64") } : {}),
    ...(Object.keys(env).length ? { env } : {}),
  });
}

/** Wrap a person's exec so `c0plugin …` commands reach their installed plugins. */
export function withPlugins(base: HostExec, deps: Omit<RunnerDeps, "exec">): HostExec {
  const d: RunnerDeps = { ...deps, exec: base };
  return async (cmd, opts) => (await pluginCommand(d, cmd, opts)) ?? base(cmd, opts);
}
