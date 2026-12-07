// c0mpute queue PWA: drop videos to convert them, follow every job, download each result.
import { md5File } from '/md5.js';
const view = document.getElementById('view');
const how = document.getElementById('how');
const who = document.getElementById('who');
const signout = document.getElementById('signout');
const dialog = document.getElementById('confirm');
let timer = null;
// undefined = not asked yet, null = signed out, else { role, name, sub, ... } from /v1/whoami.
let me;
let uploading = false;

// The page signs in with c0mpute and keeps an httpOnly session cookie. Keys once kept in the
// browser, and the old #key= links, are dropped.
try { localStorage.removeItem('c0q_key'); } catch {}
if (/[#&]key=/.test(location.hash)) history.replaceState(null, '', location.pathname);
const signinError = new URLSearchParams(location.search).get('signin_error');
if (signinError) history.replaceState(null, '', location.pathname + location.hash);

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const dur = (s) => (s < 90 ? `${Math.round(s)}s` : s < 5400 ? `${Math.round(s / 60)}m` : `${(s / 3600).toFixed(1)}h`);
const mb = (n) => `${(n / 1048576).toFixed(1)} MB`;
const ago = (t) => `${dur((Date.now() - new Date(t).getTime()) / 1000)} ago`;

async function api(method, path, body, headers = {}) {
  const r = await fetch(path, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (r.status === 401) { const was = me; me = null; if (was) route(); throw new Error('signed out'); }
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

let limits = null;
/** Published limits fill the numbers in the how-it-works text, so it never disagrees with the server. */
async function loadLimits() {
  if (limits) return limits;
  limits = await fetch('/v1/limits').then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (limits) {
    how.querySelectorAll('[data-lim]').forEach((el) => { const v = limits.limits[el.dataset.lim]; if (v != null) el.textContent = v; });
    how.querySelectorAll('[data-presets]').forEach((el) => { el.textContent = limits.presets.map((p) => p.name).join(', '); });
  }
  return limits;
}

function limitsCard(lim) {
  return lim ? `<h2>Published limits</h2><div class="card dim">
      Input up to ${mb(lim.limits.max_input_bytes)} · runtime up to ${dur(lim.limits.max_runtime_seconds)} · results kept ${lim.limits.retention_days} days<br>
      Up to ${lim.limits.max_group_jobs} jobs per group · ${lim.limits.max_attempts} attempts per job<br>
      Presets: ${lim.presets.map((p) => esc(p.id)).join(', ')}</div>` : '';
}

/** Signed out: what this is, one button, and the explanation underneath. */
async function landing() {
  const lim = await loadLimits();
  view.innerHTML = `
    <h1>A waiting line for big batches of work</h1>
    <p class="lead">Hand over up to ${lim ? lim.limits.max_group_jobs : 100} videos, close the page, and come back to one finished file per video. The work runs on the c0mpute network.</p>
    ${signinError ? `<div class="card err">${esc(signinError)}</div>` : ''}
    <p class="cta"><a class="btn big" id="signin" href="/auth/c0mpute">Sign in with c0mpute</a></p>
    <p class="dim">You sign in with your c0mpute account. This site learns who you are and nothing else: it keeps no key to your account.</p>
    ${limitsCard(lim)}`;
}

/** Signed in, not approved yet. */
function pending() {
  view.innerHTML = `
    <h1>You are signed in. Your account is waiting for approval.</h1>
    <div class="card">
      <p>The queue is in a pilot, so an operator approves each account once. Nothing more is needed from you: come back later and this page will show the upload box.</p>
      <p class="dim">Your c0mpute account: <span class="mono">${esc(me.sub)}</span></p>
    </div>`;
}

async function home() {
  const op = me.role === 'operator';
  const [{ groups }, ov, tn] = await Promise.all([api('GET', '/v1/groups'), op ? api('GET', '/v1/admin/overview') : null, op ? api('GET', '/v1/admin/tenants') : null]);
  let html = me.role === 'tenant' ? `<h1>Convert videos</h1>
    <label class="drop" id="drop" for="pick">
      <input id="pick" type="file" accept="video/*,audio/*,.mkv,.mov,.mp4,.webm,.avi" multiple hidden>
      <b>Drop videos here</b><span>or click to choose files · converted to H.264 720p MP4</span>
    </label>
    <div id="up"></div>` : '';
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
  if (tn) {
    const waiting = tn.tenants.filter((t) => !t.approved_at);
    const label = (t) => `<b>${esc(t.c0mpute_name || t.name)}</b>${t.c0mpute_sub ? `<div class="dim mono">${esc(t.c0mpute_sub)}</div>` : ''}`;
    html += `<h2>Accounts</h2><div class="card">
      ${waiting.length ? waiting.map((t) => `<div class="row"><span>${label(t)}</span><button class="small" data-approve="${esc(t.id)}">Approve</button></div>`).join('') : '<div class="dim">No account is waiting for approval.</div>'}
      <details><summary>${tn.tenants.length - waiting.length} approved account(s)</summary>${tn.tenants.filter((t) => t.approved_at).map((t) => `<div class="row"><span>${label(t)}</span><button class="ghost small" data-suspend="${esc(t.id)}">Suspend</button></div>`).join('')}</details>
    </div>`;
  }
  html += `<h2>${me.role === 'tenant' ? 'Your conversions' : 'Recent groups'}</h2>`;
  if (!groups.length) html += `<div class="card dim">${op ? 'No one has submitted anything yet.' : 'Nothing yet. Drop a video above to start.'}</div>`;
  for (const g of groups) {
    const c = g.counts;
    html += `<a class="card" href="#/g/${esc(g.id)}">
      <div class="row"><b>${esc(g.name || g.id)}</b><span class="state ${g.done ? (c.failed ? 'failed' : 'succeeded') : 'running'}">${g.done ? 'finished' : 'in progress'}</span></div>
      <div class="dim">${c.succeeded + c.failed + c.canceled} of ${g.job_count} finished${c.failed ? ` · ${c.failed} failed` : ''}${c.queued ? ` · oldest queued ${dur(g.oldest_queued_age_seconds)}` : ''} · ${ago(g.created_at)}</div>
      ${bar(c, g.job_count)}</a>`;
  }
  if (me.role === 'tenant') html += `<details><summary>For developers: terminal, API and agents</summary>
    <p class="dim">The <a href="#/how">how it works</a> page has the commands. They need an API key, shown once:</p>
    <p><button class="ghost small" id="mkkey">Make an API key</button></p><div id="keyout"></div></details>`;
  view.innerHTML = html;
  view.querySelectorAll('[data-approve],[data-suspend]').forEach((b) => (b.onclick = async () => {
    b.disabled = true;
    await api('PATCH', `/v1/admin/tenants/${b.dataset.approve || b.dataset.suspend}`, { approved: !!b.dataset.approve });
    route();
  }));
  const mkkey = document.getElementById('mkkey');
  if (mkkey) mkkey.onclick = async () => {
    clearTimeout(timer); // the key is shown once: do not redraw over it
    const k = await api('POST', '/v1/keys', { label: 'web' });
    document.getElementById('keyout').innerHTML = `<pre>${esc(k.api_key)}</pre><p class="dim">Copy it now. It is not shown again.</p>`;
  };
  const drop = document.getElementById('drop');
  if (drop) {
    document.getElementById('pick').onchange = (e) => upload([...e.target.files]);
    drop.ondragover = (e) => { e.preventDefault(); drop.classList.add('over'); };
    drop.ondragleave = () => drop.classList.remove('over');
    drop.ondrop = (e) => { e.preventDefault(); drop.classList.remove('over'); upload([...e.dataTransfer.files]); };
  }
}

/** Hash, upload and submit the chosen files as one group, then open that group. */
async function upload(files) {
  if (uploading || !files.length) return;
  const lim = await fetch('/v1/limits').then((r) => r.json());
  const max = lim.limits.max_group_jobs;
  const up = document.getElementById('up');
  const tooBig = files.filter((f) => f.size > lim.limits.max_input_bytes || !f.size);
  files = files.filter((f) => !tooBig.includes(f)).slice(0, max);
  if (!files.length) { up.innerHTML = `<div class="card err">Those files are empty or over the ${mb(lim.limits.max_input_bytes)} limit.</div>`; return; }
  uploading = true;
  clearTimeout(timer); // the page must not redraw under the progress list
  document.getElementById('drop').hidden = true;
  up.innerHTML = files.map((f, i) => `<div class="card"><div class="row"><b>${esc(f.name)}</b><span class="dim" id="u${i}">waiting</span></div><div class="bar"><i class="r" id="b${i}" style="width:0"></i></div></div>`).join('')
    + (tooBig.length ? `<div class="card err">Skipped ${tooBig.length} file(s) that are empty or over ${mb(lim.limits.max_input_bytes)}.</div>` : '');
  const say = (i, text, frac) => { document.getElementById(`u${i}`).textContent = text; if (frac != null) document.getElementById(`b${i}`).style.width = `${frac * 100}%`; };
  const jobs = [];
  let failed = 0;
  for (const [i, f] of files.entries()) {
    try {
      const md5 = await md5File(f, (p) => say(i, `checking ${Math.round(p * 100)}%`, p * 0.2));
      const inp = await api('POST', '/v1/inputs', { filename: f.name, size_bytes: f.size, md5, content_type: f.type || undefined });
      await put(inp.upload.url, f, (p) => say(i, `uploading ${Math.round(p * 100)}%`, 0.2 + p * 0.8));
      await api('POST', `/v1/inputs/${inp.input_id}/finalize`);
      jobs.push({ input_id: inp.input_id, preset: 'h264-720p' });
      say(i, 'uploaded', 1);
    } catch (e) {
      failed++;
      say(i, `failed: ${e.message}`, 0);
    }
  }
  uploading = false;
  if (!jobs.length) { up.insertAdjacentHTML('beforeend', `<p><button id="again">Try again</button></p>`); document.getElementById('again').onclick = route; return; }
  const name = files.length === 1 ? files[0].name : `${jobs.length} videos, ${new Date().toLocaleString()}`;
  const g = await api('POST', '/v1/groups', { name, jobs }, { 'idempotency-key': `web-${crypto.randomUUID()}` });
  location.hash = `#/g/${g.id}`;
  if (failed) alert(`${failed} file(s) could not be uploaded; the other ${jobs.length} are converting.`);
}

/** PUT with upload progress (fetch cannot report it). */
function put(url, file, onProgress) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open('PUT', url);
    x.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    x.onload = () => (x.status < 300 ? resolve() : reject(new Error(`upload failed (${x.status})`)));
    x.onerror = () => reject(new Error('upload failed: connection lost'));
    x.send(file);
  });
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
    <p>${c.succeeded ? `<button id="dlall">Download ${c.succeeded === 1 ? 'the result' : `all ${c.succeeded} results`}</button> ` : ''}${open ? `<button class="danger small" id="cancel">Cancel ${open} unfinished</button> ` : ''}${c.failed + c.canceled ? `<button class="ghost small" id="rerun">Rerun ${c.failed + c.canceled} failed or canceled</button>` : ''}</p>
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
  const dlall = document.getElementById('dlall');
  if (dlall) dlall.onclick = async () => {
    // One download at a time: browsers block a burst of them.
    for (const j of g.jobs.filter((x) => x.state === 'succeeded' && !x.result.expired)) {
      const r = await api('POST', `/v1/jobs/${j.id}/result-url`);
      const a = Object.assign(document.createElement('a'), { href: r.url, download: r.filename });
      document.body.append(a); a.click(); a.remove();
      await new Promise((ok) => setTimeout(ok, 700));
    }
  };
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
  if (me === undefined) me = await fetch('/v1/whoami').then((r) => (r.ok ? r.json() : null)).catch(() => null);
  signout.hidden = !me;
  who.hidden = !me;
  who.textContent = me ? me.name || me.sub || me.role : '';
  const onHow = /^#\/how/.test(location.hash);
  // The explanation is on the page for anyone who has nothing else to look at, and at #/how.
  how.hidden = !(onHow || !me || me.role === 'pending');
  loadLimits();
  if (onHow) requestAnimationFrame(() => how.scrollIntoView({ block: 'start' }));
  if (onHow) {
    if (!me) return landing();
    const back = Object.assign(document.createElement('a'), { href: '#/', textContent: me.role === 'operator' ? '\u2190 Back to the queue' : '\u2190 Back to your conversions' });
    const p = document.createElement('p');
    p.append(back);
    view.replaceChildren(p);
    return;
  }
  if (!me) return landing();
  if (me.role === 'pending') {
    pending();
    // Approval shows up on its own.
    if (!document.hidden) timer = setTimeout(() => { me = undefined; route(); }, 30000);
    return;
  }
  try {
    const m = /^#\/g\/([\w-]+)/.exec(location.hash);
    if (dialog.open || uploading) { /* leave the page alone while confirming or uploading */ } else if (m) await group(m[1]); else await home();
  } catch (e) {
    if (me) view.innerHTML = `<div class="card err">${esc(e.message)}</div><p><a href="#/">Back</a></p>`;
  }
  // The home page holds the file picker, so it is redrawn less often than a running group.
  if (me && !document.hidden) timer = setTimeout(route, /^#\/g\//.test(location.hash) ? 3000 : 15000);
}

// Signing out ends the session on the server first; only then does the page forget who was here.
signout.onclick = async () => {
  signout.disabled = true;
  try {
    const r = await fetch('/auth/signout', { method: 'POST' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    me = null;
    uploading = false;
    location.hash = '#/';
    await route();
  } catch (e) {
    alert(`Could not sign out (${e.message}). Check your connection and try again.`);
  } finally {
    signout.disabled = false;
  }
};
addEventListener('hashchange', () => route());
document.addEventListener('visibilitychange', () => { if (!document.hidden) route(); });
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
route();
