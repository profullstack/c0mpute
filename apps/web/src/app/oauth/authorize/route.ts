import { billingClientAllowed, consentToken, parseScope, redirectMatches, tokenEq } from "@/lib/chat/oauth";
import { currentUser, oauthStore, sessionToken, siteUrl, storageStore } from "@/lib/chat/server";

export const dynamic = "force-dynamic";

/**
 * OAuth 2.1 authorization endpoint for the MCP server. GET checks the request,
 * sends a signed-out person through "Sign in with CoinPay" and back, and shows
 * a consent page; POST (the consent form) issues a code or access_denied.
 */

type Q = { client_id: string; redirect_uri: string; code_challenge: string; state: string; scope: string };

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function page(title: string, body: string, status = 200) {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · c0mpute</title><meta name="robots" content="noindex">
<style>
:root{--bg:#fff8ec;--fg:#1f2440;--muted:#5b6080;--card:#fff;--line:#e6dcc8;--ok:#2bb673;--okfg:#06210f}
@media (prefers-color-scheme:dark){:root{--bg:#0f1a33;--fg:#eef1ff;--muted:#a8b0d8;--card:#17244a;--line:#2a3a6a;--ok:#2bb673;--okfg:#06210f}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,sans-serif;padding:16px}
main{max-width:440px;width:100%;background:var(--card);border:1px solid var(--line);border-radius:18px;padding:28px}
h1{font-size:1.35rem;margin:0 0 .5rem}p{margin:.5rem 0;color:var(--muted)}b{color:var(--fg)}ul{padding-left:1.2rem;margin:.75rem 0}li{margin:.25rem 0}
.row{display:flex;gap:10px;margin-top:1.25rem}button{flex:1;font:inherit;font-weight:700;padding:.75rem 1rem;border-radius:12px;border:1px solid var(--line);background:transparent;color:var(--fg);cursor:pointer}
button.ok{background:var(--ok);border-color:var(--ok);color:var(--okfg)}small{display:block;margin-top:1rem;color:var(--muted)}code{font-size:.9em}
</style></head><body><main>${body}</main></body></html>`;
  return new Response(html, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-frame-options": "DENY", "referrer-policy": "same-origin" },
  });
}

const errorPage = (msg: string) => page("Cannot connect", `<h1>Cannot connect</h1><p>${esc(msg)}</p>`, 400);

function back(redirectUri: string, params: Record<string, string>) {
  const u = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) if (v) u.searchParams.set(k, v);
  u.searchParams.set("iss", siteUrl());
  return new Response(null, { status: 302, headers: { location: u.toString(), "cache-control": "no-store" } });
}

async function check(get: (k: string) => string | null) {
  const oauth = oauthStore();
  const client = await oauth.client(get("client_id"));
  if (!client) return { error: errorPage("Unknown app. Remove the connector and add it again.") } as const;
  const redirect = get("redirect_uri") ?? (client.redirect_uris.length === 1 ? client.redirect_uris[0] : "");
  if (!redirect || !redirectMatches(client.redirect_uris, redirect)) return { error: errorPage("That return address is not registered for this app.") } as const;
  const state = get("state") ?? "";
  if (get("response_type") !== "code") return { error: back(redirect, { error: "unsupported_response_type", state }) } as const;
  const challenge = get("code_challenge") ?? "";
  if (get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43,128}$/.test(challenge)) {
    return { error: back(redirect, { error: "invalid_request", error_description: "PKCE S256 required", state }) } as const;
  }
  const scope = parseScope(get("scope"));
  if (!scope) return { error: back(redirect, { error: "invalid_scope", error_description: "scopes: mcp, storage:write, live:publish, inference, billing, db, profile, call, account:read", state }) } as const;
  if (scope.split(" ").includes("billing") && !billingClientAllowed(client.client_id)) {
    return { error: back(redirect, { error: "invalid_scope", error_description: "billing is only for apps approved by c0mpute", state }) } as const;
  }
  const q: Q = { client_id: client.client_id, redirect_uri: redirect, code_challenge: challenge, state, scope };
  return { client, q } as const;
}

export async function GET(req: Request) {
  const url = new URL(req.url);
  const r = await check((k) => url.searchParams.get(k));
  if ("error" in r) return r.error;
  const user = await currentUser(req);
  const session = sessionToken(req);
  if (!user || user.token_kind !== "session" || !session) {
    const next = `/oauth/authorize${url.search}`;
    return new Response(null, { status: 302, headers: { location: `${siteUrl()}/signin?next=${encodeURIComponent(next)}`, "cache-control": "no-store" } });
  }
  const { client, q } = r;
  const host = new URL(q.redirect_uri).host;
  const csrf = consentToken(session, q);
  const hidden = Object.entries({ ...q, csrf })
    .map(([k, v]) => `<input type="hidden" name="${k}" value="${esc(v)}">`)
    .join("");
  const scopes = q.scope.split(" ");
  const can: string[] = [];
  if (scopes.includes("mcp")) {
    can.push(
      "publish, update and take down websites on the c0mpute network for you",
      "ask models on the network, billed to your compute balance",
      "make promo videos and manage live streams",
      "create, inspect, update and delete supported resources, including rented compute, databases, jobs, hosted sites and workspaces; execute commands on your authorized workspaces and manage your fleet",
      "start or stop paid services and spend your c0mpute balance when you approve charges; actions remain subject to the same account and operator permissions as the full MCP server",
    );
  }
  if (scopes.includes("live:publish")) {
    can.push("create and end live streams on your account and read their stream keys, billed per GB relayed to your compute balance (free tier when it is empty)");
  }
  if (scopes.includes("inference")) {
    can.push(
      "send prompts to AI models on c0mpute and have each answer charged to your compute balance (it can see your balance, not your chats, files, nodes or other keys)",
      "use the private house lane: prompts it sends that way run only on a node Profullstack operates, never a third-party node, and are deleted once answered. That node, and the app itself, can read them",
    );
  }
  if (scopes.includes("db")) {
    can.push(
      "create, list and delete your c0mpute databases (Postgres with pgvector and PostGIS, metered on your account) and read their connection tokens, so it can change their schema and data",
    );
  }
  if (scopes.includes("profile")) {
    can.push("see who you are on c0mpute (your account id, DID and name). It cannot spend, see your balance, or reach anything else on your account");
  }
  if (scopes.includes("call")) {
    can.push("get short-lived credentials for c0mpute call relays (TURN), so your calls connect when a direct path fails. The relay sees only encrypted media; it cannot reach anything else on your account");
  }
  if (scopes.includes("account:read")) {
    can.push("see your nodes, rented machines, fine-tuning jobs, hosted sites and spendable balance. It cannot change anything, spend money, or see passwords and connection details");
  }
  if (scopes.includes("billing")) {
    can.push(
      "charge your compute balance for the work it does for you (for example one charge per paid meeting), at the price it shows you first. Each charge appears in your c0mpute usage; disconnecting the app stops it",
    );
  }
  let storageNote = "";
  if (scopes.includes("storage:write")) {
    can.push("upload encrypted files into your private storage. It cannot read them: they are encrypted on your device to your own storage key, which neither the app nor c0mpute ever holds");
    const linked = await storageStore()
      .identity(user.id)
      .catch(() => null);
    storageNote = linked
      ? `<p>Your private storage: <code>${esc(linked.identity.slice(0, 18))}…</code>${linked.fingerprint ? ` (${esc(linked.fingerprint)})` : ""}. Read what it uploads with <code>c0mpute storage get</code>.</p>`
      : `<p><b>No storage identity is linked to this account yet.</b> Run <code>c0mpute storage key link</code> on your computer first, or the app's uploads will be refused.</p>`;
  }
  return page(
    "Connect",
    `<h1>Connect <b>${esc(client.name)}</b> to c0mpute?</h1>
<p>Signed in as <b>${esc(user.name || user.did || user.id)}</b>.</p>
<p>${esc(client.name)} will be able to:</p>
<ul>${can.map((c) => `<li>${esc(c)}</li>`).join("")}</ul>${storageNote}
<form method="post" action="/oauth/authorize">${hidden}
<div class="row"><button type="submit" name="decision" value="deny">Cancel</button><button class="ok" type="submit" name="decision" value="allow">Allow</button></div></form>
<small>You will be sent back to <code>${esc(host)}</code>. It gets an API key you can revoke any time in c0mpute chat (keys).</small>`,
  );
}

export async function POST(req: Request) {
  // The consent form is CSRF-bound to the session (consentToken below). The
  // origin check is extra: refuse a real foreign origin, but not `null`, which
  // browsers send for a form POST from a page with a strict referrer policy
  // (a cached copy of this page from before same-origin was set, privacy modes).
  const origin = req.headers.get("origin");
  if (origin && origin !== "null" && origin !== siteUrl() && origin !== new URL(req.url).origin) return errorPage("Cross-site request refused.");
  const form = await req.formData().catch(() => null);
  if (!form) return errorPage("Bad request.");
  const get = (k: string) => {
    const v = form.get(k);
    return typeof v === "string" ? v : null;
  };
  // check() wants the GET shape; the form carries the same fields.
  const r = await check((k) => (k === "response_type" ? "code" : k === "code_challenge_method" ? "S256" : get(k)));
  if ("error" in r) return r.error;
  const { q } = r;
  const user = await currentUser(req);
  const session = sessionToken(req);
  if (!user || user.token_kind !== "session" || !session) return errorPage("Your sign-in expired. Start the connection again from the app.");
  if (!tokenEq(get("csrf") ?? "", consentToken(session, q))) return errorPage("This consent page expired. Start the connection again from the app.");
  if (get("decision") !== "allow") return back(q.redirect_uri, { error: "access_denied", state: q.state });
  const code = await oauthStore().createCode({ client_id: q.client_id, user_id: user.id, redirect_uri: q.redirect_uri, challenge: q.code_challenge, scope: q.scope });
  return back(q.redirect_uri, { code, state: q.state });
}
