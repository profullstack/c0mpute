// c0mpute queue PWA. "/" lists the tools (job types); each tool has its own page at "/<tool>":
// pick a preset, see the quote, drop files, follow every job, then preview, download, retry or
// cancel each one and read its receipt.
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
// The preset chosen on each tool page, kept across redraws (in memory: this page stores nothing).
const chosenFor = { transcode: 'h264-720p' };
// Which tool page this is: "/audio" is "audio"; empty on the directory.
const TOOL_ID = location.pathname.replace(/^\/+|\/+$/g, '');
// The page (its hash) on which a preview or receipt is open: it is not redrawn under it.
let showing = null;

// The page signs in with c0mpute and keeps an httpOnly session cookie. Keys once kept in the
// browser, and the old #key= links, are dropped.
try { localStorage.removeItem('c0q_key'); } catch {}
if (/[#&]key=/.test(location.hash)) history.replaceState(null, '', location.pathname);
const signinError = new URLSearchParams(location.search).get('signin_error');
if (signinError) history.replaceState(null, '', location.pathname + location.hash);

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const dur = (s) => (s < 90 ? `${Math.round(s)}s` : s < 5400 ? `${Math.round(s / 60)}m` : `${(s / 3600).toFixed(1)}h`);
const mb = (n) => (n < 104858 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1048576).toFixed(1)} MB`);
const ago = (t) => `${dur((Date.now() - new Date(t).getTime()) / 1000)} ago`;
const usd = (s) => `$${String(s).replace(/(\.\d\d\d*?)0+$/, '$1')}`;
/** One line about what a preset makes, from the published metadata. */
const presetLine = (p) => {
  const ext = p.ext.toUpperCase();
  if (p.kind === 'hls-bundle') return `HLS, ${p.renditions.map((r) => `${r.height}p`).join(' / ')}, one ZIP`;
  if (p.kind === 'ocr') return 'plain text';
  if (p.kind === 'stt') return `${ext} transcript`;
  if (p.content_type.startsWith('image/')) return `JPEG, ${p.width} px wide`;
  if (p.video_codec) return `${p.video_codec.toUpperCase()} ${p.height}p ${ext}`;
  return `${ext} audio`;
};
/** What was made, from a result's media description. */
const mediaLine = (m) => {
  if (m.container === 'hls') return `HLS ${(m.renditions || []).map((r) => `${r.height}p`).join(' / ')} · ${m.segments} segments`;
  if (m.language && m.model) return `${m.words} words · ${esc(m.language)}${m.duration_seconds ? ` · ${dur(m.duration_seconds)} of audio` : ''}`;
  if (m.container === 'txt') return `${m.pages} page${m.pages === 1 ? '' : 's'} · ${m.words} words`;
  if (m.width) return `${m.width}×${m.height} ${esc(m.vcodec || '')}`;
  return `${esc(m.acodec || '')} audio${m.duration_seconds ? ` · ${dur(m.duration_seconds)}` : ''}`;
};
/** The tools with whether a worker that can run each is online. Asked for on every draw: it changes. */
const loadTools = () => fetch('/v1/tools').then((r) => (r.ok ? r.json() : null)).then((j) => j?.tools || []).catch(() => []);
const toolCards = (tools) => `<div class="tools">${tools.map((t) => `<a class="card" href="${esc(t.path)}">
    <div class="row"><b>${esc(t.title)}</b><span class="state ${t.available ? 'succeeded' : 'canceled'}">${t.available ? 'available' : 'no worker online'}</span></div>
    <div class="dim">${esc(t.summary)}</div><div class="dim">${esc(t.output)}.</div></a>`).join('')}</div>`;

async function api(method, path, body, headers = {}) {
  const r = await fetch(path, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (r.status === 401) { const was = me; me = null; if (was) route(); throw new Error('signed out'); }
  if (!r.ok) throw Object.assign(new Error(j?.error?.message || `HTTP ${r.status}`), { code: j?.error?.code, details: j?.error?.details || {} });
  return j;
}

/** An error, with the step that gets past it when there is one: connect billing, or add to the balance. */
function errorHtml(e) {
  const d = e.details || {};
  const next = d.top_up_url ? `<a class="btn" href="${esc(d.top_up_url)}" target="_blank" rel="noopener">Add to your c0mpute balance</a>`
    : e.code === 'billing_required' ? '<a class="btn" href="/auth/c0mpute?billing=1">Connect billing</a>'
    : e.code === 'billing_unavailable' && d.group_id ? `<a class="btn" href="#/g/${esc(d.group_id)}">Open the batch to pay for it</a>` : '';
  return `<div class="card err">${esc(e.message)}${next ? `<p>${next}</p>` : ''}</div>`;
}

/** The account's standing where prices are set: the free allowance, credit, and billing. */
function accountCard(a) {
  if (!a || !a.priced) return '';
  return `<div class="card" id="account">
    <div class="row"><span>Free this month</span><b>${usd(a.used_this_month_usd)} of ${usd(a.free_monthly_usd)} used</b></div>
    ${a.credit_micros ? `<div class="row"><span>Credit from failed or canceled jobs</span><b>${usd(a.credit_usd)}</b></div>` : ''}
    <div class="row"><span>Beyond that, paid from your c0mpute balance</span>${a.billing.connected
    ? '<span><span class="state succeeded">billing connected</span> <button class="ghost small" id="billing-off">Disconnect</button></span>'
    : '<a class="btn small" href="/auth/c0mpute?billing=1">Connect billing</a>'}</div>
  </div>`;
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
      Presets: ${lim.presets.map((p) => esc(p.id)).join(', ')}<br>
      ${lim.pricing.priced ? `${usd(lim.pricing.free_monthly_usd)} of work is free per account each month. Beyond that, a batch is quoted before you submit and paid from your c0mpute balance.` : 'Jobs are not priced: nothing is charged.'}</div>` : '';
}

