import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { answer, judge, report, run } from "./openai-plugin-review.mjs";

test("answer flattens tool results, protocol errors and HTTP failures", () => {
  assert.deepEqual(answer({ http: 200, result: { content: [{ text: "a" }, { text: "b" }] } }), { failed: false, text: "a\nb" });
  assert.deepEqual(answer({ http: 200, result: { isError: true, content: [{ text: "no" }] } }), { failed: true, text: "no" });
  assert.deepEqual(answer({ http: 200, error: { message: "unknown tool: x" } }), { failed: true, text: "unknown tool: x" });
  assert.deepEqual(answer({ http: 401 }), { failed: true, text: "HTTP 401" });
});

test("judge reports each way an answer misses", () => {
  assert.deepEqual(judge({ failed: true, match: "Not rented" }, { failed: true, text: "Not rented: say the price" }), []);
  assert.equal(judge({ failed: true }, { failed: false, text: "rented" }).length, 1);
  assert.equal(judge({ failed: false, match: "live" }, { failed: true, text: "queued" }).length, 2);
  assert.equal(judge({ not_match: "reviewer-demo" }, { failed: false, text: '{"name":"reviewer-demo"}' }).length, 1);
});

test("the checked-in checks cover the seven review cases the server can answer for", async () => {
  const { default: plan } = await import("../integrations/openai-plugin/review-run.json", { with: { type: "json" } });
  const cases = new Set(plan.checks.map((c) => c.case).filter(Boolean));
  // Negative 3 (an unrelated prompt calls no tool) is the model's choice, not the server's.
  assert.deepEqual([...cases].sort(), ["negative 1", "negative 2", "positive 1", "positive 2", "positive 3", "positive 4", "positive 5"]);
  for (const c of plan.checks) assert.ok(c.id && c.what && c.as && (c.tool || c.method), `check ${c.id} is incomplete`);
  assert.equal(JSON.stringify(plan).includes("password\":"), false);
});

test("run signs in over OAuth, fills captured values, and a wrong answer fails the run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "review-"));
  const o = "https://x.test";
  writeFileSync(join(dir, "mcp.json"), JSON.stringify({ mcpServers: { x: { url: `${o}/mcp`, extensions: { "com.openai": { auth: { authorizationUrl: `${o}/authorize`, tokenUrl: `${o}/token`, registrationUrl: `${o}/register` } } } } } }));
  writeFileSync(
    join(dir, "review-run.json"),
    JSON.stringify({
      login_path: "/login",
      accounts: { a: { username_env: "U", password_env: "P", scope: "mcp" } },
      checks: [
        { id: "anon", what: "anon", as: "none", method: "tools/list", expect: { failed: true, match: "HTTP 401" } },
        { id: "offers", what: "offers", as: "a", tool: "offers", capture: { offer: '"id":"([^"]+)"' }, expect: { failed: false } },
        { id: "rent", what: "rent", as: "a", tool: "rent", args: { offer_id: "${offer}", confirm: false }, expect: { failed: true, match: "Not rented" } },
        { id: "bad", what: "bad", as: "a", tool: "offers", expect: { failed: true } },
      ],
    }),
  );
  const seen = [];
  const res = (body, init = {}) => new Response(typeof body === "string" ? body : JSON.stringify(body), init);
  const fetchFn = async (url, init = {}) => {
    const u = new URL(url);
    if (u.pathname === "/login") return res({ ok: true }, { headers: { "set-cookie": "s=1; Path=/" } });
    if (u.pathname === "/register") return res({ client_id: "c1" });
    if (u.pathname === "/authorize" && !init.method) return res('<input type="hidden" name="csrf" value="t&amp;1">');
    if (u.pathname === "/authorize") {
      assert.equal(init.body.get("csrf"), "t&1");
      return new Response(null, { status: 302, headers: { location: "http://127.0.0.1:53682/callback?code=abc" } });
    }
    if (u.pathname === "/token") return res({ access_token: "tok" });
    const auth = init.headers.authorization;
    if (!auth) return res("", { status: 401, headers: { "www-authenticate": 'Bearer scope="mcp"' } });
    assert.equal(auth, "Bearer tok");
    const { params } = JSON.parse(init.body);
    seen.push(params);
    if (params.name === "offers") return res({ result: { content: [{ text: '{"id":"vast:7"}' }] } });
    return res({ result: { isError: true, content: [{ text: `Not rented ${params.arguments.offer_id}` }] } });
  };
  const out = await run({ dir, env: { U: "u", P: "p" }, fetchFn });
  assert.deepEqual(out.rows.map((r) => r.pass), [true, true, true, false]);
  assert.equal(seen[1].arguments.offer_id, "vast:7");
  const md = report(out, "now");
  assert.match(md, /3 of 4 checks passed/);
  assert.match(md, /\*\*FAIL\*\*: expected a refusal/);
  assert.equal(md.includes("tok"), false);
});
