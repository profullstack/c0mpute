#!/usr/bin/env node
// Check and package an OpenAI (ChatGPT / Codex) plugin folder. No dependencies
// and nothing c0mpute-specific, so any Profullstack product can copy it.
//
//   node scripts/openai-plugin.mjs <plugin dir> [out dir]
//
// Reads plugin.json and mcp.json, checks them against OpenAI's published
// submission limits, refuses anything that looks like a credential, and writes
// <name>-openai-plugin-<version>.zip: the same bytes every time for the same
// input. Rules: developers.openai.com/plugins/deploy/submission

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { crc32, deflateRawSync } from "node:zlib";

/** Credentials never belong in a package that gets published. */
const SECRET = /-----BEGIN [A-Z ]*PRIVATE KEY|\b(?:sk|pk|rk)[-_](?:live|proj|test)[-_][\w-]{12,}|\bgh[pousr]_\w{30,}|\bc0[kae]_[\w-]{16,}|\bAKIA[0-9A-Z]{16}\b|\beyJ[\w-]{20,}\.eyJ/;
const BANNED = ["test_credentials", "reviewer_instructions", "client_secret", "clientSecret"];

export function check(dir) {
  const problems = [];
  const need = (ok, why) => ok || problems.push(why);
  const load = (f) => {
    try {
      return JSON.parse(readFileSync(join(dir, f), "utf8"));
    } catch (e) {
      problems.push(`${f}: ${e.message}`);
      return {};
    }
  };
  const https = (u, what) => {
    let ok = false;
    try {
      const x = new URL(u);
      ok = x.protocol === "https:" && !x.username && !x.password && u.length <= 1024;
    } catch {}
    need(ok, `${what}: needs a plain https URL`);
  };
  const text = (v, what, max) => need(typeof v === "string" && v.trim() && v.length <= max, `${what}: needs 1 to ${max} characters`);

  const m = load("plugin.json");
  const mcp = load("mcp.json");
  const openai = m.extensions?.["com.openai"] ?? {};
  const ui = openai.interface ?? {};

  need(/^[a-z0-9]+(-[a-z0-9]+)*$/.test(m.name ?? "") && m.name.length <= 64, "name: lowercase letters, numbers and single hyphens, at most 64");
  need(/^\d+\.\d+\.\d+$/.test(m.version ?? ""), "version: needs the form 1.2.3");
  text(m.description, "description", 4000);
  need((m.keywords ?? []).length <= 25, "keywords: at most 25");

  text(ui.displayName, "displayName", 30);
  text(ui.shortDescription, "shortDescription", 30);
  text(ui.longDescription, "longDescription", 4000);
  text(ui.developerName, "developerName", 80);
  text(ui.category, "category", 120);
  for (const k of ["websiteURL", "supportURL", "privacyPolicyURL", "termsOfServiceURL"]) https(ui[k], k);
  const prompts = [ui.defaultPrompt ?? []].flat();
  need(prompts.length <= 3 && new Set(prompts).size === prompts.length && prompts.every((p) => p.length <= 128), "defaultPrompt: up to 3, all different, 128 characters each");

  const servers = Object.values(mcp.mcpServers ?? {});
  need(servers.length === 1, "mcp.json: needs exactly one server");
  for (const s of servers) {
    https(s.url, "mcp.json url");
    need(!s.headers || !Object.keys(s.headers).length, "mcp.json: fixed headers are not allowed");
    const auth = s.extensions?.["com.openai"]?.auth ?? {};
    need(["none", "oauth", "mixed"].includes(auth.type), "mcp.json auth.type: none, oauth or mixed");
    if (auth.type === "oauth" || auth.type === "mixed") {
      https(auth.authorizationUrl, "authorizationUrl");
      https(auth.tokenUrl, "tokenUrl");
      need(["provided", "dcr", "cimd"].includes(auth.client?.mode), "mcp.json client.mode: provided, dcr or cimd");
      if (auth.client?.mode === "dcr") https(auth.registrationUrl, "registrationUrl");
    }
  }

  const { positive = [], negative = [] } = openai.review?.test_cases ?? {};
  need(positive.length === 5, `review: needs exactly 5 positive cases, has ${positive.length}`);
  need(negative.length === 3, `review: needs exactly 3 negative cases, has ${negative.length}`);
  positive.forEach((c, i) => ["description", "prompt", "tools_triggered", "expected_behavior"].forEach((k) => text(c[k], `positive case ${i + 1} ${k}`, 4000)));
  // A reviewer has to know what "passing" a negative case looks like, so it is required too.
  negative.forEach((c, i) => ["description", "prompt", "tools_triggered", "expected_behavior"].forEach((k) => text(c[k], `negative case ${i + 1} ${k}`, 4000)));

  const files = new Map();
  for (const f of ["plugin.json", "mcp.json"]) {
    try {
      files.set(f, readFileSync(join(dir, f)));
    } catch {}
  }
  for (const k of ["logo", "composerIcon", "logoDark", "composerIconDark"]) {
    const rel = ui[k];
    if (!rel) {
      need(k.endsWith("Dark"), `${k}: an icon is required`);
      continue;
    }
    const path = resolve(dir, rel);
    if (!rel.startsWith("./") || !path.startsWith(resolve(dir) + sep)) {
      problems.push(`${k}: must be a ./ path inside the plugin`);
      continue;
    }
    try {
      const data = readFileSync(path);
      need(data.length <= 5 * 1024 * 1024, `${k}: over 5 MiB`);
      if (extname(path).toLowerCase() === ".png") {
        const [w, h] = [data.readUInt32BE(16), data.readUInt32BE(20)];
        need(w === h && w >= 48 && w <= 4096, `${k}: must be square, 48 to 4096 pixels (it is ${w}x${h})`);
      } else need([".jpg", ".jpeg", ".webp", ".svg"].includes(extname(path).toLowerCase()), `${k}: PNG, JPEG, WebP or SVG only`);
      files.set(rel.slice(2), data);
    } catch (e) {
      problems.push(`${k}: ${e.message}`);
    }
  }

  for (const [f, data] of files) {
    if (!f.endsWith(".json")) continue;
    const s = data.toString("utf8");
    need(!SECRET.test(s), `${f}: contains something that looks like a credential`);
    for (const b of BANNED) need(!s.includes(`"${b}"`), `${f}: "${b}" must not be in the package`);
  }

  // Left for a person, so it is said rather than failed on.
  const todo = [];
  if (!openai.review?.demo_recording_url) todo.push("review.demo_recording_url: a walkthrough video is required before submitting for review");
  return { problems, todo, files, name: m.name, version: m.version };
}

