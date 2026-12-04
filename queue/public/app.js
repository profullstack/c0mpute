// c0mpute queue PWA: counts, queue age, recent progress, failure details and downloads.
const view = document.getElementById('view');
const signout = document.getElementById('signout');
const dialog = document.getElementById('confirm');
const store = {
  get key() { try { return localStorage.getItem('c0q_key') || ''; } catch { return ''; } },
  set key(v) { try { v ? localStorage.setItem('c0q_key', v) : localStorage.removeItem('c0q_key'); } catch {} },
};
let timer = null;
let me = null;

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const dur = (s) => (s < 90 ? `${Math.round(s)}s` : s < 5400 ? `${Math.round(s / 60)}m` : `${(s / 3600).toFixed(1)}h`);
const mb = (n) => `${(n / 1048576).toFixed(1)} MB`;
const ago = (t) => `${dur((Date.now() - new Date(t).getTime()) / 1000)} ago`;

async function api(method, path, body) {
  const r = await fetch(path, {
    method,
    headers: { authorization: `Bearer ${store.key}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (r.status === 401) { store.key = ''; me = null; route(); throw new Error('signed out'); }
  if (!r.ok) throw new Error(j?.error?.message || `HTTP ${r.status}`);
  return j;
}

function chips(c) {
  return `<div class="chips">${['queued', 'running', 'succeeded', 'failed', 'canceled']
    .map((k) => `<div class="chip ${k}"><b>${c[k]}</b><span>${k}</span></div>`).join('')}</div>`;
}
function bar(c, total) {
  const w = (n) => `${(100 * n) / Math.max(total, 1)}%`;
  return `<div class="bar"><i class="s" style="width:${w(c.succeeded)}"></i><i class="f" style="width:${w(c.failed)}"></i><i class="c" style="width:${w(c.canceled)}"></i><i class="r" style="width:${w(c.running)}"></i></div>`;
}

async function login() {
  const lim = await fetch('/v1/limits').then((r) => r.json()).catch(() => null);
  view.innerHTML = `
    <h1>Distributed job queue</h1>
    <p class="dim">Submit media, close the laptop, come back to one outcome per job. Workers pull jobs as slots open and finish each other's work if a machine drops out.</p>
    <form id="f" class="card">
      <label for="k">API key</label>
      <input id="k" type="password" autocomplete="current-password" placeholder="c0q_..." required>
      <button>Open my jobs</button>
      <p class="dim" id="msg"></p>
    </form>
    ${lim ? `<h2>Published limits</h2><div class="card dim">
      Input up to ${mb(lim.limits.max_input_bytes)} · runtime up to ${dur(lim.limits.max_runtime_seconds)} · results kept ${lim.limits.retention_days} days<br>
      Up to ${lim.limits.max_group_jobs} jobs per group · ${lim.limits.max_attempts} attempts per job<br>
      Presets: ${lim.presets.map((p) => esc(p.id)).join(', ')}</div>` : ''}
    <h2>Submit from a terminal</h2>
    <pre>curl -fsSL ${esc(location.origin)}/install.sh | sh
c0q login --url ${esc(location.origin)} --key &lt;api key&gt;
c0q submit *.mov --preset h264-720p --watch</pre>
    <p class="dim">Agents: MCP endpoint at <span class="mono">${esc(location.origin)}/mcp</span> with the same key.</p>`;
  document.getElementById('f').onsubmit = async (e) => {
    e.preventDefault();
    store.key = document.getElementById('k').value.trim();
    try { me = await api('GET', '/v1/whoami'); route(); } catch { document.getElementById('msg').textContent = 'That key was not accepted.'; }
  };
}

async function home() {
  const [{ groups }, ov] = await Promise.all([api('GET', '/v1/groups'), me.role === 'operator' ? api('GET', '/v1/admin/overview') : null]);
  let html = '';
  if (ov) {
    html += `<h2>Operator</h2><div class="card">
      <div class="row"><span>Slots in use</span><b>${ov.slots.active} / ${ov.slots.capacity}</b></div>
      <div class="row"><span>Lease expirations (1h / 24h)</span><b>${ov.lease_expirations.last_hour} / ${ov.lease_expirations.last_24h}</b></div>
      <div class="row"><span>Stale completions</span><b>${ov.stale_completions}</b></div>
      ${ov.queue.map((q) => `<div class="row"><span>${esc(q.preset)}: ${q.ready} ready, ${q.delayed} delayed</span><b>${q.ready ? `oldest ${dur(q.oldest_ready_age_seconds)}` : ''}</b></div>${q.ready && !q.compatible_workers_online ? `<div class="err">No online worker supports ${esc(q.preset)}.</div>` : ''}`).join('')}
      <details><summary>${ov.workers.length} worker(s)</summary><table>${ov.workers.map((w) => `<tr><td>${esc(w.name)}</td><td>${w.status === 'revoked' ? 'revoked' : w.draining ? 'draining' : w.online ? 'online' : 'offline'}</td><td>${w.active}/${w.slots}</td><td>${w.last_seen_at ? ago(w.last_seen_at) : 'never'}</td></tr>`).join('')}</table></details>
      <details><summary>Retry reasons (24h)</summary><div class="dim">${Object.entries(ov.retry_reasons_24h).map(([k, v]) => `${esc(k)}: ${v}`).join(' · ') || 'none'}</div></details>
    </div>`;
  }
  html += `<h2>Recent groups</h2>`;
  if (!groups.length) html += `<div class="card dim">No submissions yet. Use <span class="mono">c0q submit</span> or the MCP tools to send your first group.</div>`;
  for (const g of groups) {
    const c = g.counts;
    html += `<a class="card" href="#/g/${esc(g.id)}">
      <div class="row"><b>${esc(g.name || g.id)}</b><span class="state ${g.done ? (c.failed ? 'failed' : 'succeeded') : 'running'}">${g.done ? 'finished' : 'in progress'}</span></div>
      <div class="dim">${c.succeeded + c.failed + c.canceled} of ${g.job_count} finished${c.failed ? ` · ${c.failed} failed` : ''}${c.queued ? ` · oldest queued ${dur(g.oldest_queued_age_seconds)}` : ''} · ${ago(g.created_at)}</div>
      ${bar(c, g.job_count)}</a>`;
  }
  view.innerHTML = html;
}

function jobCard(j) {
  let body = '';
  if (j.state === 'running') body = `<div class="dim">${esc(j.stage)} · ${Math.round((j.progress || 0) * 100)}% · attempt ${j.attempts} of ${j.max_attempts}</div><div class="bar"><i class="r" style="width:${(j.progress || 0) * 100}%"></i></div>`;
  if (j.state === 'queued') body = `<div class="dim">${esc(j.waiting?.message || '')}${j.next_eligible_at ? ` · next try ${new Date(j.next_eligible_at).toLocaleTimeString()}` : ''} · waiting ${dur(j.queue_age_seconds)}</div>`;
  if (j.error && j.state !== 'succeeded') body += `<div class="err"><b>${esc(j.error.code)}</b> ${esc(String(j.error.message || '').slice(0, 300))}</div>`;
  if (j.state === 'succeeded') {
    const m = j.result.media || {};
    body = `<div class="row"><span class="dim">${mb(j.result.size_bytes)} · ${m.width || '?'}×${m.height || '?'} ${esc(m.vcodec || '')}${j.result.expired ? ' · expired' : ` · kept until ${new Date(j.result.expires_at).toLocaleDateString()}`}</span>
      ${j.result.expired ? '' : `<button class="small" data-dl="${esc(j.id)}">Download</button>`}</div>`;
  }
  if (j.rerun_job_id) body += `<div class="dim">Rerun as <span class="mono">${esc(j.rerun_job_id)}</span></div>`;
  const hist = j.attempts ? `<details data-att="${esc(j.id)}"><summary>Attempt history (${j.attempts})</summary><div class="dim">Loading…</div></details>` : '';
  return `<div class="card"><div class="row"><b>${esc(j.filename || j.input_id)}</b><span class="state ${j.state}">${j.state}</span></div>
    <div class="dim mono">${esc(j.preset)} · ${esc(j.id)}</div>${body}${hist}</div>`;
}

async function group(id) {
  const g = await api('GET', `/v1/groups/${encodeURIComponent(id)}`);
  const c = g.counts;
  const open = c.queued + c.running;
  // Keep attempt panels open across refreshes.
  const openIds = new Set([...view.querySelectorAll('details[data-att][open]')].map((d) => d.dataset.att));
  const order = { running: 0, failed: 1, queued: 2, canceled: 3, succeeded: 4 };
  view.innerHTML = `<p><a href="#/">&larr; All groups</a></p>
    <h1>${esc(g.name || g.id)}</h1>
    <div class="dim mono">${esc(g.id)} · submitted ${ago(g.created_at)}${g.rerun_of ? ` · rerun of <a href="#/g/${esc(g.rerun_of)}">${esc(g.rerun_of)}</a>` : ''}</div>
    ${chips(c)}${bar(c, g.job_count)}
    <p class="dim">${g.done ? 'Every job has finished.' : `${open} unfinished`}${c.queued ? ` · oldest queued ${dur(g.oldest_queued_age_seconds)}` : ''}${g.next_eligible_at ? ` · next retry ${new Date(g.next_eligible_at).toLocaleTimeString()}` : ''}</p>
    <p>${open ? `<button class="danger small" id="cancel">Cancel ${open} unfinished</button> ` : ''}${c.failed + c.canceled ? `<button class="ghost small" id="rerun">Rerun ${c.failed + c.canceled} failed or canceled</button>` : ''}</p>
    ${[...g.jobs].sort((a, b) => order[a.state] - order[b.state] || a.index - b.index).map(jobCard).join('')}`;

  const loadAttempts = async (d) => {
    const { attempts } = await api('GET', `/v1/jobs/${d.dataset.att}/attempts`);
    d.querySelector('div').outerHTML = `<table><tr><th>#</th><th>state</th><th>worker</th><th>times</th></tr>${attempts.map((a) => `<tr><td>${a.number}</td><td>${esc(a.state)}${a.error_code ? `<br><span class="err">${esc(a.error_code)}</span>` : ''}</td><td class="mono">${esc(a.worker_id.slice(0, 12))}</td><td>${a.timings?.exec_ms ? `dl ${a.timings.download_ms}ms · cpu ${a.timings.exec_ms}ms · up ${a.timings.upload_ms}ms` : new Date(a.claimed_at).toLocaleTimeString()}</td></tr>`).join('')}</table>`;
  };
  view.querySelectorAll('details[data-att]').forEach((d) => {
    d.addEventListener('toggle', () => { if (d.open && d.querySelector('div')) loadAttempts(d).catch(() => {}); });
    if (openIds.has(d.dataset.att)) d.open = true;
  });
  view.querySelectorAll('[data-dl]').forEach((b) => (b.onclick = async () => {
    const r = await api('POST', `/v1/jobs/${b.dataset.dl}/result-url`);
    location.href = r.url;
  }));
  const cancel = document.getElementById('cancel');
  if (cancel) cancel.onclick = () => {
    // Confirm with the number of jobs the cancellation affects.
    document.getElementById('confirm-text').textContent = `Cancel ${open} unfinished job${open === 1 ? '' : 's'} in this group? ${c.running} running now will stop; finished jobs keep their results.`;
    document.getElementById('confirm-yes').textContent = `Cancel ${open} job${open === 1 ? '' : 's'}`;
    dialog.onclose = async () => { if (dialog.returnValue === 'yes') { await api('POST', `/v1/groups/${g.id}/cancel`); route(); } };
    dialog.showModal();
  };
  const rerun = document.getElementById('rerun');
  if (rerun) rerun.onclick = async () => { const n = await api('POST', `/v1/groups/${g.id}/rerun`, {}); location.hash = `#/g/${n.id}`; };
}

async function route() {
  clearTimeout(timer);
  signout.hidden = !store.key;
  if (!store.key) return login();
  try {
    if (!me) me = await api('GET', '/v1/whoami');
    const m = /^#\/g\/([\w-]+)/.exec(location.hash);
    if (dialog.open) { /* leave the page alone while confirming */ } else if (m) await group(m[1]); else await home();
  } catch (e) {
    if (store.key) view.innerHTML = `<div class="card err">${esc(e.message)}</div><p><a href="#/">Back</a></p>`;
  }
  if (store.key && !document.hidden) timer = setTimeout(route, 3000);
}

signout.onclick = () => { store.key = ''; me = null; location.hash = '#/'; route(); };
addEventListener('hashchange', route);
document.addEventListener('visibilitychange', () => { if (!document.hidden) route(); });
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
route();