/** Signed out: what this is, one button, and the explanation underneath. */
async function landing() {
  const [lim, tools] = await Promise.all([loadLimits(), loadTools()]);
  const tool = tools.find((t) => t.id === TOOL_ID);
  view.innerHTML = `
    ${tool ? `<p><a href="/">&larr; All tools</a></p><h1>${esc(tool.title)}</h1><p class="lead">${esc(tool.summary)} ${esc(tool.output)}.</p>`
    : `<h1>A waiting line for big batches of work</h1>
    <p class="lead">Hand over up to ${lim ? lim.limits.max_group_jobs : 100} files, close the page, and come back to one finished result per file. The work runs on the c0mpute network.</p>`}
    ${signinError ? `<div class="card err">${esc(signinError)}</div>` : ''}
    <p class="cta"><a class="btn big" id="signin" href="/auth/c0mpute">Sign in with c0mpute</a></p>
    <p class="dim">You sign in with your c0mpute account. Signing in tells this site who you are and nothing else. Paying for work beyond the free allowance is a separate step you take yourself.</p>
    ${tool ? '' : `<h2>Tools</h2>${toolCards(tools)}`}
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
  // Anyone with an account of their own can submit: a tenant, or an operator signed in with c0mpute.
  const canSubmit = me.role === 'tenant' || (op && !!me.tenantId);
  const onTool = !!TOOL_ID;
  // The operator panels live on the directory; a tool page is about that tool.
  const acct = canSubmit ? await api('GET', '/v1/account').catch(() => null) : null;
  const [{ groups }, ov, tn, lim, tools] = await Promise.all([api('GET', '/v1/groups'), op && !onTool ? api('GET', '/v1/admin/overview') : null, op && !onTool ? api('GET', '/v1/admin/tenants') : null, loadLimits(), loadTools()]);
  const tool = tools.find((t) => t.id === TOOL_ID);
  const presets = lim && tool ? lim.presets.filter((p) => p.tool === tool.id) : [];
  if (tool && !presets.some((p) => p.name === chosenFor[tool.id])) chosenFor[tool.id] = presets[0]?.name;
  const now = tool ? presets.find((p) => p.name === chosenFor[tool.id]) : null;
  document.title = tool ? `${tool.title} · c0mpute queue` : 'c0mpute queue';
  let html = '';
  if (tool) {
    html += `<p><a href="/">&larr; All tools</a></p><h1>${esc(tool.title)}</h1><p class="lead">${esc(tool.summary)} ${esc(tool.output)}.</p>`;
    if (!tool.available) html += '<div class="card err">No worker that can run this tool is online right now. Jobs you submit wait in line until one is.</div>';
    if (canSubmit) html += `
    <p><label for="preset">Make </label><select id="preset">${presets.map((p) => `<option value="${esc(p.name)}"${p.name === chosenFor[tool.id] ? ' selected' : ''}>${esc(p.name)}: ${esc(presetLine(p))}</option>`).join('')}</select></p>
    <p class="dim" id="preset-about">${now ? esc(now.description) : ''}</p>
    <label class="drop" id="drop" for="pick">
      <input id="pick" type="file" accept="${esc(tool.accept)}" multiple hidden>
      <b>Drop files here</b><span>or click to choose files</span>
    </label>
    <div id="up"></div>`;
  } else {
    html += `<h1>Tools</h1><p class="lead">Pick what you want done. Each tool takes a batch of files, runs one job per file, and keeps the results for you to download.</p>${toolCards(tools)}`;
  }
  if (ov) {
    // Revoked workers can never take a job again: fold them away from the ones that can.
    const workerRow = (w) => `<tr><td>${esc(w.name)}</td><td>${w.status === 'revoked' ? 'revoked' : w.draining ? 'draining' : w.online ? 'online' : 'offline'}</td><td>${w.active}/${w.slots}</td><td>${w.last_seen_at ? ago(w.last_seen_at) : 'never'}</td></tr>`;
    const live = ov.workers.filter((w) => w.status !== 'revoked');
    const revoked = ov.workers.filter((w) => w.status === 'revoked');
    html += `<h2>Operator</h2><div class="card">
      <div class="row"><span>Slots in use</span><b>${ov.slots.active} / ${ov.slots.capacity}</b></div>
      <div class="row"><span>Lease expirations (1h / 24h)</span><b>${ov.lease_expirations.last_hour} / ${ov.lease_expirations.last_24h}</b></div>
      <div class="row"><span>Stale completions</span><b>${ov.stale_completions}</b></div>
      ${ov.queue.map((q) => `<div class="row"><span>${esc(q.preset)}: ${q.ready} ready, ${q.delayed} delayed</span><b>${q.ready ? `oldest ${dur(q.oldest_ready_age_seconds)}` : ''}</b></div>${q.ready && !q.compatible_workers_online ? `<div class="err">No online worker supports ${esc(q.preset)}.</div>` : ''}`).join('')}
      <details><summary>${live.length} worker(s)${live.length ? `, ${live.filter((w) => w.online && !w.draining).length} online` : ''}</summary><table>${live.map(workerRow).join('')}</table>
        ${revoked.length ? `<details><summary>${revoked.length} revoked</summary><p class="dim">A revoked worker's token no longer works. It stays listed because its past attempts name it.</p><table>${revoked.map(workerRow).join('')}</table></details>` : ''}</details>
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
  html += accountCard(acct);
  html += `<h2>${op ? 'Recent jobs, all accounts and tools' : 'Your jobs, all tools'}</h2>`;
  if (!groups.length) html += `<div class="card dim">${op ? 'No one has submitted anything yet.' : 'Nothing yet.'}</div>`;
  for (const g of groups) {
    const c = g.counts;
    html += `<a class="card" href="#/g/${esc(g.id)}">
      <div class="row"><b>${esc(g.name || g.id)}</b><span class="state ${g.done ? (c.failed ? 'failed' : 'succeeded') : 'running'}">${g.done ? 'finished' : 'in progress'}</span></div>
      <div class="dim">${c.succeeded + c.failed + c.canceled} of ${g.job_count} finished${c.failed ? ` · ${c.failed} failed` : ''}${c.queued ? ` · oldest queued ${dur(g.oldest_queued_age_seconds)}` : ''} · ${ago(g.created_at)}</div>
      ${bar(c, g.job_count)}</a>`;
  }
  if (canSubmit) html += `<details><summary>For developers: terminal, API and agents</summary>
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
  const off = document.getElementById('billing-off');
  if (off) off.onclick = async () => { off.disabled = true; await api('POST', '/v1/account/billing/disconnect').catch(() => {}); route(); };
  const pickPreset = document.getElementById('preset');
  if (pickPreset) pickPreset.onchange = () => {
    chosenFor[tool.id] = pickPreset.value;
    document.getElementById('preset-about').textContent = presets.find((p) => p.name === pickPreset.value)?.description || '';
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
      await put(inp, f, (p) => say(i, `uploading ${Math.round(p * 100)}%`, 0.2 + p * 0.8));
      await api('POST', `/v1/inputs/${inp.input_id}/finalize`);
      jobs.push({ input_id: inp.input_id, preset: chosenFor[TOOL_ID] });
      say(i, 'uploaded', 1);
    } catch (e) {
      failed++;
      say(i, `failed: ${e.message}`, 0);
    }
  }
  uploading = false;
  if (!jobs.length) { up.insertAdjacentHTML('beforeend', `<p><button id="again">Try again</button></p>`); document.getElementById('again').onclick = route; return; }
  const name = files.length === 1 ? files[0].name : `${jobs.length} files, ${new Date().toLocaleString()}`;
  // Quote first. The quote's total becomes the most this batch, and any retry of it, may come to.
  const batch = crypto.randomUUID();
  let q;
  try {
    q = await api('POST', '/v1/quotes', { jobs }, { 'idempotency-key': `web-quote-${batch}` });
  } catch (e) {
    up.insertAdjacentHTML('beforeend', `<div class="card err">Could not get a quote: ${esc(e.message)}</div><p><button id="again">Back</button></p>`);
    document.getElementById('again').onclick = route;
    return;
  }
  if (q.total_micros > 0) {
    const n = `These ${jobs.length} job${jobs.length === 1 ? '' : 's'}`;
    // Say what will actually be taken, before anything is.
    const text = q.due_micros > 0
      ? `${n} come to ${usd(q.total_usd)}. ${q.free_micros > 0 ? `${usd((q.free_micros / 1e6).toFixed(6))} is covered by your free allowance or credit; ` : ''}${usd((q.due_micros / 1e6).toFixed(6))} will be taken from your c0mpute balance now. Jobs that fail are not billed. Submit?`
      : `${n} come to ${usd(q.total_usd)}, all covered by your free allowance or credit. Nothing will be taken from your balance. Submit?`;
    const go = await ask(text, q.due_micros > 0 ? `Pay ${usd((q.due_micros / 1e6).toFixed(6))} and submit` : 'Submit', 'Not now');
    if (!go) { route(); return; }
  }
  let g;
  try {
    g = await api('POST', '/v1/groups', { name, jobs, quote_id: q.quote_id, max_cost_usd: q.total_usd }, { 'idempotency-key': `web-${batch}` });
  } catch (e) {
    up.insertAdjacentHTML('beforeend', `${errorHtml(e)}<p><button id="again">Back</button></p>`);
    document.getElementById('again').onclick = route;
    return;
  }
  location.hash = `#/g/${g.id}`;
  if (failed) alert(`${failed} file(s) could not be uploaded; the other ${jobs.length} are converting.`);
}