/** A plain ZIP with a fixed date, so the same input gives the same file. */
export function zip(files) {
  const local = [];
  const central = [];
  let at = 0;
  const sorted = [...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [name, data] of sorted) {
    const n = Buffer.from(name);
    const z = deflateRawSync(data, { level: 9 });
    const h = Buffer.alloc(26);
    h.writeUInt16LE(20, 0); // version needed
    h.writeUInt16LE(0x0800, 2); // UTF-8 names
    h.writeUInt16LE(8, 4); // deflate
    h.writeUInt16LE(0x0021, 8); // 1980-01-01
    h.writeUInt32LE(crc32(data), 10);
    h.writeUInt32LE(z.length, 14);
    h.writeUInt32LE(data.length, 18);
    h.writeUInt16LE(n.length, 22);
    local.push(Buffer.from("PK\x03\x04", "latin1"), h, n, z);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(at, 10);
    central.push(Buffer.from("PK\x01\x02\x14\x00", "latin1"), h, tail, n);
    at += 4 + 26 + n.length + z.length;
  }
  const dir = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.write("PK\x05\x06", 0, "latin1");
  end.writeUInt16LE(files.size, 8);
  end.writeUInt16LE(files.size, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...local, dir, end]);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [dir, out = "dist"] = process.argv.slice(2);
  if (!dir) {
    console.error("usage: openai-plugin.mjs <plugin dir> [out dir]");
    process.exit(2);
  }
  const r = check(dir);
  if (r.problems.length) {
    console.error(`${r.problems.length} problem(s):\n${r.problems.map((p) => `  - ${p}`).join("\n")}`);
    process.exit(1);
  }
  mkdirSync(out, { recursive: true });
  const file = join(out, `${r.name}-openai-plugin-${r.version}.zip`);
  writeFileSync(file, zip(r.files));
  console.log(`${file} (${[...r.files.keys()].join(", ")})`);
  for (const t of r.todo) console.log(`still to do: ${t}`);
}
