// c0mpute browser extension: sign-in and the c0mpute MCP client.
//
// Two ways to sign in, both ending in one bearer key kept in chrome.storage.local:
//   - OAuth 2.1 (default): dynamic client registration at c0mpute.com, then the
//     authorization code flow with PKCE S256 through chrome.identity. The key is
//     scoped to the MCP endpoint (it cannot be used on any other c0mpute.com API).
//   - CLI device login (the same as `c0mpute chat login`): a short code you
//     approve at c0mpute.com/cli/approve; gives a full API key. For browsers where
//     chrome.identity is missing, or to paste nothing and still sign in.
// Every action is a tool call on https://c0mpute.com/api/mcp (JSON-RPC 2.0).

export const SITE = "https://c0mpute.com";
export const MCP_URL = `${SITE}/api/mcp`;
export const SCOPE = "mcp";

// ── pure helpers (tested in c0mpute.test.js) ─────────────────────────────

export function b64url(bytes) {
  let s = "";
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function randomString(n = 32) {
  return b64url(crypto.getRandomValues(new Uint8Array(n)));
}

/** PKCE S256: a verifier and its challenge. */
export async function pkce() {
  const verifier = randomString(48);
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  return { verifier, challenge };
}

/**
 * The authorization request. via "coinpay" starts at CoinPay sign-in (c0mpute is
 * a CoinPay OAuth client) and comes back to the same consent page, so the
 * extension still ends with a c0mpute key bound to the CoinPay account's `sub`.
 */
export function authorizeUrl({ clientId, redirectUri, challenge, state, scope = SCOPE, via = "c0mpute" }) {
  const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirectUri, code_challenge: challenge, code_challenge_method: "S256", state, scope });
  const path = `/oauth/authorize?${q}`;
  return via === "coinpay" ? `${SITE}/api/auth/coinpay/login?next=${encodeURIComponent(path)}` : `${SITE}${path}`;
}

/** The code from the redirect the authorization server sent back, after checking state. */
export function codeFromRedirect(url, state) {
  const u = new URL(url);
  const p = u.searchParams;
  if (p.get("error")) throw new Error(`sign-in refused: ${p.get("error_description") || p.get("error")}`);
  if (p.get("state") !== state) throw new Error("sign-in answer did not match the request (state)");
  const code = p.get("code");
  if (!code) throw new Error("sign-in answer had no code");
  return code;
}

/** A JSON-RPC answer from the MCP endpoint: plain JSON or one SSE `data:` event. */
export function parseRpc(text) {
  const t = text.trim();
  if (t.startsWith("{")) return JSON.parse(t);
  const data = t
    .split(/\r?\n/)
    .filter((l) => l.startsWith("data:"))
    .map((l) => l.slice(5).trim())
    .join("");
  if (!data) throw new Error("empty answer from c0mpute");
  return JSON.parse(data);
}

/** The text of a tools/call result, or an Error for a tool or protocol error. */
export function toolText(rpc) {
  if (rpc.error) throw Object.assign(new Error(rpc.error.message || "c0mpute error"), { code: rpc.error.code });
  const r = rpc.result || {};
  const text = (r.content || [])
    .filter((c) => c.type === "text")
    .map((c) => c.text)
    .join("\n");
  if (r.isError) throw new Error(text || "the tool failed");
  return text;
}

/** Tool text that is JSON, parsed; anything else as {text}. */
export function toolJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return { text };
  }
}

// ── earnings: cost, revenue, profit or loss ──────────────────────────────

export const PNL_WINDOWS = ["24h", "7d", "30d", "all"];
export const EARNINGS_PAGE = `${SITE}/dashboard/earnings`;

/** Dollars as the panel shows them; null means the server could not establish the figure. */
export function money(n) {
  if (typeof n !== "number" || !Number.isFinite(n)) return "not known";
  if (n === 0) return "$0";
  const a = Math.abs(n);
  return `${n < 0 ? "-" : ""}$${a < 0.01 ? a.toPrecision(2) : a.toFixed(2)}`;
}

/**
 * The rows the panel shows for the `earnings_pnl` tool's summary (the same
 * document as GET /api/v1/earnings and c0mpute.com/dashboard/earnings).
 * Each row: { label, value, tone } with tone "loss" for a negative net.
 * Own and house usage is always labelled "not revenue"; a missing cost is
 * "cost not set", never $0.
 */