/** Ask a yes/no question in the page's own dialog. */
function ask(text, yes, no) {
  return new Promise((resolve) => {
    document.getElementById('confirm-text').textContent = text;
    document.getElementById('confirm-yes').textContent = yes;
    document.getElementById('confirm-no').textContent = no;
    dialog.onclose = () => resolve(dialog.returnValue === 'yes');
    dialog.showModal();
  });
}

/** One PUT with upload progress (fetch cannot report it). Resolves with the status and the JSON answer. */
function putOnce(url, body, range, onLoaded) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open('PUT', url);
    if (range) x.setRequestHeader('content-range', range);
    x.upload.onprogress = (e) => onLoaded(e.loaded);
    x.onload = () => { let j = {}; try { j = JSON.parse(x.responseText); } catch {} resolve({ status: x.status, body: j }); };
    x.onerror = () => reject(new Error('upload failed: connection lost'));
    x.send(body);
  });
}

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Upload a file to its input. Where the store takes parts the file goes up a part at a time,
 * and a lost connection continues from the byte the store holds instead of starting over.
 */
async function put(inp, file, onProgress) {
  const up = inp.upload;
  if (!up.resumable) {
    const r = await putOnce(up.url, file, null, (n) => onProgress(n / file.size));
    if (r.status >= 300) throw new Error(`upload failed (${r.status})`);
    return;
  }
  const part = up.part_bytes || 16 * 1024 * 1024;
  let url = up.url;
  let offset = 0;
  let failures = 0;
  while (offset < file.size) {
    const end = Math.min(offset + part, file.size);
    let why = 'connection lost';
    try {
      const at = offset;
      const r = await putOnce(url, file.slice(at, end), `bytes ${at}-${end - 1}/${file.size}`, (n) => onProgress((at + n) / file.size));
      if (r.status === 200) return;
      if (r.status === 202 && Number.isSafeInteger(r.body.offset)) { offset = r.body.offset; failures = 0; continue; }
      if (r.status >= 400 && r.status < 500 && ![403, 408, 409, 429].includes(r.status)) {
        throw Object.assign(new Error(r.body?.error?.message || `upload failed (${r.status})`), { final: true });
      }
      if (r.body?.error?.code === 'offset_mismatch' && Number.isSafeInteger(r.body.error.details?.offset) && ++failures <= 8) {
        offset = r.body.error.details.offset;
        continue;
      }
      why = `storage answered ${r.body?.error?.code || r.status}`;
    } catch (e) {
      if (e.final) throw e;
    }
    if (++failures > 8) throw new Error(`upload stopped at ${Math.round((offset / file.size) * 100)}% (${why})`);
    await pause(Math.min(30000, 500 * 2 ** failures));
    try {
      const u = await api('POST', `/v1/inputs/${inp.input_id}/upload-url`);
      url = u.upload.url;
      offset = u.received_bytes;
    } catch (e) {
      if (e.code === 'input_finalized') return;
      if (e.code && e.code !== 'database_unavailable') throw e;
    }
  }
}

