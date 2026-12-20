import { callTool, EARNINGS_PAGE, getAuth, getMode, PNL_WINDOWS, pnlRows, setMode, signOut, toolJson } from "./c0mpute.js";

const $ = (id) => document.getElementById(id);
const status = (text, err = false) => {
  $("status").textContent = text;
  $("status").className = err ? "status err" : "status";
};
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const usd = (n) => (typeof n === "number" ? `$${n.toFixed(n < 1 ? 4 : 2)}` : "-");

async function tool(name, args) {
  try {
    return await callTool(name, args);
  } catch (e) {
    if (e.code === "signed_out") {
      await signOut();
      render();
    }
    throw e;
  }
}

// ── sign-in ──────────────────────────────────────────────────────────────

function showDevice(d) {
  const box = $("code");
  if (!d) return (box.hidden = true);
  box.hidden = false;
  box.innerHTML = d.error
    ? `<p class="status err">${esc(d.error)}</p>`
    : `<p>Approve this code at c0mpute.com (a tab opened):</p><p class="code">${esc(d.user_code)}</p><p><a class="btn" target="_blank" href="${esc(d.verification_uri_complete)}">open the approval page</a></p><p class="dim">This popup can close; sign-in finishes in the background.</p>`;
}

const oauth = (via) => async () => {
  status("signing in…");
  const r = await chrome.runtime.sendMessage({ type: "signin-oauth", via });
  if (!r?.ok) status(r?.error || "sign-in failed", true);
};
$("oauth").onclick = oauth("c0mpute");
$("coinpay").onclick = oauth("coinpay");
$("device").onclick = async () => {
  status("");
  const r = await chrome.runtime.sendMessage({ type: "signin-device" });
  if (!r?.ok) return status(r?.error || "could not start", true);
  showDevice(r.device);
};
$("signout").onclick = async () => {
  await signOut();
  render();
};
chrome.runtime.onMessage.addListener((m) => {
  if (m?.type === "signed-in") render();
});

// ── earnings: cost, revenue, profit or loss ──────────────────────────────

let pnlWindow = "30d";
/** Draw the summary into the P&L card of whichever mode is showing (both share the classes). */
async function loadPnl() {
  for (const box of document.querySelectorAll(".pnl")) {
    box.querySelector(".pnl-windows").innerHTML = PNL_WINDOWS.map((w) => `<button data-window="${w}" aria-pressed="${w === pnlWindow}">${w === "all" ? "all" : w}</button>`).join("");
    for (const b of box.querySelectorAll("[data-window]")) {
      b.onclick = () => {
        pnlWindow = b.dataset.window;
        loadPnl();
      };
    }
  }
  const draw = (html) => {
    for (const el of document.querySelectorAll(".pnl-rows")) el.innerHTML = html;
  };
  try {
    const s = toolJson(await tool("earnings_pnl", { window: pnlWindow }));
    if (s.text) return draw(`<p class="dim">${esc(s.text)}</p>`);
    const rows = pnlRows(s);
    draw(
      (rows.length
        ? `<dl class="kv">${rows.map((r) => `<dt>${esc(r.label)}</dt><dd class="${r.tone === "loss" ? "loss" : ""}">${esc(r.value)}</dd>`).join("")}</dl>`
        : `<p class="dim">No nodes and no spend on this account yet.</p>`) +
        (s.notes?.length ? `<p class="dim">${s.notes.map(esc).join(" ")}</p>` : "") +
        `<p><a class="btn" target="_blank" href="${EARNINGS_PAGE}">open the full earnings page</a></p>`,
    );
  } catch (e) {
    draw(`<p class="status err">${esc(e.message)}</p>`);
  }
}

// ── modes ────────────────────────────────────────────────────────────────

for (const b of document.querySelectorAll(".modes button")) {
  b.onclick = async () => {
    await setMode(b.dataset.mode);
    render();
  };
}

// ── user mode ────────────────────────────────────────────────────────────

async function loadUser() {
  tool("whoami").then((t) => {
    const w = toolJson(t);
    $("who").textContent = w.id ? `signed in as ${w.name || w.id}${w.coinpay ? " · CoinPay connected" : " · connect CoinPay at c0mpute.com/account to pay or get paid"}` : t.split("\n")[0];
  }).catch((e) => status(e.message, true));
  tool("list_models").then((t) => {
    const m = toolJson(t);
    const ids = Array.isArray(m) ? m : Array.isArray(m.data) ? m.data.map((x) => x.id ?? x) : Array.isArray(m.models) ? m.models.map((x) => x.id ?? x) : String(m.text ?? "").split(/\s+/).filter((x) => /^[\w./:-]+$/.test(x));
    $("model").innerHTML = `<option value="">best available</option>${ids.slice(0, 60).map((id) => `<option>${esc(id)}</option>`).join("")}`;
  }).catch(() => {});
  tool("list_rentals").then((t) => {
    const list = toolJson(t);
    const rs = (Array.isArray(list) ? list : []).filter((r) => ["pending", "starting", "running"].includes(r.status));
    $("rentals").innerHTML = rs.length
      ? rs.map((r) => `<div class="card row between"><span>${esc(r.kind)} · ${esc(r.status)}${r.expires_at ? ` · until ${esc(r.expires_at.slice(11, 16))} UTC` : ""}</span>${r.connect ? `<a class="btn" target="_blank" href="${esc(r.connect)}">open</a>` : ""}</div>`).join("")
      : `<p class="dim">No running sessions.</p>`;
  }).catch((e) => ($("rentals").innerHTML = `<p class="dim">${esc(e.message)}</p>`));
  loadPnl();
}