export function pnlRows(summary) {
  const rows = [];
  const op = summary?.operator;
  if (op) {
    const net = op.net_usd;
    rows.push(
      { label: "cost", value: op.cost_usd === null || op.cost_usd === undefined ? "cost not set" : money(op.cost_usd) },
      { label: "customer revenue", value: money(op.customer_revenue_usd) },
      { label: "own and house usage (not revenue)", value: money(op.own_house_usage_usd) },
      { label: "fee", value: op.fee_status === "charged" ? money(op.fee_usd) : "not charged yet" },
      typeof net === "number"
        ? { label: net < 0 ? "loss" : "net", value: money(net < 0 ? -net : net), tone: net < 0 ? "loss" : "net" }
        : { label: "net", value: "cost not set" },
    );
    if (op.unattributed_usd > 0) rows.push({ label: "unattributed credits (not revenue)", value: money(op.unattributed_usd) });
  }
  const b = summary?.buyer;
  if (b) {
    rows.push({ label: "spent", value: money(typeof b.total_spend_usd === "number" ? b.total_spend_usd : b.recorded_spend_usd) });
    if (b.to_own_nodes_usd > 0) rows.push({ label: "of which to your own nodes", value: money(b.to_own_nodes_usd) });
    if (typeof b.balance_usd === "number") rows.push({ label: "balance", value: money(b.balance_usd) });
  }
  if (op && b && typeof summary.combined_net_usd === "number") {
    const c = summary.combined_net_usd;
    rows.push({ label: c < 0 ? "operator and buyer together: loss" : "operator and buyer together: net", value: money(Math.abs(c)), tone: c < 0 ? "loss" : "net" });
  }
  return rows;
}

// ── storage ──────────────────────────────────────────────────────────────

const store = () => globalThis.chrome?.storage?.local;
export async function getAuth() {
  const s = store();
  return s ? (await s.get("auth")).auth || null : null;
}
export async function setAuth(auth) {
  await store().set({ auth });
}
export async function signOut() {
  const a = await getAuth();
  if (a?.kind === "oauth" && a.token) {
    await fetch(`${SITE}/api/oauth/revoke`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: a.token, client_id: a.clientId || "" }) }).catch(() => {});
  }
  await store().remove("auth");
}
export async function getMode() {
  const s = store();
  return (s && (await s.get("mode")).mode) || "user";
}
export async function setMode(mode) {
  await store().set({ mode: mode === "operator" ? "operator" : "user" });
}

// ── OAuth 2.1 (runs in the background service worker: a popup closes when the sign-in window opens) ──

async function oauthClient(redirectUri) {
  const s = store();
  const saved = (await s.get("oauthClient")).oauthClient;
  if (saved?.redirectUri === redirectUri && saved.clientId) return saved.clientId;
  const r = await fetch(`${SITE}/api/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "c0mpute browser extension", redirect_uris: [redirectUri], grant_types: ["authorization_code"], response_types: ["code"], token_endpoint_auth_method: "none" }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.client_id) throw new Error(`could not register with c0mpute.com: ${j.error_description || j.error || r.status}`);
  await s.set({ oauthClient: { clientId: j.client_id, redirectUri } });
  return j.client_id;
}

export async function signInOAuth(via = "c0mpute") {
  const identity = globalThis.chrome?.identity;
  if (!identity?.launchWebAuthFlow) throw new Error("this browser has no chrome.identity: use the CLI code sign-in");
  const redirectUri = identity.getRedirectURL("oauth");
  const clientId = await oauthClient(redirectUri);
  const { verifier, challenge } = await pkce();
  const state = randomString(16);
  const back = await identity.launchWebAuthFlow({ url: authorizeUrl({ clientId, redirectUri, challenge, state, via }), interactive: true });
  const code = codeFromRedirect(back, state);
  const r = await fetch(`${SITE}/api/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirectUri, client_id: clientId, code_verifier: verifier }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error(`sign-in did not finish: ${j.error_description || j.error || r.status}`);
  const auth = { kind: "oauth", token: j.access_token, clientId, scope: j.scope || SCOPE, at: Date.now() };
  await setAuth(auth);
  return auth;
}

// ── CLI device login ─────────────────────────────────────────────────────

/** Step 1: a code for the person to approve at c0mpute.com/cli/approve. */
export async function startDeviceLogin() {
  const r = await fetch(`${SITE}/api/v1/cli/device`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ label: "c0mpute browser extension" }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.device_code) throw new Error(`could not start the code sign-in (${r.status})`);
  return j;
}

/** Step 2: poll until approved (the key) or expired. */
export async function pollDeviceLogin(deviceCode, { intervalMs = 3000, timeoutMs = 10 * 60_000, signal } = {}) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (signal?.aborted) throw new Error("cancelled");
    const r = await fetch(`${SITE}/api/v1/cli/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ device_code: deviceCode }) });
    const j = await r.json().catch(() => ({}));
    if (r.ok && j.key) {
      const auth = { kind: "key", token: j.key, at: Date.now() };
      await setAuth(auth);
      return auth;
    }
    if (r.status === 410) throw new Error("the code expired; start again");
    await new Promise((res) => setTimeout(res, r.status === 429 ? intervalMs * 2 : intervalMs));
  }
  throw new Error("timed out waiting for approval");
}

// ── MCP ──────────────────────────────────────────────────────────────────

let rpcId = 1;
export async function callTool(name, args = {}) {
  const auth = await getAuth();
  if (!auth?.token) throw Object.assign(new Error("sign in first"), { code: "signed_out" });
  const r = await fetch(MCP_URL, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${auth.token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method: "tools/call", params: { name, arguments: args } }),
  });
  const rpc = parseRpc(await r.text());
  if (rpc.error?.code === -32001) throw Object.assign(new Error("your c0mpute sign-in ended: sign in again"), { code: "signed_out" });
  return toolText(rpc);
}