function jobCard(j) {
  let body = '';
  if (j.state === 'running') body = `<div class="dim">${esc(j.stage)} · ${Math.round((j.progress || 0) * 100)}% · attempt ${j.attempts} of ${j.max_attempts}</div><div class="bar"><i class="r" style="width:${(j.progress || 0) * 100}%"></i></div>`;
  if (j.state === 'queued') body = `<div class="dim">${esc(j.waiting?.message || '')}${j.next_eligible_at ? ` · next try ${new Date(j.next_eligible_at).toLocaleTimeString()}` : ''} · waiting ${dur(j.queue_age_seconds)}</div>`;
  if (j.error && j.state !== 'succeeded') body += `<div class="err"><b>${esc(j.error.code)}</b> ${esc(String(j.error.message || '').slice(0, 300))}</div>`;
  if (j.state === 'succeeded') {
    const m = j.result.media || {};
    body = `<div class="row"><span class="dim">${mb(j.result.size_bytes)} · ${mediaLine(m)}${j.result.expired ? ' · expired' : ` · kept until ${new Date(j.result.expires_at).toLocaleDateString()}`}</span>
      ${j.result.expired ? '' : `<span><button class="ghost small" data-pv="${esc(j.id)}">Preview</button> <button class="small" data-dl="${esc(j.id)}">Download</button></span>`}</div>
      <div class="dim mono">md5 ${esc(j.result.md5)}</div>`;
  }
  const acts = [];
  if (j.state === 'queued' || j.state === 'running') acts.push(`<button class="danger small" data-cancel="${esc(j.id)}">Cancel</button>`);
  if ((j.state === 'failed' || j.state === 'canceled') && !j.rerun_job_id) acts.push(`<button class="ghost small" data-retry="${esc(j.id)}">Retry</button>`);
  if (j.state !== 'queued' && j.state !== 'running') acts.push(`<button class="ghost small" data-receipt="${esc(j.id)}">Receipt</button>`);
  if (acts.length) body += `<p>${acts.join(' ')}</p>`;
  body += `<div data-panel="${esc(j.id)}"></div>`;
  if (j.rerun_job_id) body += `<div class="dim">Run again as <span class="mono">${esc(j.rerun_job_id)}</span></div>`;
  if (j.cost.quoted_micros) body += `<div class="dim">Quoted ${usd(j.cost.quoted_usd)} · nothing charged</div>`;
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
    <p class="dim">${g.cost.chain_quoted_micros ? `Quoted ${usd(g.cost.chain_quoted_usd)} with retries${g.cost.max_cost_usd ? `, at most ${usd(g.cost.max_cost_usd)}` : ''} · ` : ''}${g.cost.charge.charged_micros ? `${usd(g.cost.charge.charged_usd)} paid from your c0mpute balance.` : g.cost.payment === 'pending' ? `Held until ${usd(g.cost.due_usd)} is paid.` : g.cost.payment === 'refused' ? 'The payment was not accepted, so nothing ran.' : 'Nothing was charged.'} <a href="#" id="greceipt">Receipt for this group</a></p>
    ${g.cost.payment === 'pending' ? `<p><button id="pay">Pay ${usd(g.cost.due_usd)} from your c0mpute balance</button></p>` : ''}
    <div id="gpanel"></div>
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
  const panel = (id) => view.querySelector(`[data-panel="${id}"]`);
  const hold = () => { showing = location.hash; clearTimeout(timer); };
  const fail = (el, e) => { el.innerHTML = `<div class="err">${esc(e.message)}</div>`; };
  view.querySelectorAll('[data-pv]').forEach((b) => (b.onclick = async () => {
    const el = panel(b.dataset.pv);
    hold(b.dataset.pv);
    try {
      const p = await api('POST', `/v1/jobs/${b.dataset.pv}/preview-url`);
      const type = p.content_type || '';
      if (type.startsWith('image/')) {
        const img = Object.assign(document.createElement('img'), { src: p.url, alt: 'Result' });
        img.style.maxWidth = '100%';
        el.replaceChildren(img);
      } else if (type.startsWith('text/')) {
        // Shown as text, never as markup.
        const pre = document.createElement('pre');
        try {
          const text = await fetch(p.url).then((r) => (r.ok ? r.text() : Promise.reject(new Error(`HTTP ${r.status}`))));
          pre.textContent = text.length > 20000 ? `${text.slice(0, 20000)}\n\n[${text.length - 20000} more characters: download the file for all of it]` : text || '(no text was found)';
        } catch { pre.textContent = 'The text could not be loaded here. Download the file instead.'; }
        el.replaceChildren(pre);
      } else {
        const v = Object.assign(document.createElement(type.startsWith('audio/') ? 'audio' : 'video'), { controls: true, preload: 'metadata' });
        v.style.maxWidth = '100%';
        // HLS plays where the browser plays it natively; nothing is loaded from anywhere else to add it.
        if (p.kind === 'hls' && !v.canPlayType('application/vnd.apple.mpegurl')) {
          el.innerHTML = `<div class="dim">This browser does not play HLS by itself. Open the playlist in a player that does (Safari, VLC, ffplay), or download the bundle:</div><pre>${esc(p.url)}</pre>`;
        } else {
          v.src = p.url;
          v.onerror = () => { el.innerHTML = '<div class="dim">This browser cannot play this file. Download it instead.</div>'; };
          el.replaceChildren(v);
        }
      }
      el.insertAdjacentHTML('beforeend', '<p><button class="ghost small" data-close>Close preview</button></p>');
      el.querySelector('[data-close]').onclick = () => { showing = null; route(); };
    } catch (e) { fail(el, e); }
  }));
  const receiptHtml = (r) => {
    const line = (l) => `<tr><td>${esc(l.filename || l.job_id)}<div class="dim mono">${esc(l.preset)}</div></td><td>${esc(l.state)}</td><td>${l.attempts}</td><td>${l.usage.exec_ms != null ? dur(l.usage.exec_ms / 1000) : ''}</td><td>${l.output ? mb(l.output.size_bytes) : ''}</td><td>${usd(l.quoted_usd)}</td></tr>`;
    const lines = r.receipt === 'group' ? r.jobs : [r];
    return `<div class="card"><b>Receipt</b>${r.receipt === 'group' && !r.final ? ' <span class="dim">(not final: jobs are still open)</span>' : ''}
      <table><tr><th>file</th><th>state</th><th>tries</th><th>encode</th><th>result</th><th>list price</th></tr>${lines.map(line).join('')}</table>
      <p><b>${r.charge.charged_micros ? `${usd(r.charge.charged_usd)} was paid from your c0mpute balance for ${r.receipt === 'job' ? 'the batch this job was in' : 'this batch'}.` : 'Nothing was charged for this batch.'}</b></p>
      ${r.receipt === 'job' && r.output ? `<div class="dim mono">in md5 ${esc(r.input.md5)} · out md5 ${esc(r.output.md5)}</div>` : ''}
      <p class="dim">${esc(r.charge.note)}</p>
      <p><button class="ghost small" data-close>Close receipt</button></p></div>`;
  };
  const showReceipt = async (el, path, id) => {
    hold(id);
    try {
      el.innerHTML = receiptHtml(await api('GET', path));
      el.querySelector('[data-close]').onclick = () => { showing = null; route(); };
    } catch (e) { fail(el, e); }
  };
  view.querySelectorAll('[data-receipt]').forEach((b) => (b.onclick = () => showReceipt(panel(b.dataset.receipt), `/v1/jobs/${b.dataset.receipt}/receipt`, b.dataset.receipt)));
  const pay = document.getElementById('pay');
  if (pay) pay.onclick = async () => {
    pay.disabled = true;
    try { await api('POST', `/v1/groups/${g.id}/pay`); route(); } catch (e) { document.getElementById('gpanel').innerHTML = errorHtml(e); pay.disabled = false; }
  };
  document.getElementById('greceipt').onclick = (e) => { e.preventDefault(); showReceipt(document.getElementById('gpanel'), `/v1/groups/${g.id}/receipt`, g.id); };
  view.querySelectorAll('[data-cancel]').forEach((b) => (b.onclick = async () => {
    b.disabled = true;
    try { await api('POST', `/v1/jobs/${b.dataset.cancel}/cancel`); route(); } catch (e) { fail(panel(b.dataset.cancel), e); }
  }));
  view.querySelectorAll('[data-retry]').forEach((b) => (b.onclick = async () => {
    b.disabled = true;
    // One key per press: pressing twice, or a retry the network repeats, is still one new job.
    try {
      const r = await api('POST', `/v1/jobs/${b.dataset.retry}/retry`, {}, { 'idempotency-key': `web-retry-${b.dataset.retry}-${crypto.randomUUID()}` });
      location.hash = `#/g/${r.group_id}`;
    } catch (e) { fail(panel(b.dataset.retry), e); b.disabled = false; }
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
    document.getElementById('confirm-no').textContent = 'Keep running';
    dialog.onclose = async () => { if (dialog.returnValue === 'yes') { await api('POST', `/v1/groups/${g.id}/cancel`); route(); } };
    dialog.showModal();
  };
  const rerun = document.getElementById('rerun');
  if (rerun) rerun.onclick = async () => {
    rerun.disabled = true;
    try {
      const n = await api('POST', `/v1/groups/${g.id}/rerun`, {}, { 'idempotency-key': `web-rerun-${g.id}-${crypto.randomUUID()}` });
      location.hash = `#/g/${n.id}`;
    } catch (e) { fail(document.getElementById('gpanel'), e); rerun.disabled = false; }
  };
}

async function route() {
  clearTimeout(timer);
  // A preview or receipt is open: leave the page as it is until it is closed or the view changes.
  if (showing === location.hash && view.querySelector('[data-close]')) return;
  showing = null;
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
    const back = Object.assign(document.createElement('a'), { href: '#/', textContent: me.role === 'operator' ? '\u2190 Back to the queue' : '\u2190 Back to your jobs' });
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
