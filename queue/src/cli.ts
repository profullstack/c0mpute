#!/usr/bin/env bun
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { sha256, sleep, rand } from './util.ts';
import { runWorker } from './worker.ts';

const HELP = `c0q: c0mpute distributed job queue

  c0q login --url <url> --key <api key>      save credentials (or set C0Q_URL / C0Q_KEY)
  c0q tools                                  the job types, their presets and whether a worker is online for each
  c0q account                                free allowance used this month, credit, and whether billing is connected
  c0q limits                                 published limits, presets, prices, retention
  c0q submit <file...> [--preset h264-720p] [--name <label>] [--max-cost <usd>] [--watch]
  c0q submit <file...> --quote               upload and print the quote; nothing is submitted
  c0q submit --manifest jobs.json            [{"file": "a.mov", "preset": "h264-720p"}, ...] or "file,preset" lines
  c0q groups                                 recent groups
  c0q status <group|job>                     counts and per-job state
  c0q watch <group>                          live view until every job is finished
  c0q attempts <job>                         attempt history of one job
  c0q fetch <group|job> [-o <dir>]           download completed outputs (safe to repeat while jobs run)
  c0q cancel <group|job> [--yes]             cancel unfinished jobs
  c0q rerun <group> [job...] [--max-cost <usd>]
                                             rerun failed or canceled jobs as new, linked jobs
  c0q retry <job> [--max-cost <usd>]         run one failed or canceled job again
  c0q preview <job>                          a time-limited URL to watch a result
  c0q receipt <group|job>                    what ran and what it was quoted at (nothing is charged)

  c0q worker run --token <worker token> [--slots 1] [--threads 1] [--tmp <dir>] [--memory-mb <n>]
                                             SIGTERM or Ctrl-C drains: active jobs finish, no new claims

  c0q admin overview                         queue age, eligible workers, lease and retry counters
  c0q admin tenant add <name> [--max-running <n>] [--max-open <n>]
  c0q admin key add --tenant <tenant id> [--label <text>]
  c0q admin worker add <name> [--slots <ceiling>]
  c0q admin worker list | drain <w> | undrain <w> | revoke <w> | slots <w> <n>

  c0q mcp                                    how to connect an MCP client
  Add --json to any command for machine-readable output.`;

const BOOL = new Set(['json', 'yes', 'watch', 'help', 'failed', 'quote']);
function parse(argv: string[]) {
  const pos: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-o') flags.out = argv[++i];
    else if (a === '-h') flags.help = true;
    else if (a.startsWith('--')) {
      const [k, inline] = a.slice(2).split('=', 2);
      if (inline !== undefined) flags[k] = inline;
      else if (BOOL.has(k)) flags[k] = true;
      else flags[k] = argv[++i] ?? '';
    } else pos.push(a);
  }
  return { pos, flags };
}

const { pos, flags } = parse(process.argv.slice(2));
const JSON_OUT = !!flags.json;
const CONFIG_DIR = join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'c0q');
const STATE_DIR = join(process.env.XDG_STATE_HOME ?? join(homedir(), '.local', 'state'), 'c0q');
const CONFIG_FILE = join(CONFIG_DIR, 'config.json');
const saved: any = existsSync(CONFIG_FILE) ? JSON.parse(readFileSync(CONFIG_FILE, 'utf8')) : {};
const URL_BASE = String(flags.url ?? process.env.C0Q_URL ?? saved.url ?? '').replace(/\/+$/, '');
const KEY = String(flags['api-key'] ?? process.env.C0Q_KEY ?? saved.key ?? '');

function die(msg: string, code = 1): never {
  console.error(`c0q: ${msg}`);
  process.exit(code);
}
const out = (v: unknown) => console.log(JSON.stringify(v, null, 2));

