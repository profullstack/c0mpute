#!/usr/bin/env node
// Runs a plugin's review checks against its live remote MCP server, signed in
// as a reviewer account over the same OAuth flow ChatGPT and Codex use
// (dynamic client registration, PKCE, the consent form), and writes what the
// server actually answered.
//
//   REVIEW_USERNAME=... REVIEW_PASSWORD=... [REVIEW2_USERNAME=... REVIEW2_PASSWORD=...] \
//     node scripts/openai-plugin-review.mjs integrations/openai-plugin [report.md]
//
// It reads <dir>/mcp.json (server URL and OAuth endpoints) and
// <dir>/review-run.json (the checks). No dependencies, and nothing specific
// to c0mpute except the checks file and the sign-in step it names, so another
// product can copy it. Credentials come from the environment only and are
// never written anywhere. Exit code 1 when a check fails.
//
// This tests the server: what each tool answers for a reviewer account. It
// cannot test what a model chooses to call for a prompt (for example that an
// unrelated question calls no tool); that part needs ChatGPT or Codex.

import { createHash, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const b64u = (b) => b.toString("base64url");
const unesc = (s) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Sign in with a password, then walk the OAuth code flow and return an access token for `scope`. */
export async function oauthToken({ origin, loginPath, auth, username, password, scope, fetchFn = fetch }) {
  let r = await fetchFn(origin + loginPath, { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify({ username, password }) });
  if (!r.ok) throw new Error(`sign-in answered ${r.status}`);
  const cookie = r.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const redirect = "http://127.0.0.1:53682/callback";
  r = await fetchFn(auth.registrationUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "plugin review run", redirect_uris: [redirect], token_endpoint_auth_method: "none", grant_types: ["authorization_code"], response_types: ["code"] }) });
  if (!r.ok) throw new Error(`client registration answered ${r.status}`);
  const { client_id } = await r.json();
  const verifier = b64u(randomBytes(40));
  const q = new URLSearchParams({ response_type: "code", client_id, redirect_uri: redirect, code_challenge: b64u(createHash("sha256").update(verifier).digest()), code_challenge_method: "S256", state: "review", scope });
  r = await fetchFn(`${auth.authorizationUrl}?${q}`, { headers: { cookie }, redirect: "manual" });
  if (r.status !== 200) throw new Error(`consent page answered ${r.status}`);
  const form = new URLSearchParams();
  for (const m of (await r.text()).matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)) form.set(m[1], unesc(m[2]));
  form.set("decision", "allow");
  r = await fetchFn(auth.authorizationUrl, { method: "POST", headers: { cookie, origin, "content-type": "application/x-www-form-urlencoded" }, body: form, redirect: "manual" });
  const code = r.headers.get("location") ? new URL(r.headers.get("location")).searchParams.get("code") : null;
  if (!code) throw new Error(`consent answered ${r.status} without a code`);
  r = await fetchFn(auth.tokenUrl, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirect, client_id, code_verifier: verifier }) });
  const t = await r.json().catch(() => ({}));
  if (!t.access_token) throw new Error(`token endpoint answered ${r.status}`);
  return t.access_token;
}

let rpcId = 0;
/** One JSON-RPC call to the MCP server. Returns { http, www, result, error }. */
export async function rpc(url, token, method, params, fetchFn = fetch) {
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  if (token) headers.authorization = `Bearer ${token}`;
  const r = await fetchFn(url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }) });
  const text = await r.text();
  const data = /^(event|data):/.test(text) ? (text.split("\n").find((l) => l.startsWith("data:")) ?? "").slice(5) : text;
  let body = {};
  try {
    body = JSON.parse(data);
  } catch {}
  return { http: r.status, www: r.headers.get("www-authenticate"), result: body.result, error: body.error };
}

/** What a tools/call answered, flattened: { failed, text }. */
export function answer(r) {
  if (r.http !== 200) return { failed: true, text: `HTTP ${r.http}` };
  if (r.error) return { failed: true, text: r.error.message ?? JSON.stringify(r.error) };
  return { failed: !!r.result?.isError, text: (r.result?.content ?? []).map((c) => c.text ?? "").join("\n") };
}

/** Does an answer meet a check's `expect`? Returns the list of what is wrong (empty = pass). */
export function judge(expect = {}, a) {
  const wrong = [];
  if (typeof expect.failed === "boolean" && expect.failed !== a.failed) wrong.push(expect.failed ? "expected a refusal, the call succeeded" : "expected success, the call was refused");
  if (expect.match && !new RegExp(expect.match, "s").test(a.text)) wrong.push(`answer does not match /${expect.match}/`);
  if (expect.not_match && new RegExp(expect.not_match, "s").test(a.text)) wrong.push(`answer matches /${expect.not_match}/`);
  return wrong;
}