$("ask").onsubmit = async (e) => {
  e.preventDefault();
  const prompt = $("prompt").value.trim();
  if (!prompt) return;
  const btn = e.submitter;
  btn.disabled = true;
  $("answer").hidden = false;
  $("answer").textContent = "thinking on the c0mpute network…";
  try {
    const args = { prompt, ...($("model").value ? { model: $("model").value } : {}) };
    $("answer").textContent = await tool("chat", args);
  } catch (err) {
    $("answer").textContent = err.message;
  } finally {
    btn.disabled = false;
  }
};

// ── operator mode ────────────────────────────────────────────────────────

const selected = new Set();
async function loadOperator() {
  $("nodes").innerHTML = `<p class="dim">loading your fleet…</p>`;
  try {
    const f = toolJson(await tool("fleet_list"));
    if (!f.nodes) {
      $("nodes").innerHTML = `<p class="dim">${esc(f.text)}</p>`;
      $("totals").textContent = "";
    } else {
      const on = f.nodes.filter((n) => n.online).length;
      $("totals").textContent = `${f.nodes.length} nodes · ${on} online · credited 24h ${usd(f.totals?.earned_usd?.h24)} · 30d ${usd(f.totals?.earned_usd?.d30)}`;
      $("nodes").innerHTML = f.nodes
        .map(
          (n) => `<label class="card node">
            <input type="checkbox" data-node="${esc(n.node)}" ${selected.has(n.node) ? "checked" : ""} />
            <span><span class="dot ${n.online ? "on" : ""}"></span> ${esc(n.label || n.node)}${n.paused ? " · paused" : ""}</span>
            <span class="dim">${esc(n.version ?? "")}</span>
            <span class="meta">${esc(n.class ?? "")} ${n.cores ? `${n.cores} cores` : ""} ${n.ram_gb ? `${n.ram_gb} GB` : ""} · ${n.jobs_24h ?? 0} jobs 24h · ${usd(n.earned_usd?.h24)} credited 24h${n.tags?.length ? ` · ${esc(n.tags.join(", "))}` : ""}${n.pending_commands ? ` · ${n.pending_commands} pending` : ""}</span>
          </label>`,
        )
        .join("");
      for (const c of document.querySelectorAll("[data-node]")) c.onchange = () => (c.checked ? selected.add(c.dataset.node) : selected.delete(c.dataset.node));
    }
  } catch (e) {
    $("nodes").innerHTML = `<p class="status err">${esc(e.message)}</p>`;
  }
  tool("fleet_earnings").then((t) => ($("fleetEarn").textContent = t)).catch((e) => ($("fleetEarn").textContent = e.message));
  loadPnl();
}

for (const b of document.querySelectorAll("#bulk [data-act]")) {
  b.onclick = async () => {
    if (!selected.size) return status("tick the nodes first", true);
    const act = b.dataset.act;
    if ((act === "restart" || act === "update") && !confirm(`${act} ${selected.size} node(s)?`)) return;
    status(`${act}…`);
    try {
      const r = toolJson(await tool("fleet_action", { action: act, nodes: [...selected] }));
      status(r.text ? r.text : `${act} queued for ${selected.size} node(s); they act on their next poll`);
      loadOperator();
    } catch (e) {
      status(e.message, true);
    }
  };
}
$("refresh").onclick = () => loadOperator();

// ── render ───────────────────────────────────────────────────────────────

async function render() {
  const auth = await getAuth();
  const mode = await getMode();
  $("signin").hidden = !!auth;
  document.querySelector(".modes").hidden = !auth;
  $("signout").hidden = !auth;
  $("user").hidden = !auth || mode !== "user";
  $("operator").hidden = !auth || mode !== "operator";
  for (const b of document.querySelectorAll(".modes button")) b.setAttribute("aria-selected", String(b.dataset.mode === mode));
  if (!auth) {
    const r = await chrome.runtime.sendMessage({ type: "device-status" }).catch(() => null);
    showDevice(r?.device ?? null);
    return;
  }
  status("");
  if (mode === "operator") loadOperator();
  else loadUser();
}

render();

// Live: the fleet and sessions refresh every 30 s while the panel is on screen.
setInterval(async () => {
  if (document.visibilityState !== "visible" || !(await getAuth())) return;
  if ((await getMode()) === "operator") loadOperator();
  else if (!$("answer").textContent.startsWith("thinking")) loadUser();
}, 30_000);