class ReqError extends Error {
  constructor(public status: number, public body: any) {
    super(body?.error?.message ?? `HTTP ${status}`);
  }
}
async function req(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<any> {
  if (!URL_BASE) die('no coordinator url; run `c0q login --url <url> --key <key>`');
  const r = await fetch(URL_BASE + path, {
    method,
    headers: { authorization: `Bearer ${KEY}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok) throw new ReqError(r.status, j);
  return j;
}
function fail(e: unknown): never {
  if (e instanceof ReqError) {
    if (JSON_OUT) out(e.body);
    else {
      console.error(`c0q: ${e.body?.error?.code ?? e.status}: ${e.message}`);
      for (const x of e.body?.error?.details?.errors ?? []) console.error(`  entry ${x.index}: ${x.code}: ${x.message}`);
      const d = e.body?.error?.details ?? {};
      if (d.top_up_url) console.error(`  add to your c0mpute balance: ${d.top_up_url}`);
      if (d.connect_url) console.error(`  connect billing (in a browser, signed in): ${d.connect_url}`);
      if (d.pay) console.error(`  the batch is held; pay for it with: c0q pay ${d.group_id}`);
    }
    process.exit(1);
  }
  die(String((e as any)?.message ?? e));
}

const dur = (s: number) => (s < 90 ? `${Math.round(s)}s` : s < 5400 ? `${Math.round(s / 60)}m` : `${(s / 3600).toFixed(1)}h`);
const mb = (n: number) => (n < 104858 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
/** What a result is, in a few words, whatever tool made it. */
const made = (m: any) => (!m ? '' : m.container === 'hls' ? `HLS ${m.segments} segments` : m.language && m.model ? `${m.words} words (${m.language})` : m.container === 'txt' ? `${m.pages} page(s) ${m.words} words` : m.width ? `${m.width}x${m.height}` : `${m.acodec ?? ''} audio`);

async function md5File(path: string): Promise<string> {
  const h = new Bun.CryptoHasher('md5');
  for await (const chunk of Bun.file(path).stream() as unknown as AsyncIterable<Uint8Array>) h.update(chunk);
  return h.digest('hex');
}

/**
 * Send a file to its upload URL. Where the store takes parts, the file goes up a part at a
 * time and a lost connection continues from the byte the store holds, also in a later run
 * of the same command. `from` is what the store already has.
 */
async function uploadFile(path: string, size: number, inputId: string, upload: any, from = 0): Promise<void> {
  const name = basename(path);
  if (!upload.resumable) {
    const put = await fetch(upload.url, { method: 'PUT', body: Bun.file(path) });
    if (!put.ok) die(`upload of ${name} failed: storage answered ${put.status}`);
    return;
  }
  const part = Number(upload.part_bytes) || 16 * 1024 * 1024;
  let url: string = upload.url;
  let offset = from;
  let failures = 0;
  while (offset < size) {
    const end = Math.min(offset + part, size);
    let why = 'connection lost';
    try {
      const r = await fetch(url, {
        method: 'PUT', headers: { 'content-range': `bytes ${offset}-${end - 1}/${size}` }, body: Bun.file(path).slice(offset, end),
      });
      const j: any = await r.json().catch(() => ({}));
      if (r.status === 200) return;
      if (r.status === 202 && Number.isSafeInteger(j.offset)) {
        offset = j.offset;
        failures = 0;
        continue;
      }
      // Anything the store will never take is final; the rest is worth asking again.
      if (r.status >= 400 && r.status < 500 && ![403, 408, 409, 429].includes(r.status)) {
        die(`upload of ${name} failed: ${j?.error?.code ?? r.status}: ${j?.error?.message ?? 'storage refused it'}`);
      }
      // The store says where it is: nothing was lost, so this is not a failure to wait out.
      if (j?.error?.code === 'offset_mismatch' && Number.isSafeInteger(j.error.details?.offset) && ++failures <= 8) {
        offset = j.error.details.offset;
        continue;
      }
      why = `storage answered ${j?.error?.code ?? r.status}`;
    } catch {}
    if (++failures > 8) die(`upload of ${name} stopped at ${mb(offset)} of ${mb(size)} (${why}); run the same command again to continue it`);
    if (!JSON_OUT) console.error(`upload of ${name} interrupted at ${mb(offset)} (${why}); continuing`);
    await sleep(Math.min(30_000, 500 * 2 ** failures));
    try {
      const u = await req('POST', `/v1/inputs/${inputId}/upload-url`);
      url = u.upload.url;
      offset = u.received_bytes;
    } catch (e) {
      if (e instanceof ReqError && e.body?.error?.code === 'input_finalized') return;
      if (e instanceof ReqError && e.status < 500) throw e;
    }
  }
}

// ------------------------------------------------------------------ views

function jobLine(j: any): string {
  const tag = j.state.padEnd(9);
  const name = (j.filename ?? j.input_id).slice(0, 38).padEnd(38);
  let extra = '';
  if (j.state === 'running') {
    const n = Math.round((j.progress ?? 0) * 20);
    extra = `[${'#'.repeat(n)}${'.'.repeat(20 - n)}] ${Math.round((j.progress ?? 0) * 100)}% ${j.stage}`;
  } else if (j.state === 'queued') extra = `${j.waiting?.code ?? ''}${j.next_eligible_at ? ` until ${new Date(j.next_eligible_at).toLocaleTimeString()}` : ''} (attempt ${j.attempts + 1}/${j.max_attempts})`;
  else if (j.state === 'failed') extra = `${j.error?.code}: ${String(j.error?.message ?? '').split('\n')[0].slice(0, 70)} (${j.attempts} attempt${j.attempts === 1 ? '' : 's'})`;
  else if (j.state === 'succeeded') extra = `${mb(j.result.size_bytes)} ${made(j.result.media)}`;
  return `  ${tag} ${name} ${j.preset.padEnd(13)} ${extra}  ${j.id}`;
}
function groupText(g: any): string {
  const c = g.counts;
  const finished = c.succeeded + c.failed + c.canceled;
  const lines = [
    `group ${g.id}${g.name ? `  "${g.name}"` : ''}   ${finished}/${g.job_count} finished${g.done ? '   DONE' : ''}`,
    `queued ${c.queued}   running ${c.running}   succeeded ${c.succeeded}   failed ${c.failed}   canceled ${c.canceled}` +
      (c.queued ? `   oldest queued ${dur(g.oldest_queued_age_seconds)}` : '') +
      (g.next_eligible_at ? `   next retry ${new Date(g.next_eligible_at).toLocaleTimeString()}` : ''),
    '',
  ];
  const order: Record<string, number> = { running: 0, failed: 1, queued: 2, canceled: 3, succeeded: 4 };
  for (const j of [...g.jobs].sort((a, b) => order[a.state] - order[b.state] || a.index - b.index)) lines.push(jobLine(j));
  return lines.join('\n');
}

async function watch(id: string) {
  const every = Number(flags.interval ?? 2) * 1000;
  let last = '';
  for (;;) {
    const g = await req('GET', `/v1/groups/${id}`);
    if (JSON_OUT) {
      if (g.done) return out(g);
    } else if (process.stdout.isTTY) {
      process.stdout.write(`\x1b[H\x1b[2J${groupText(g)}\n\n(watching every ${every / 1000}s; Ctrl-C leaves the jobs running)\n`);
    } else {
      const line = `queued ${g.counts.queued} running ${g.counts.running} succeeded ${g.counts.succeeded} failed ${g.counts.failed} canceled ${g.counts.canceled}`;
      if (line !== last) console.log(line);
      last = line;
    }
    if (g.done) {
      if (!JSON_OUT && !process.stdout.isTTY) console.log(groupText(g));
      process.exitCode = g.counts.failed + g.counts.canceled ? 1 : 0;
      return;
    }
    await sleep(every);
  }
}

// ----------------------------------------------------------------- submit

function readManifest(path: string): { file: string; preset?: string }[] {
  const text = readFileSync(path, 'utf8').trim();
  if (text.startsWith('[')) return JSON.parse(text);
  return text.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((l) => {
    const i = l.lastIndexOf(',');
    return i > 0 ? { file: l.slice(0, i).trim(), preset: l.slice(i + 1).trim() } : { file: l };
  });
}

async function submit() {
  const preset = String(flags.preset ?? 'h264-720p');
  const entries = [...(flags.manifest ? readManifest(String(flags.manifest)) : []), ...pos.slice(1).map((file) => ({ file }))]
    .map((e: any) => ({ path: resolve(e.file), preset: e.preset || preset }));
  if (!entries.length) die('nothing to submit; pass files or --manifest');
  for (const e of entries) if (!existsSync(e.path)) die(`no such file: ${e.path}`);

  // The idempotency key, finished uploads and the upload in flight survive a crash or a network
  // failure: running the same submission again continues it, mid-file where the store takes
  // parts, instead of creating a second group.
  const maxCost = flags['max-cost'] == null ? undefined : String(flags['max-cost']);
  // A cap is part of the request: the old signature is kept when there is none, so a submission
  // started before an upgrade of this CLI still continues.
  const sig = sha256(JSON.stringify([URL_BASE, sha256(KEY), flags.name ?? null, ...(maxCost ? [`max-cost ${maxCost}`] : []), entries.map((e) => [e.path, statSync(e.path).size, statSync(e.path).mtimeMs, e.preset])]));
  mkdirSync(STATE_DIR, { recursive: true });
  const stateFile = join(STATE_DIR, `submit-${sig.slice(0, 24)}.json`);
  const state: { key: string; inputs: Record<string, string>; pending?: Record<string, string> } = existsSync(stateFile)
    ? JSON.parse(readFileSync(stateFile, 'utf8'))
    : { key: String(flags['idempotency-key'] ?? `c0q-${rand(24)}`), inputs: {} };
  const save = () => writeFileSync(stateFile, JSON.stringify(state));
  save();

  const unique = [...new Set(entries.map((e) => e.path))];
  let next = 0;
  let uploaded = 0;
  const one = async () => {
    for (;;) {
      const path = unique[next++];
      if (!path) return;
      if (!state.inputs[path]) {
        const size = statSync(path).size;
        state.pending ??= {};
        // An input registered by an earlier run that did not finish: continue it where it stopped.
        let inp: any = null;
        let from = 0;
        if (state.pending[path]) {
          try {
            const u = await req('POST', `/v1/inputs/${state.pending[path]}/upload-url`);
            if (u.size_bytes === size) {
              inp = u;
              from = u.upload.resumable ? u.received_bytes : 0;
              if (from > 0 && !JSON_OUT) console.error(`continuing ${basename(path)} at ${mb(from)} of ${mb(size)}`);
            }
          } catch (e) {
            if (!(e instanceof ReqError) || (e.status !== 404 && e.status !== 409)) throw e;
            if (e.body?.error?.code === 'input_finalized') inp = { input_id: state.pending[path], done: true };
          }
        }
        if (!inp) {
          inp = await req('POST', '/v1/inputs', { filename: basename(path), size_bytes: size, md5: await md5File(path) });
          state.pending[path] = inp.input_id;
          save();
        }
        if (!inp.done) {
          await uploadFile(path, size, inp.input_id, inp.upload, from);
          await req('POST', `/v1/inputs/${inp.input_id}/finalize`);
        }
        state.inputs[path] = inp.input_id;
        delete state.pending[path];
        save();
      }
      uploaded++;
      if (!JSON_OUT) console.error(`uploaded ${uploaded}/${unique.length}  ${basename(path)}`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, unique.length) }, one));

  const body = { name: flags.name ? String(flags.name) : undefined, jobs: entries.map((e) => ({ input_id: state.inputs[e.path], preset: e.preset })), max_cost_usd: maxCost };
  if (flags.quote) {
    // The uploads stay recorded, so the submit that follows does not send the files again.
    const q = await req('POST', '/v1/quotes', { jobs: body.jobs, max_cost_usd: maxCost }, { 'idempotency-key': `${state.key}-quote` });
    if (JSON_OUT) return out(q);
    for (const i of q.items) console.log(`  ${String(i.preset).padEnd(18)} ${mb(i.size_bytes).padStart(10)}  $${i.cost_usd}`);
    if (q.total_micros > 0) console.log(q.due_micros > 0 ? `submitting now would take $${(q.due_micros / 1e6).toFixed(6)} from your c0mpute balance (the rest is free allowance or credit)` : 'submitting now would take nothing from your balance: free allowance or credit covers it');
    console.log(`total $${q.total_usd}${q.max_cost_usd ? ` (maximum $${q.max_cost_usd})` : ''}, valid until ${new Date(q.expires_at).toLocaleTimeString()}`);
    console.log(q.charge.note);
    return console.log(`\nsubmit: run the same command without --quote${q.total_micros > 0 && !maxCost ? `, with --max-cost ${q.total_usd}` : ''}`);
  }
  let group: any;
  for (let i = 0; ; i++) {
    try {
      group = await req('POST', '/v1/groups', body, { 'idempotency-key': state.key });
      break;
    } catch (e) {
      // Same key on every retry: a submission whose response was lost is not repeated.
      if (e instanceof ReqError && e.status < 500) {
        if (e.status !== 429) rmSync(stateFile, { force: true });
        fail(e);
      }
      if (i >= 5) die(`coordinator unreachable; run the same command again to continue (key ${state.key})`);
      await sleep(1000 * 2 ** i);
    }
  }
  rmSync(stateFile, { force: true });
  if (flags.watch) return watch(group.id);
  if (JSON_OUT) return out(group);
  console.log(`group ${group.id}: ${group.job_count} job(s)${group.replayed ? ' (already submitted; same IDs)' : ''}`);
  for (const j of group.jobs) console.log(`  ${j.id}  ${j.filename}  ${j.preset}`);
  if (group.cost.quoted_micros) console.log(`list price $${group.cost.quoted_usd}, at most $${group.cost.max_cost_usd} with retries; ${group.cost.charge.charged_micros ? `$${group.cost.charge.charged_usd} paid from your c0mpute balance` : 'nothing charged (free allowance or credit)'}`);
  console.log(`\nwatch:  c0q watch ${group.id}\nfetch:  c0q fetch ${group.id} -o out/`);
}

// ------------------------------------------------------------------ fetch

async function fetchOutputs(id: string) {
  const dir = resolve(String(flags.out ?? '.'));
  mkdirSync(dir, { recursive: true });
  const jobs = id.startsWith('job_') ? [await req('GET', `/v1/jobs/${id}`)] : (await req('GET', `/v1/groups/${id}`)).jobs;
  const res = { downloaded: [] as string[], present: [] as string[], pending: 0, failed: 0, expired: 0 };
  for (const j of jobs) {
    if (j.state === 'queued' || j.state === 'running') res.pending++;
    else if (j.state !== 'succeeded') res.failed++;
    else if (j.result.expired) res.expired++;
    else {
      const r = await req('POST', `/v1/jobs/${j.id}/result-url`);
      const dest = join(dir, `${String(j.index + 1).padStart(3, '0')}-${r.filename}`);
      if (existsSync(dest) && statSync(dest).size === r.size_bytes) {
        res.present.push(dest);
        continue;
      }
      const dl = await fetch(r.url);
      if (!dl.ok) die(`download of ${j.id} failed: storage answered ${dl.status}`);
      await Bun.write(dest + '.part', dl);
      if ((await md5File(dest + '.part')) !== r.md5) die(`checksum mismatch for ${j.id}`);
      renameSync(dest + '.part', dest);
      res.downloaded.push(dest);
      if (!JSON_OUT) console.log(`${dest}  ${mb(r.size_bytes)}`);
    }
  }
  if (JSON_OUT) return out(res);
  console.log(`${res.downloaded.length} downloaded, ${res.present.length} already here, ${res.pending} still running or queued, ${res.failed} failed or canceled${res.expired ? `, ${res.expired} expired` : ''}`);
}

// ------------------------------------------------------------------- main

async function main() {
  const cmd = pos[0];
  if (!cmd || flags.help || cmd === 'help') return console.log(HELP);
  switch (cmd) {
    case 'login': {
      if (!flags.url || !flags.key) die('usage: c0q login --url <url> --key <api key>');
      mkdirSync(CONFIG_DIR, { recursive: true });
      writeFileSync(CONFIG_FILE, JSON.stringify({ url: String(flags.url).replace(/\/+$/, ''), key: flags.key }, null, 2), { mode: 0o600 });
      return console.log(`saved ${CONFIG_FILE}`);
    }
    case 'account': {
      const a = await req('GET', '/v1/account');
      if (JSON_OUT) return out(a);
      if (!a.priced) return console.log('this queue has no prices set: nothing is charged');
      console.log(`free this month (${a.month}): $${a.used_this_month_usd} of $${a.free_monthly_usd} used, $${a.free_remaining_usd} left`);
      console.log(`paid so far: $${a.paid_total_usd}    credit: $${a.credit_usd}`);
      return console.log(a.billing.connected ? 'billing: connected (work beyond the free allowance is paid from your c0mpute balance)' : `billing: not connected. Connect it in a browser: ${a.billing.connect_url}`);
    }
    case 'pay': {
      const g = await req('POST', `/v1/groups/${pos[1] ?? die('usage: c0q pay <group>')}/pay`);
      return JSON_OUT ? out(g) : console.log(`group ${g.id}: payment ${g.cost.payment}, charged $${g.cost.charge.charged_usd}`);
    }
    case 'tools': {
      const { tools } = await req('GET', '/v1/tools');
      if (JSON_OUT) return out(tools);
      for (const t of tools) {
        console.log(`${t.id.padEnd(12)} ${t.available ? 'available       ' : 'no worker online'}  ${t.title}: ${t.summary}`);
        console.log(`${''.padEnd(12)} presets: ${t.presets.map((p: string) => p.replace(/@\d+$/, '')).join(', ')}    ${URL_BASE}${t.path}`);
      }
      return;
    }
    case 'limits':
    case 'presets': {
      const l = await req('GET', '/v1/limits');
      if (JSON_OUT) return out(l);
      console.log(`c0mpute queue ${l.version} (${URL_BASE}), storage ${l.storage}`);
      console.log(`max input ${mb(l.limits.max_input_bytes)}, max runtime ${dur(l.limits.max_runtime_seconds)}, results kept ${l.limits.retention_days} days`);
      console.log(`up to ${l.limits.max_group_jobs} jobs per group, ${l.limits.max_open_jobs} open jobs per tenant, ${l.limits.max_attempts} attempts per job`);
      for (const p of l.presets) {
        const r = l.pricing.rates[p.id];
        const price = l.pricing.priced ? `  $${r.per_job_usd}/job + $${r.per_input_gib_usd}/GiB in` : '';
        console.log(`  ${p.id.padEnd(18)} ${p.description}${price}`);
      }
      console.log(l.pricing.priced ? `priced: $${l.pricing.free_monthly_usd} of work is free per account each month, then batches are paid from the c0mpute balance. A submission needs --max-cost.` : 'not priced. Nothing is charged.');
      return;
    }
    case 'submit': return submit();
    case 'groups': {
      const { groups } = await req('GET', '/v1/groups');
      if (JSON_OUT) return out(groups);
      for (const g of groups) {
        const c = g.counts;
        console.log(`${g.id}  ${new Date(g.created_at).toISOString().slice(0, 16)}  ${String(c.succeeded + c.failed + c.canceled).padStart(3)}/${String(g.job_count).padEnd(3)} ${g.done ? 'done   ' : 'running'}  failed ${c.failed}  ${g.name ?? ''}`);
      }
      return;
    }
    case 'status': {
      const id = pos[1] ?? die('usage: c0q status <group|job>');
      if (id.startsWith('job_')) {
        const j = await req('GET', `/v1/jobs/${id}`);
        return JSON_OUT ? out(j) : console.log(jobLine(j).trim() + (j.waiting ? `\n  ${j.waiting.message}` : '') + (j.error ? `\n  last error: ${j.error.code}: ${j.error.message}` : ''));
      }
      const g = await req('GET', `/v1/groups/${id}`);
      return JSON_OUT ? out(g) : console.log(groupText(g));
    }
    case 'watch': return watch(pos[1] ?? die('usage: c0q watch <group>'));
    case 'attempts': {
      const { attempts } = await req('GET', `/v1/jobs/${pos[1] ?? die('usage: c0q attempts <job>')}/attempts`);
      if (JSON_OUT) return out(attempts);
      for (const a of attempts) {
        const t = a.timings ?? {};
        console.log(`#${a.number} ${a.state.padEnd(10)} worker ${a.worker_id}  claimed ${new Date(a.claimed_at).toLocaleTimeString()}` +
          (a.finished_at ? `  finished ${new Date(a.finished_at).toLocaleTimeString()}` : '') +
          (t.exec_ms ? `  download ${t.download_ms}ms transcode ${t.exec_ms}ms upload ${t.upload_ms}ms` : '') +
          (a.error_code ? `\n     ${a.error_code}: ${a.error_message ?? ''}` : ''));
      }
      return;
    }
    case 'fetch': return fetchOutputs(pos[1] ?? die('usage: c0q fetch <group|job> [-o dir]'));
    case 'cancel': {
      const id = pos[1] ?? die('usage: c0q cancel <group|job>');
      const isJob = id.startsWith('job_');
      if (!isJob && !flags.yes) {
        const g = await req('GET', `/v1/groups/${id}`);
        const n = g.counts.queued + g.counts.running;
        if (!n) return console.log('nothing to cancel: every job is finished');
        if (!process.stdin.isTTY) die(`this cancels ${n} job(s); pass --yes to confirm`);
        process.stdout.write(`Cancel ${n} unfinished job(s) in ${id}? [y/N] `);
        const ans = await new Promise<string>((r) => process.stdin.once('data', (d) => r(String(d).trim())));
        process.stdin.pause();
        if (!/^y/i.test(ans)) return console.log('left running');
      }
      const r = await req('POST', isJob ? `/v1/jobs/${id}/cancel` : `/v1/groups/${id}/cancel`);
      return JSON_OUT ? out(r) : console.log(isJob ? `${r.id}: ${r.state}` : `canceled ${r.canceled} job(s)`);
    }
    case 'rerun': {
      const g = await req('POST', `/v1/groups/${pos[1] ?? die('usage: c0q rerun <group> [job...]')}/rerun`, { job_ids: pos.slice(2), max_cost_usd: flags['max-cost'] == null ? undefined : String(flags['max-cost']) }, { 'idempotency-key': String(flags['idempotency-key'] ?? `c0q-${rand(24)}`) });
      return JSON_OUT ? out(g) : console.log(`group ${g.id}: ${g.job_count} rerun job(s), linked to the originals\nwatch:  c0q watch ${g.id}`);
    }
    case 'retry': {
      const id = pos[1] ?? die('usage: c0q retry <job> [--max-cost <usd>]');
      const r = await req('POST', `/v1/jobs/${id}/retry`, { max_cost_usd: flags['max-cost'] == null ? undefined : String(flags['max-cost']) }, { 'idempotency-key': String(flags['idempotency-key'] ?? `c0q-${rand(24)}`) });
      return JSON_OUT ? out(r) : console.log(`${r.job.id}: ${r.job.state}, a retry of ${id}\nwatch:  c0q watch ${r.group_id}`);
    }
    case 'preview': {
      const r = await req('POST', `/v1/jobs/${pos[1] ?? die('usage: c0q preview <job>')}/preview-url`);
      return JSON_OUT ? out(r) : console.log(`${r.url}\n${r.kind === 'hls' ? 'an HLS master playlist: open it in Safari, VLC or ffplay' : r.content_type}, valid for ${dur(r.url_expires_in)}`);
    }
    case 'receipt': {
      const id = pos[1] ?? die('usage: c0q receipt <group|job>');
      const r = await req('GET', id.startsWith('job_') ? `/v1/jobs/${id}/receipt` : `/v1/groups/${id}/receipt`);
      if (JSON_OUT) return out(r);
      for (const l of r.receipt === 'group' ? r.jobs : [r]) {
        console.log(`  ${l.job_id}  ${String(l.state).padEnd(9)} ${String(l.preset).padEnd(18)} ${l.attempts} attempt(s)  ${l.output ? `${mb(l.output.size_bytes)} md5 ${l.output.md5}` : '-'}  list price $${l.quoted_usd}`);
      }
      if (r.receipt === 'group') console.log(`${r.totals.succeeded} succeeded, ${r.totals.failed} failed, ${r.totals.canceled} canceled, ${r.totals.open} open${r.final ? '' : ' (not final)'}; quoted $${r.cost.chain_quoted_usd} with retries${r.cost.max_cost_usd ? `, maximum $${r.cost.max_cost_usd}` : ''}`);
      console.log(r.charge.charged_micros ? `charged for this batch: $${r.charge.charged_usd} from the c0mpute balance` : 'nothing was charged for this batch');
      return console.log(r.charge.note);
    }
    case 'mcp':
      return console.log(JSON.stringify({ mcpServers: { 'c0mpute-queue': { type: 'http', url: `${URL_BASE || 'https://<coordinator>'}/mcp`, headers: { Authorization: 'Bearer <tenant api key>' } } } }, null, 2));
    case 'worker': {
      if (pos[1] !== 'run') die('usage: c0q worker run --token <worker token> [--slots 1]');
      const token = String(flags.token ?? process.env.C0Q_WORKER_TOKEN ?? saved.worker_token ?? '');
      if (!token) die('no worker token; pass --token or set C0Q_WORKER_TOKEN');
      if (!URL_BASE) die('no coordinator url; pass --url or set C0Q_URL');
      const w = await runWorker({
        url: URL_BASE, token, slots: Number(flags.slots ?? process.env.C0Q_SLOTS ?? 1), threads: Number(flags.threads ?? process.env.C0Q_THREADS ?? 1),
        tmpDir: flags.tmp ? String(flags.tmp) : process.env.C0Q_TMP, memoryMb: flags['memory-mb'] ? Number(flags['memory-mb']) : undefined,
      }).catch((e) => die(e.message));
      let asked = false;
      for (const sig of ['SIGTERM', 'SIGINT'] as const) {
        process.on(sig, () => {
          if (asked) process.exit(1);
          asked = true;
          w.drain().then(() => process.exit(0));
        });
      }
      await w.done;
      return;
    }
    case 'admin': return admin();
    default: die(`unknown command ${cmd}\n\n${HELP}`);
  }
}

async function admin() {
  const [, a, b, c, d] = pos;
  const workerRow = (w: any) => `${w.name.padEnd(22)} ${w.status === 'revoked' ? 'revoked ' : w.draining ? 'draining' : w.online ? 'online  ' : 'offline '} ${w.active}/${w.slots} slots (ceiling ${w.slots_ceiling})  ${w.hardware?.cpus ?? '?'} cpu  seen ${w.last_seen_at ? dur((Date.now() - new Date(w.last_seen_at).getTime()) / 1000) + ' ago' : 'never'}  ${w.id}`;
  if (a === 'overview') {
    const o = await req('GET', '/v1/admin/overview');
    if (JSON_OUT) return out(o);
    console.log(`jobs: ${Object.entries(o.jobs).map(([k, v]) => `${k} ${v}`).join('  ') || 'none'}`);
    console.log(`slots: ${o.slots.active} active of ${o.slots.capacity} online`);
    for (const q of o.queue) console.log(`ready ${q.preset}: ${q.ready} ready, ${q.delayed} delayed, oldest ${dur(q.oldest_ready_age_seconds)}, ${q.compatible_workers_online} compatible worker(s) online${q.compatible_workers_online ? '' : '  <- nothing can run these'}`);
    console.log(`lease expirations: ${o.lease_expirations.last_hour} last hour, ${o.lease_expirations.last_24h} last 24h; stale completions: ${o.stale_completions}`);
    console.log(`retry reasons (24h): ${Object.entries(o.retry_reasons_24h).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}`);
    const t = o.succeeded_24h;
    if (t.n) console.log(`succeeded (24h): ${t.n}; queue delay avg ${dur(t.queue_delay_s)} p95 ${dur(t.queue_delay_p95_s)}; download ${Math.round(t.download_ms)}ms, transcode ${Math.round(t.exec_ms)}ms, upload ${Math.round(t.upload_ms)}ms`);
    console.log(`bytes transferred: in ${mb(o.bytes_transferred.bytes_in)}, out ${mb(o.bytes_transferred.bytes_out)}`);
    for (const w of o.workers) console.log(`  ${workerRow(w)}`);
    return;
  }
  if (a === 'tenant' && b === 'add') {
    const r = await req('POST', '/v1/admin/tenants', { name: c, max_running: flags['max-running'] ? Number(flags['max-running']) : null, max_open: flags['max-open'] ? Number(flags['max-open']) : null });
    return JSON_OUT ? out(r) : console.log(`tenant ${r.tenant_id} (${r.name})\napi key (shown once): ${r.api_key}`);
  }
  if (a === 'key' && b === 'add') {
    const r = await req('POST', '/v1/admin/keys', flags.operator ? { role: 'operator', label: flags.label } : { tenant_id: flags.tenant, label: flags.label });
    return JSON_OUT ? out(r) : console.log(`api key (shown once): ${r.api_key}`);
  }
  if (a === 'worker') {
    if (b === 'add') {
      const r = await req('POST', '/v1/admin/workers', { name: c, slots_ceiling: Number(flags.slots ?? 1) });
      return JSON_OUT ? out(r) : console.log(`worker ${r.worker_id} (${r.name}), ceiling ${r.slots_ceiling} slot(s)\nworker token (shown once): ${r.worker_token}\nstart it:  c0q worker run --url ${URL_BASE} --token <token> --slots ${r.slots_ceiling}`);
    }
    if (b === 'list' || !b) {
      const { workers } = await req('GET', '/v1/admin/workers');
      return JSON_OUT ? out(workers) : workers.forEach((w: any) => console.log(workerRow(w)));
    }
    const patch = b === 'drain' ? { draining: true } : b === 'undrain' ? { draining: false } : b === 'revoke' ? { status: 'revoked' } : b === 'slots' ? { slots_ceiling: Number(d) } : null;
    if (patch && c) {
      const w = await req('PATCH', `/v1/admin/workers/${c}`, patch);
      return JSON_OUT ? out(w) : console.log(workerRow(w));
    }
  }
  die('usage: c0q admin overview | tenant add <name> | key add --tenant <id> | worker add|list|drain|undrain|revoke|slots');
}

main().catch(fail);