const fill = (v, vars) => JSON.parse(JSON.stringify(v ?? {}).replace(/\$\{(\w+)\}/g, (_, k) => String(vars[k] ?? "").replace(/["\\]/g, "\\$&")));
const clip = (s, n = 300) => (s.length > n ? `${s.slice(0, n)}…` : s).replace(/\s+/g, " ");

export async function run({ dir, env = process.env, fetchFn = fetch, log = () => {} }) {
  const mcp = Object.values(JSON.parse(readFileSync(join(dir, "mcp.json"), "utf8")).mcpServers)[0];
  const plan = JSON.parse(readFileSync(join(dir, "review-run.json"), "utf8"));
  const auth = mcp.extensions["com.openai"].auth;
  const origin = new URL(mcp.url).origin;
  const need = (k) => {
    if (!env[k]) throw new Error(`${k} is not set`);
    return env[k];
  };
  const tokens = {};
  const token = async (who) => {
    if (who === "none") return null;
    if (!(who in tokens)) {
      const a = plan.accounts[who];
      tokens[who] = await oauthToken({ origin, loginPath: plan.login_path, auth, username: need(a.username_env), password: need(a.password_env), scope: a.scope, fetchFn });
    }
    return tokens[who];
  };
  const vars = {};
  const rows = [];
  for (const c of plan.checks) {
    let a;
    try {
      const tok = await token(c.as);
      if (c.method) {
        const r = await rpc(mcp.url, tok, c.method, c.params ?? {}, fetchFn);
        const tools = r.result?.tools?.map((t) => t.name);
        a = { failed: r.http !== 200 || !!r.error, text: tools ? `${tools.length} tools: ${tools.join(",")}` : `HTTP ${r.http}${r.www ? ` ${r.www}` : ""}${r.error ? ` ${r.error.message}` : ""}` };
      } else {
        const until = c.poll ? new RegExp(c.poll.until, "s") : null;
        const deadline = Date.now() + (c.poll?.timeout_s ?? 0) * 1000;
        for (;;) {
          a = answer(await rpc(mcp.url, tok, "tools/call", { name: c.tool, arguments: fill(c.args, vars) }, fetchFn));
          if (!until || until.test(a.text) || Date.now() >= deadline) break;
          await sleep((c.poll.every_s ?? 5) * 1000);
        }
      }
      for (const [k, re] of Object.entries(c.capture ?? {})) vars[k] = (a.text.match(new RegExp(re, "s")) ?? [])[1] ?? "";
    } catch (e) {
      a = { failed: true, text: `could not run: ${e.message}` };
    }
    const wrong = c.cleanup ? [] : judge(c.expect, a);
    rows.push({ id: c.id, case: c.case ?? "", what: c.what, as: c.as, tool: c.tool ?? c.method, pass: wrong.length === 0, wrong, observed: clip(a.text) });
    log(`${wrong.length ? "FAIL" : "ok  "} ${c.id} ${wrong.join("; ")}`);
  }
  return { url: mcp.url, rows };
}

export function report({ url, rows }, when = new Date().toISOString().slice(0, 16).replace("T", " ") + " UTC") {
  const cell = (s) => String(s).replace(/\|/g, "\\|");
  const failed = rows.filter((r) => !r.pass).length;
  return [
    `Server: ${url}. Run: ${when}. ${rows.length - failed} of ${rows.length} checks passed.`,
    "",
    "| check | review case | account | tool | result | what the server answered |",
    "|---|---|---|---|---|---|",
    ...rows.map((r) => `| ${cell(r.what)} | ${cell(r.case)} | ${r.as} | \`${r.tool}\` | ${r.pass ? "pass" : `**FAIL**: ${cell(r.wrong.join("; "))}`} | ${cell(r.observed)} |`),
    "",
  ].join("\n");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [dir, out] = process.argv.slice(2);
  if (!dir) {
    console.error("usage: openai-plugin-review.mjs <plugin dir> [report.md]");
    process.exit(2);
  }
  const res = await run({ dir, log: (l) => console.error(l) });
  const md = report(res);
  if (out) writeFileSync(out, md);
  else console.log(md);
  process.exit(res.rows.every((r) => r.pass) ? 0 : 1);
}
