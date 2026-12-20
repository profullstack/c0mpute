import { BILLING_KIND, MAX_CHARGE_MICROS, chargeBalance, open, revokeKey, seal } from './billing.ts';
import { EXECUTION, chargeOf, isPriced, type Config } from './config.ts';
import type { Db } from './db.ts';
import { BundleError, checkBundle } from './hls.ts';
import { HLS_FILE_RE, HLS_MASTER, PRESETS, PROTOCOL_VERSIONS, TOOLS, WORKLOAD, findPreset, presetId, toolInfo, type Preset } from './presets.ts';
import type { Storage } from './storage.ts';
import { HttpError, hmac, microsToUsd, newId, newSecret, safeEqual, scrub, sha256, usdToMicros } from './util.ts';
import { ZipError, checkLocalHeader, entryRange, readZipDirectory, type ZipEntry } from './zip.ts';

/** Set when the caller signed in with c0mpute in a browser (a session cookie), not with a key. */
type Account = { sub?: string; name?: string };
export type TenantPrincipal = { role: 'tenant'; tenantId: string } & Account;
/** `pending`: signed in with c0mpute, waiting for an operator to approve the account. */
/** An operator signed in with c0mpute has an account of their own (`tenantId`); the bootstrap admin key has none. */
export type OperatorPrincipal = { role: 'operator'; tenantId?: string } & Account;
export type Principal = TenantPrincipal | OperatorPrincipal | ({ role: 'pending'; tenantId: string } & Account);
/** Someone who can own inputs, quotes and submissions. */
export type Submitter = Principal & { role: 'tenant' | 'operator'; tenantId: string };
export interface Ctx {
  db: Db;
  cfg: Config;
  storage: Storage;
  /** How c0mpute is reached for charges. Tests put a stand-in here. */
  fetch?: typeof fetch;
}

/** Failures that will not get better on another machine: fail the job at once. */
export const PERMANENT_ERRORS = new Set(['unsupported_input', 'corrupt_input', 'bundle_too_large']);
const TERMINAL = new Set(['succeeded', 'failed', 'canceled']);
/** A playlist is text of a few kilobytes; nothing larger is read into memory to check one. */
const MAX_PLAYLIST_BYTES = 4 * 1024 * 1024;
const MD5_RE = /^[0-9a-f]{32}$/;
/** The part size clients are told to use for a resumable upload: what a dropped connection can cost. */
export const UPLOAD_PART_BYTES = 16 * 1024 * 1024;

export type Core = ReturnType<typeof createCore>;

/**
 * Queue logic as the coordinator sees it. Each step that changes queue state is one database
 * function call (sql/functions.sql): one statement, one transaction. What stays here is
 * validation, presets, signed URLs and object verification.
 */
export function createCore({ db, cfg, storage, fetch: fetchImpl = fetch }: Ctx) {
  /** Call a queue function; an {"error": ...} answer becomes the matching HTTP error. */
  async function call(fn: string, args: Record<string, unknown> = {}, opts: { stale?: boolean } = {}): Promise<any> {
    const r = await db.call(fn, args, opts);
    if (r && typeof r === 'object' && !Array.isArray(r) && r.error) {
      throw new HttpError(r.error.status, r.error.code, r.error.message, r.error.details);
    }
    return r;
  }

  /** Uploading and submitting need an account to own the work: a tenant, or an operator signed in with c0mpute. */
  function needTenant(p: Principal): asserts p is Submitter {
    if (!((p.role === 'tenant' || p.role === 'operator') && p.tenantId)) {
      throw new HttpError(403, 'tenant_key_required', 'this call needs a tenant key, or an operator signed in with c0mpute');
    }
  }
  const mine = (p: Principal, tenantId: string) => p.role === 'operator' || (p.role === 'tenant' && p.tenantId === tenantId);

  // ---------------------------------------------------------------- inputs

  async function createInput(p: Principal, body: any) {
    needTenant(p);
    const size = Number(body?.size_bytes);
    const md5 = String(body?.md5 ?? '').toLowerCase();
    if (!Number.isSafeInteger(size) || size <= 0) throw new HttpError(422, 'bad_size', 'size_bytes must be a positive integer');
    if (size > cfg.maxInputBytes) {
      throw new HttpError(422, 'input_too_large', `input is larger than the ${cfg.maxInputBytes} byte limit`);
    }
    if (!MD5_RE.test(md5)) throw new HttpError(422, 'bad_md5', 'md5 must be 32 hex characters');
    const id = newId('inp');
    const key = `inputs/${p.tenantId}/${id}/source`;
    await call('c0q_create_input', {
      id, tenant_id: p.tenantId, object_key: key, size_bytes: size, md5,
      filename: body?.filename ? String(body.filename).slice(0, 255) : null,
      content_type: body?.content_type ? String(body.content_type).slice(0, 100) : null,
      sha256: body?.sha256 ? String(body.sha256).toLowerCase().slice(0, 64) : null,
    });
    return { input_id: id, status: 'pending', upload: await uploadTarget(key) };
  }

  /**
   * Where and how to send an input's bytes. `resumable` stores also take the object in parts
   * (`Content-Range: bytes <start>-<end>/<total>` on the same URL), `part_bytes` at a time.
   */
  async function uploadTarget(key: string) {
    return {
      method: 'PUT', url: await storage.presignPut(key, cfg.urlTtlSeconds), expires_in: cfg.urlTtlSeconds,
      resumable: storage.resumable, ...(storage.resumable ? { part_bytes: UPLOAD_PART_BYTES } : {}),
    };
  }

  /**
   * A fresh upload URL for an input that is not finalized yet, and how many of its bytes the
   * store already holds: what a client needs to continue an upload after a dropped connection,
   * a restart, or an expired URL.
   */
  async function inputUploadUrl(p: Principal, id: string) {
    const i = await loadInput(p, id);
    if (i.status !== 'pending') throw new HttpError(409, 'input_finalized', 'this input is already uploaded and verified');
    // Every byte may already be here with only the answer to the last part lost.
    const st = await storage.stat(i.object_key);
    const whole = !!st && st.size === i.size_bytes && st.md5 === i.md5;
    return {
      input_id: i.id, status: i.status, size_bytes: i.size_bytes,
      received_bytes: whole ? i.size_bytes : await storage.received(i.object_key), upload: await uploadTarget(i.object_key),
    };
  }

  async function loadInput(p: Principal, id: string) {
    const i = await call('c0q_get_input', { id });
    if (!i || !mine(p, i.tenant_id) || i.status === 'deleted') throw new HttpError(404, 'input_not_found', 'input not found');
    return i;
  }
  const inputView = (i: any) => ({
    input_id: i.id, status: i.status, filename: i.filename, size_bytes: i.size_bytes, md5: i.md5, sha256: i.sha256,
    created_at: i.created_at, finalized_at: i.finalized_at,
  });
  const getInput = async (p: Principal, id: string) => inputView(await loadInput(p, id));

  /** The input becomes an immutable, usable ID only after size and checksum verification. */
  async function finalizeInput(p: Principal, id: string) {
    const i = await loadInput(p, id);
    if (i.status === 'ready') return inputView(i);
    const st = await storage.stat(i.object_key);
    if (!st) throw new HttpError(409, 'not_uploaded', 'no object has been uploaded for this input');
    if (st.size !== i.size_bytes || st.md5 !== i.md5) {
      throw new HttpError(422, 'checksum_mismatch', 'uploaded object does not match the declared size and md5', {
        expected: { size_bytes: i.size_bytes, md5: i.md5 }, actual: { size_bytes: st.size, md5: st.md5 },
      });
    }
    await storage.seal(i.object_key);
    return inputView(await call('c0q_finalize_input', { id }));
  }

  // ------------------------------------------------------------ submission

  /** The input/preset pairs of a quote or submission, checked against the catalog. */
  function normJobs(body: any) {
    const list = body?.jobs;
    if (!Array.isArray(list) || list.length < 1) throw new HttpError(422, 'no_jobs', 'jobs must be a non-empty array');
    if (list.length > cfg.maxGroupJobs) {
      throw new HttpError(422, 'too_many_jobs', `a group holds at most ${cfg.maxGroupJobs} jobs`);
    }
    const pairs = list.map((j: any) => ({
      input_id: String(j?.input_id ?? ''),
      preset: String(j?.preset ?? ''),
      preset_version: j?.preset_version == null ? null : Number(j.preset_version),
    }));
    const presetErrors: { index: number; code: string; message: string }[] = [];
    const jobs = pairs.map((j: any, idx: number) => {
      const preset = findPreset(j.preset, j.preset_version);
      if (!preset) {
        presetErrors.push({ index: idx, code: 'unknown_preset', message: `no preset ${j.preset}${j.preset_version ? '@' + j.preset_version : ''}` });
      }
      return { idx, input_id: j.input_id, preset: preset?.name ?? '', preset_version: preset?.version ?? 0 };
    });
    // What a quote and the submission that uses it must agree on: the resolved pairs.
    const jobsHash = sha256(JSON.stringify(jobs.map((j: any) => [j.input_id, j.preset, j.preset_version])));
    return { pairs, jobs, presetErrors, jobsHash };
  }
  const checkKey = (idemKey: string | null) => {
    if (idemKey != null && (idemKey.length < 8 || idemKey.length > 200)) {
      throw new HttpError(422, 'bad_idempotency_key', 'idempotency key must be 8 to 200 characters');
    }
  };
  const capOf = (body: any): number | null => (body?.max_cost_usd == null ? null : usdToMicros(body.max_cost_usd));
  /** Queue jobs run on the operator's own workers. Asking for anything else is refused, not ignored. */
  function checkExecution(body: any) {
    if (body?.execution != null && body.execution !== EXECUTION.default) {
      throw new HttpError(422, 'execution_not_available', EXECUTION.note, { modes: EXECUTION.modes });
    }
  }

  const quoteView = (q: any) => ({
    quote_id: q.id,
    currency: q.currency,
    total_micros: q.total_micros,
    total_usd: microsToUsd(q.total_micros),
    max_cost_micros: q.cap_micros ?? null,
    max_cost_usd: q.cap_micros == null ? null : microsToUsd(q.cap_micros),
    items: (q.items as any[]).map((i) => ({ ...i, cost_usd: microsToUsd(i.cost_micros) })),
    created_at: q.created_at,
    expires_at: q.expires_at,
    group_id: q.group_id ?? null,
    execution: EXECUTION.default,
    charge: chargeOf(cfg),
  });

  // ---------------------------------------------------------------- billing

  const usd = (m: unknown) => microsToUsd(Number(m ?? 0));
  /** Where an account stands this month: what is free, what is paid, what it has in credit. */
  async function account(p: Principal) {
    needTenant(p);
    const a = await call('c0q_account', { tenant_id: p.tenantId, allowance: cfg.freeMonthlyMicros });
    return {
      priced: isPriced(cfg), currency: 'USD', month: a.month,
      free_monthly_micros: a.allowance_micros, free_monthly_usd: usd(a.allowance_micros),
      used_this_month_micros: a.used_month_micros, used_this_month_usd: usd(a.used_month_micros),
      free_remaining_micros: a.free_remaining_micros, free_remaining_usd: usd(a.free_remaining_micros),
      paid_total_micros: a.paid_micros, paid_total_usd: usd(a.paid_micros),
      credit_micros: a.credit_micros, credit_usd: usd(a.credit_micros),
      billing: { connected: a.billing_connected as boolean, connected_at: a.billing_connected_at, connect_url: `${cfg.publicUrl}/auth/c0mpute?billing=1`, paid_from: 'c0mpute balance' },
      charge: chargeOf(cfg),
    };
  }

  /** What a submission of `total` would take from the balance right now: nothing while free allowance or credit covers it. */
  async function dueFor(p: TenantPrincipal | Submitter, total: number) {
    if (!isPriced(cfg) || total <= 0) return { free_micros: total, due_micros: 0 };
    const a = await call('c0q_account', { tenant_id: p.tenantId, allowance: cfg.freeMonthlyMicros });
    const covered = Number(a.free_remaining_micros) + Number(a.credit_micros);
    const due = Math.max(0, total - covered);
    return { free_micros: total - due, due_micros: due };
  }

  const hasBilling = async (tenantId: string) => (isPriced(cfg) ? !!open(cfg.blobSecret, (await call('c0q_billing', { tenant_id: tenantId })).token) : false);

  /** Keep the key a person granted at c0mpute, sealed. `sub` is their c0mpute user id. */
  async function connectBilling(sub: string, token: string) {
    const r = await call('c0q_set_billing', { sub, token: seal(cfg.blobSecret, token) });
    return !!r.tenant_id;
  }

  /** Forget the key and give it back to c0mpute. Held batches stay held until billing is connected again. */
  async function disconnectBilling(p: Principal) {
    needTenant(p);
    const token = open(cfg.blobSecret, (await call('c0q_billing', { tenant_id: p.tenantId })).token);
    await call('c0q_set_billing', { tenant_id: p.tenantId, token: null });
    if (token) await revokeKey(fetchImpl, cfg.c0mputeOrigin, token);
    return account(p);
  }

  /**
   * Pay for a held batch: charge exactly what it was held for, once, and let it run. A charge
   * c0mpute refuses cancels the batch (nothing ran, nothing is billable). No answer leaves the
   * batch held: asking again, here or by repeating the submission, sends the same charge.
   */
  async function settle(groupId: string) {
    const v = await call('c0q_view', { group_id: groupId, online_secs: cfg.workerOnlineSeconds });
    const g = v.group;
    if (!g || g.payment !== 'pending') return;
    const due = Number(g.due_micros);
    const dueUsd = usd(due);
    const refuse = () => call('c0q_refuse', { group_id: g.id });
    if (due > MAX_CHARGE_MICROS) {
      await refuse();
      throw new HttpError(402, 'charge_too_large', `this batch comes to $${dueUsd}, above the $${usd(MAX_CHARGE_MICROS)} limit for one payment: submit it in smaller batches`, { due_micros: due, group_id: g.id });
    }
    const token = open(cfg.blobSecret, (await call('c0q_billing', { tenant_id: g.tenant_id })).token);
    const connect = `${cfg.publicUrl}/auth/c0mpute?billing=1`;
    if (!token) {
      await refuse();
      throw new HttpError(402, 'billing_required', 'connect billing to pay for this from your c0mpute balance', { due_micros: due, due_usd: dueUsd, connect_url: connect, group_id: g.id });
    }
    const idemKey = `queue:${g.id}`;
    const r = await chargeBalance(fetchImpl, cfg.c0mputeOrigin, token, { idemKey, amountMicros: due, meta: { group_id: g.id, jobs: g.job_count, kind: BILLING_KIND } });
    if (r.ok) {
      await call('c0q_paid', { group_id: g.id, id: newId('chg'), idem_key: idemKey, balance_after_micros: r.balanceMicros });
      return;
    }
    if (r.why === 'unavailable') {
      throw new HttpError(503, 'billing_unavailable', `${r.message}. The batch is held, not lost: try again and it is paid once.`, { group_id: g.id, due_micros: due, pay: `POST /v1/groups/${g.id}/pay` });
    }
    await refuse();
    if (r.why === 'unauthorized') {
      await call('c0q_set_billing', { tenant_id: g.tenant_id, token: null });
      throw new HttpError(402, 'billing_required', 'c0mpute no longer accepts the billing connection: connect billing again', { due_micros: due, due_usd: dueUsd, connect_url: connect, group_id: g.id });
    }
    throw new HttpError(402, 'insufficient_balance', `your c0mpute balance does not cover $${dueUsd}: add to it and submit again`, {
      due_micros: due, due_usd: dueUsd, balance_micros: r.balanceMicros, balance_usd: r.balanceMicros == null ? null : usd(r.balanceMicros),
      top_up_url: r.topUpUrl, reason: r.reason, group_id: g.id,
    });
  }

  /** Pay for a held batch from the page or the API. */
  async function payGroup(p: Principal, id: string) {
    await getGroup(p, id);
    await settle(id);
    return getGroup(p, id);
  }

  /**
   * Price a set of jobs before submitting them. With `max_cost_usd`, a total above it is
   * refused here and again at submission. The same idempotency key returns the same quote.
   */
  async function quote(p: Principal, idemKey: string | null, body: any) {
    needTenant(p);
    checkKey(idemKey);
    checkExecution(body);
    const { pairs, jobs, presetErrors, jobsHash } = normJobs(body);
    const cap = capOf(body);
    const q = await call('c0q_quote', {
      id: newId('quo'), tenant_id: p.tenantId, idem_key: idemKey, body_hash: sha256(JSON.stringify({ jobs: pairs, cap })),
      jobs_hash: jobsHash, jobs, preset_errors: presetErrors, rates: cfg.rates, cap_micros: cap, ttl_secs: cfg.quoteTtlSeconds,
    });
    // What it would take from the balance if it were submitted now: an estimate, the quote is the price.
    return { ...quoteView(q), ...(await dueFor(p, Number(q.total_micros))), replayed: q.replayed as boolean };
  }

  async function getQuote(p: Principal, id: string) {
    const q = await call('c0q_get_quote', { id });
    if (!q || !mine(p, q.tenant_id)) throw new HttpError(404, 'quote_not_found', 'no such quote');
    return quoteView(q);
  }

  async function submitGroup(p: Principal, idemKey: string | null, body: any) {
    needTenant(p);
    checkKey(idemKey);
    checkExecution(body);
    const { pairs, jobs, presetErrors, jobsHash } = normJobs(body);
    const cap = capOf(body);
    const quoteId = body?.quote_id ? String(body.quote_id) : null;
    // A body without a quote or a cap hashes as it always did, so a retry that straddles an
    // upgrade of the coordinator still finds its submission.
    const norm: Record<string, unknown> = { name: body?.name ? String(body.name).slice(0, 200) : null, jobs: pairs };
    if (quoteId) norm.quote_id = quoteId;
    if (cap != null) norm.max_cost_micros = cap;
    // One call: replay check, per-entry validation, price, quote, cap, quota and every insert, all or nothing.
    const out = await call('c0q_submit', {
      tenant_id: p.tenantId, idem_key: idemKey, body_hash: sha256(JSON.stringify(norm)), group_id: newId('grp'),
      name: norm.name, jobs, preset_errors: presetErrors, max_open_default: cfg.maxOpenJobs, max_attempts: cfg.maxAttempts,
      workload_type: WORKLOAD.type, workload_version: WORKLOAD.version,
      rates: cfg.rates, quote_id: quoteId, cap_micros: cap, jobs_hash: jobsHash,
      allowance: cfg.freeMonthlyMicros, has_billing: await hasBilling(p.tenantId),
    });
    // A new batch that owes something, or a repeated submission whose payment never finished.
    if (out.due_micros > 0 || out.replayed) await settle(out.group_id);
    return { ...(await getGroup(p, out.group_id)), replayed: out.replayed as boolean };
  }

  // ----------------------------------------------------------------- views

  function jobView(r: any, online: Set<string>) {
    const pid = `${r.preset}@${r.preset_version}`;
    const v: any = {
      id: r.id, group_id: r.group_id, index: r.idx, input_id: r.input_id, filename: r.filename,
      tool: findPreset(r.preset, r.preset_version)?.tool ?? null,
      workload: { type: r.workload_type, version: r.workload_version }, preset: pid, state: r.state,
      attempts: r.attempts, max_attempts: r.max_attempts,
      created_at: r.created_at, started_at: r.started_at, finished_at: r.finished_at,
      cost: { quoted_micros: r.cost_micros ?? 0, quoted_usd: microsToUsd(r.cost_micros) },
    };
    if (r.rerun_of) v.rerun_of = r.rerun_of;
    if (r.rerun_job_id) v.rerun_job_id = r.rerun_job_id;
    if (r.state === 'queued') {
      v.queue_age_seconds = Math.round(r.age_seconds);
      if (r.payment === 'pending') {
        v.waiting = { code: 'payment_pending', message: 'this batch is held until its payment is confirmed' };
      } else if (r.delayed) {
        v.next_eligible_at = r.eligible_at;
        v.waiting = { code: 'retry_backoff', message: `retry ${r.attempts + 1} of ${r.max_attempts} is scheduled` };
      } else if (!online.has(pid)) {
        v.waiting = { code: 'no_compatible_worker', message: `no online worker supports preset ${pid}; the job stays queued until one enrolls` };
      } else {
        v.waiting = { code: 'waiting_for_slot', message: 'compatible workers are busy; older jobs go first' };
      }
    }
    if (r.state === 'running') {
      v.progress = r.progress ?? 0;
      v.stage = r.stage ?? 'starting';
      v.worker_id = r.worker_id;
    }
    if (r.error_code) v.error = { code: r.error_code, message: r.error_message };
    if (r.state === 'succeeded') {
      v.result = {
        content_type: findPreset(r.preset, r.preset_version)?.contentType ?? 'application/octet-stream',
        size_bytes: r.output_size, md5: r.output_md5, media: r.output_meta,
        expires_at: r.output_expires_at, expired: !!r.output_deleted_at,
      };
    }
    return v;
  }

  async function getJob(p: Principal, id: string) {
    const v = await call('c0q_view', { job_id: id, online_secs: cfg.workerOnlineSeconds });
    const r = v.rows[0];
    if (!r || !mine(p, r.tenant_id)) throw new HttpError(404, 'job_not_found', 'job not found');
    return jobView(r, new Set(v.online));
  }

  function summarize(jobs: any[]) {
    const counts: Record<string, number> = { queued: 0, running: 0, succeeded: 0, failed: 0, canceled: 0 };
    let next: string | null = null;
    let oldest = 0;
    for (const j of jobs) {
      counts[j.state]++;
      if (j.next_eligible_at && (!next || new Date(j.next_eligible_at) < new Date(next))) next = j.next_eligible_at;
      if (j.state === 'queued') oldest = Math.max(oldest, j.queue_age_seconds ?? 0);
    }
    return { counts, next_eligible_at: next, oldest_queued_age_seconds: oldest, done: counts.queued + counts.running === 0 };
  }

  async function getGroup(p: Principal, id: string) {
    const v = await call('c0q_view', { group_id: id, online_secs: cfg.workerOnlineSeconds });
    const g = v.group;
    if (!g || !mine(p, g.tenant_id)) throw new HttpError(404, 'group_not_found', 'group not found');
    const online = new Set<string>(v.online);
    const jobs = v.rows.map((r: any) => jobView(r, online));
    return {
      id: g.id, name: g.name, created_at: g.created_at, job_count: g.job_count,
      ...(g.rerun_of ? { rerun_of: g.rerun_of } : {}),
      ...summarize(jobs),
      execution: g.execution,
      cost: groupCost(g),
      jobs,
    };
  }

  /** What a group is quoted at, and the cap that binds it together with every rerun of it. */
  const groupCost = (g: any) => ({
    currency: 'USD',
    quote_id: g.quote_id ?? null,
    quoted_micros: g.cost_micros ?? 0,
    quoted_usd: microsToUsd(g.cost_micros),
    chain_group_id: g.root_group_id,
    chain_quoted_micros: g.chain_cost_micros ?? 0,
    chain_quoted_usd: microsToUsd(g.chain_cost_micros),
    max_cost_micros: g.chain_cap_micros ?? null,
    max_cost_usd: g.chain_cap_micros == null ? null : microsToUsd(g.chain_cap_micros),
    payment: g.payment ?? 'none',
    due_micros: g.payment === 'pending' ? Number(g.due_micros) : 0,
    due_usd: microsToUsd(g.payment === 'pending' ? g.due_micros : 0),
    charge: chargeOf(cfg, g.charged_micros, g.payment),
  });

  async function listGroups(p: Principal, limit = 30) {
    const rows = await call('c0q_list_groups', {
      tenant_id: p.role === 'operator' ? null : p.tenantId, limit: Math.min(Math.max(Math.floor(limit) || 30, 1), 200),
    }, { stale: true }); // a list may be a few seconds behind; one group or job never is
    return rows.map((g: any) => ({
      id: g.id, name: g.name, created_at: g.created_at, job_count: g.job_count,
      ...(g.rerun_of ? { rerun_of: g.rerun_of } : {}),
      ...(p.role === 'operator' ? { tenant_id: g.tenant_id } : {}),
      counts: { queued: g.queued, running: g.running, succeeded: g.succeeded, failed: g.failed, canceled: g.canceled },
      oldest_queued_age_seconds: Math.round(g.oldest),
      done: g.queued + g.running === 0,
    }));
  }

  async function listAttempts(p: Principal, jobId: string) {
    await getJob(p, jobId);
    return call('c0q_attempts', { job_id: jobId });
  }

  /** A succeeded job whose result is still kept, or the error that says why there is none. */
  async function resultJob(p: Principal, jobId: string) {
    const j = await call('c0q_job_raw', { job_id: jobId });
    if (!j || !mine(p, j.tenant_id)) throw new HttpError(404, 'job_not_found', 'job not found');
    if (j.state !== 'succeeded') throw new HttpError(409, 'no_result', `job is ${j.state}`, { state: j.state });
    if (j.output_deleted_at) throw new HttpError(410, 'result_expired', 'the result passed its retention period');
    return j;
  }

  async function resultUrl(p: Principal, jobId: string) {
    const j = await resultJob(p, jobId);
    const preset = findPreset(j.preset, j.preset_version);
    const base = String(j.filename ?? j.id).replace(/\.[^.]*$/, '').replace(/[^A-Za-z0-9._-]+/g, '_') || j.id;
    const filename = `${base}.${j.preset}.${preset?.ext ?? 'bin'}`;
    return {
      job_id: j.id, url: await storage.presignGet(j.output_key, cfg.urlTtlSeconds, filename), url_expires_in: cfg.urlTtlSeconds,
      filename, kind: preset?.kind ?? 'file', content_type: preset?.contentType ?? 'application/octet-stream',
      size_bytes: j.output_size, md5: j.output_md5, media: j.output_meta, retention_expires_at: j.output_expires_at,
    };
  }

  // ---------------------------------------------------------------- preview

  const previewSig = (jobId: string, exp: number) => hmac(cfg.blobSecret, `preview\n${jobId}\n${exp}`);

  /**
   * Something a browser can play. A file preset gives a URL of the result itself, served inline.
   * An HLS bundle gives a master playlist URL under a time-limited token: the coordinator serves
   * the playlists and segments straight out of the stored ZIP, and nothing else from it.
   */
  async function previewUrl(p: Principal, jobId: string) {
    const j = await resultJob(p, jobId);
    const preset = findPreset(j.preset, j.preset_version);
    const common = { job_id: j.id, url_expires_in: cfg.urlTtlSeconds, media: j.output_meta, retention_expires_at: j.output_expires_at };
    if (preset?.kind === 'hls-bundle') {
      const exp = Math.floor(Date.now() / 1000) + cfg.urlTtlSeconds;
      return {
        ...common, kind: 'hls', content_type: 'application/vnd.apple.mpegurl',
        url: `${cfg.publicUrl}/v1/preview/${j.id}.${exp}.${previewSig(j.id, exp)}/${HLS_MASTER}`,
      };
    }
    return { ...common, kind: 'file', content_type: preset?.contentType ?? 'application/octet-stream', url: await storage.presignGet(j.output_key, cfg.urlTtlSeconds) };
  }

  // The directory of a published bundle never changes: keep the last few in memory.
  const bundleDirs = new Map<string, Map<string, ZipEntry>>();
  async function bundleDir(key: string, size: number) {
    let dir = bundleDirs.get(key);
    if (!dir) {
      dir = new Map((await readZipDirectory(size, (a, b) => storage.read(key, a, b))).map((e) => [e.name, e]));
      if (bundleDirs.size >= 200) bundleDirs.delete(bundleDirs.keys().next().value!);
      bundleDirs.set(key, dir);
    }
    return dir;
  }

  /** One file of an HLS bundle, for whoever holds an unexpired preview token. */
  async function previewFile(token: string, name: string) {
    const gone = () => new HttpError(404, 'no_preview', 'no such preview');
    const [jobId, expText, sig] = token.split('.');
    const exp = Number(expText);
    if (!jobId || !sig || !Number.isInteger(exp) || !safeEqual(sig, previewSig(jobId, exp))) throw new HttpError(403, 'bad_signature', 'bad signature');
    if (exp < Date.now() / 1000) throw new HttpError(403, 'url_expired', 'url expired');
    if (!HLS_FILE_RE.test(name)) throw gone();
    const j = await call('c0q_job_raw', { job_id: jobId });
    if (!j || j.state !== 'succeeded' || j.output_deleted_at || findPreset(j.preset, j.preset_version)?.kind !== 'hls-bundle') throw gone();
    const e = (await bundleDir(j.output_key, Number(j.output_size))).get(name);
    if (!e) throw gone();
    const { start, end } = entryRange(e);
    return {
      body: await storage.read(j.output_key, start, end),
      contentType: name.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp2t',
    };
  }

  /**
   * Check an uploaded HLS bundle before it can be published: the ZIP holds only what this queue
   * writes, every entry's local header agrees with the directory, and the playlists name only
   * files of the bundle. Returns what the coordinator itself measured.
   */
  async function verifyBundle(key: string, size: number, preset: Preset) {
    const read = (a: number, b: number) => storage.read(key, a, b);
    try {
      const entries = await readZipDirectory(size, read);
      const byName = new Map(entries.map((e) => [e.name, e]));
      for (let i = 0; i < entries.length; i += 16) await Promise.all(entries.slice(i, i + 16).map((e) => checkLocalHeader(e, read)));
      const text = async (name: string) => {
        const e = byName.get(name)!;
        if (e.size > MAX_PLAYLIST_BYTES) throw new BundleError(`${name} is too large to be a playlist`);
        const { start, end } = entryRange(e);
        return new TextDecoder().decode(await read(start, end));
      };
      return await checkBundle(entries.map((e) => ({ name: e.name, size: e.size })), text, preset.renditions ?? []);
    } catch (e) {
      if (e instanceof ZipError || e instanceof BundleError) throw new HttpError(422, 'bundle_invalid', `the uploaded bundle was refused: ${e.message}`);
      throw e;
    }
  }

  // --------------------------------------------------------------- receipts

  const receiptLine = (r: any) => ({
    job_id: r.id, group_id: r.group_id, index: r.idx, preset: `${r.preset}@${r.preset_version}`, state: r.state,
    filename: r.filename,
    ...(r.rerun_of ? { rerun_of: r.rerun_of } : {}),
    input: { input_id: r.input_id, size_bytes: r.input_size, md5: r.input_md5 },
    output: r.state === 'succeeded' ? { size_bytes: r.output_size, md5: r.output_md5, media: r.output_meta } : null,
    ...(r.error_code && r.state !== 'succeeded' ? { error_code: r.error_code } : {}),
    attempts: r.attempts,
    usage: {
      download_ms: r.timings?.download_ms ?? null, probe_ms: r.timings?.probe_ms ?? null,
      exec_ms: r.timings?.exec_ms ?? null, upload_ms: r.timings?.upload_ms ?? null,
      bytes_in: r.bytes_in ?? null, bytes_out: r.bytes_out ?? null,
    },
    created_at: r.created_at, started_at: r.started_at, finished_at: r.finished_at,
    quoted_micros: r.cost_micros ?? 0, quoted_usd: microsToUsd(r.cost_micros),
  });

  /**
   * What happened and what it was quoted at, for one finished job or for a group. Built from
   * recorded state every time, so asking twice gives the same receipt. Nothing is charged.
   */
  async function receipt(p: Principal, which: { jobId?: string; groupId?: string }) {
    const r = await call('c0q_receipt', { job_id: which.jobId ?? null, group_id: which.groupId ?? null });
    const g = r.group;
    const missing = which.jobId ? new HttpError(404, 'job_not_found', 'job not found') : new HttpError(404, 'group_not_found', 'group not found');
    if (!g || !mine(p, g.tenant_id) || (which.jobId && !r.rows.length)) throw missing;
    const lines = (r.rows as any[]).map(receiptLine);
    // What was taken is a fact about the batch: a job's receipt carries its batch's charge.
    const charge = chargeOf(cfg, g.charged_micros, g.payment);
    const head = { currency: 'USD', execution: g.execution, charge, batch_charged_micros: charge.charged_micros, batch_charged_usd: charge.charged_usd };
    if (which.jobId) {
      const line = lines[0]!;
      if (!TERMINAL.has(line.state)) throw new HttpError(409, 'not_final', `job is ${line.state}; a receipt is issued when it has finished`, { state: line.state });
      return { receipt: 'job', ...head, ...line };
    }
    const count = (state: string) => lines.filter((l) => l.state === state).length;
    const open = lines.filter((l) => !TERMINAL.has(l.state)).length;
    return {
      receipt: 'group', ...head, group_id: g.id, name: g.name, created_at: g.created_at,
      ...(g.rerun_of ? { rerun_of: g.rerun_of } : {}),
      final: open === 0,
      totals: {
        jobs: lines.length, succeeded: count('succeeded'), failed: count('failed'), canceled: count('canceled'), open,
        bytes_in: lines.reduce((s, l) => s + (l.usage.bytes_in ?? 0), 0), bytes_out: lines.reduce((s, l) => s + (l.usage.bytes_out ?? 0), 0),
        exec_ms: lines.reduce((s, l) => s + (l.usage.exec_ms ?? 0), 0),
        charged_micros: charge.charged_micros, charged_usd: charge.charged_usd,
      },
      cost: groupCost(g),
      jobs: lines,
    };
  }

  // ------------------------------------------------------- cancel and rerun

  /** If completion already committed, the recorded terminal state is returned unchanged. */
  async function cancelJob(p: Principal, id: string) {
    await getJob(p, id);
    await call('c0q_cancel', { job_id: id });
    return getJob(p, id);
  }

  async function cancelGroup(p: Principal, id: string) {
    await getGroup(p, id);
    const r = await call('c0q_cancel', { group_id: id });
    return { canceled: r.canceled as number, ...(await getGroup(p, id)) };
  }

  /**
   * Reruns are new jobs linked to the originals, whose history stays as it was. A job is rerun
   * at the price it was quoted at and the chain's cap covers it; `max_cost_usd` replaces that cap.
   * With an idempotency key, asking again returns the rerun that was already made.
   */
  async function rerun(p: Principal, groupId: string, body: any, idemKey: string | null = null) {
    await getGroup(p, groupId);
    const source = (await call('c0q_view', { group_id: groupId, online_secs: cfg.workerOnlineSeconds })).group;
    checkKey(idemKey);
    const only: string[] | null = Array.isArray(body?.job_ids) && body.job_ids.length ? body.job_ids.map(String) : null;
    const cap = capOf(body);
    const r = await call('c0q_rerun', {
      group_id: groupId, job_ids: only, new_group_id: newId('grp'), max_attempts: cfg.maxAttempts, cap_micros: cap, idem_key: idemKey,
      body_hash: sha256(JSON.stringify({ rerun: groupId, job_ids: only ? [...only].sort() : null, cap })),
      allowance: cfg.freeMonthlyMicros, has_billing: await hasBilling(source.tenant_id),
    });
    if (r.due_micros > 0 || r.replayed) await settle(r.group_id);
    return { ...(await getGroup(p, r.group_id)), replayed: r.replayed as boolean };
  }

  /** Run one failed or canceled job again: a rerun of just that job. */
  async function retryJob(p: Principal, jobId: string, body: any, idemKey: string | null = null) {
    const j = await getJob(p, jobId);
    const g = await rerun(p, j.group_id, { job_ids: [jobId], max_cost_usd: body?.max_cost_usd }, idemKey);
    return { job: g.jobs[0], group_id: g.id, retry_of: jobId, cost: g.cost, replayed: g.replayed };
  }

  // ------------------------------------------------------- worker protocol

  async function enroll(workerId: string, body: any) {
    const protocol = Number(body?.protocol);
    if (!PROTOCOL_VERSIONS.includes(protocol)) {
      throw new HttpError(426, 'unsupported_protocol', `worker protocol ${body?.protocol} is not supported`, { supported: PROTOCOL_VERSIONS });
    }
    const known = new Set(PRESETS.map(presetId));
    const presets = (Array.isArray(body?.presets) ? body.presets.map(String) : []).filter((x: string) => known.has(x));
    const want = Number.isInteger(body?.slots) && body.slots >= 0 ? body.slots : 1;
    const w = await call('c0q_enroll', { worker_id: workerId, protocol, presets, slots: want, hardware: body?.hardware ?? {} });
    return {
      worker_id: w.id, name: w.name, protocol, slots: w.slots, slots_ceiling: w.slots_ceiling, presets,
      lease_seconds: cfg.leaseSeconds, renew_seconds: cfg.renewSeconds, claim_limit: cfg.claimLimit,
    };
  }

  /** Lease the oldest eligible, compatible jobs: one short transaction inside c0q_claim. */
  async function claim(workerId: string, body: any) {
    const r = await call('c0q_claim', {
      worker_id: workerId,
      free: Number.isInteger(body?.free_slots) ? body.free_slots : 1,
      max: Number.isInteger(body?.max) ? body.max : cfg.claimLimit,
      claim_limit: cfg.claimLimit,
      lease_secs: cfg.leaseSeconds,
    });
    const leases = [];
    for (const c of r.leases) {
      leases.push({
        attempt_id: c.attempt_id, token: c.token, job_id: c.id, attempt_number: c.attempt_number,
        lease_expires_at: c.lease_expires_at, lease_seconds: cfg.leaseSeconds, renew_seconds: cfg.renewSeconds,
        workload: { type: c.workload_type, version: c.workload_version },
        preset: { name: c.preset, version: c.preset_version },
        input: { url: await storage.presignGet(c.object_key, cfg.urlTtlSeconds), size_bytes: c.size_bytes, md5: c.md5 },
        limits: { max_runtime_seconds: cfg.maxRuntimeSeconds },
      });
    }
    return { leases, draining: r.draining as boolean };
  }

  /** Only the current, unexpired token renews. */
  const renew = (workerId: string, body: any) =>
    call('c0q_renew', {
      worker_id: workerId,
      lease_secs: cfg.leaseSeconds,
      leases: (Array.isArray(body?.leases) ? body.leases.slice(0, 64) : []).map((l: any) => ({
        attempt_id: String(l?.attempt_id), token: String(l?.token),
        progress: typeof l?.progress === 'number' ? Math.max(0, Math.min(1, l.progress)) : null,
      })),
    });

  /** Progress is reported independently of renewal and never extends a lease. */
  const progress = (workerId: string, body: any) =>
    call('c0q_progress', {
      worker_id: workerId, attempt_id: String(body?.attempt_id), token: String(body?.token),
      progress: typeof body?.progress === 'number' ? Math.max(0, Math.min(1, body.progress)) : null,
      stage: body?.stage ? String(body.stage).slice(0, 40) : null,
    });

  async function ownAttempt(workerId: string, body: any) {
    const a = await call('c0q_attempt', { worker_id: workerId, attempt_id: String(body?.attempt_id), token: String(body?.token ?? '') });
    if (!a) throw new HttpError(404, 'unknown_attempt', 'unknown attempt');
    return a;
  }

  /** A write URL for this attempt's own, immutable destination and nothing else. */
  async function uploadUrl(workerId: string, body: any) {
    const a = await ownAttempt(workerId, body);
    const lost = () => new HttpError(409, a.state === 'canceled' ? 'canceled' : 'lease_lost', 'lease is no longer held');
    if (a.state !== 'leased' || !a.live) throw lost();
    const ext = findPreset(a.preset, a.preset_version)?.ext ?? 'bin';
    const key = `attempts/${a.job_id}/${a.id}/output.${ext}`;
    if (!(await call('c0q_set_output_key', { attempt_id: a.id, key })).ok) throw lost();
    return { method: 'PUT', url: await storage.presignPut(key, cfg.urlTtlSeconds), expires_in: cfg.urlTtlSeconds };
  }

  /**
   * Verify the uploaded object, then one call checks the lease and job state, publishes the
   * winning object reference and records success. Replaying the winning completion returns
   * its recorded success; anything else cannot replace the published result.
   */
  async function complete(workerId: string, body: any) {
    const a = await ownAttempt(workerId, body);
    const size = Number(body?.size_bytes);
    const md5 = String(body?.md5 ?? '').toLowerCase();
    if (!a.output_key) throw new HttpError(409, 'no_upload', 'request an upload url and upload first');
    const st = await storage.stat(a.output_key);
    if (!st) throw new HttpError(422, 'output_missing', 'no object at the attempt destination');
    if (st.size !== size || st.md5 !== md5) {
      throw new HttpError(422, 'output_mismatch', 'uploaded object does not match the reported size and md5');
    }
    let media: Record<string, unknown> = body?.media && typeof body.media === 'object' ? body.media : {};
    const preset = findPreset(a.preset, a.preset_version);
    if (preset?.kind === 'hls-bundle') {
      // Only a live lease is worth the reads; anything else is answered by c0q_complete below.
      if (a.state === 'leased' && a.live) {
        const stats = await verifyBundle(a.output_key, size, preset);
        // What is published about a bundle is what the coordinator measured, not what it was told.
        media = {
          ...media, container: 'hls', bundle: 'zip', entry: HLS_MASTER, verified: true,
          files: stats.files, segments: stats.segments, duration_seconds: stats.duration_seconds, renditions: stats.renditions,
        };
      }
    }
    const r = await call('c0q_complete', {
      attempt_id: a.id, size_bytes: size, md5, bytes_in: Number(body?.bytes_in) || 0, retention_days: cfg.retentionDays,
      timings: body?.timings && typeof body.timings === 'object' ? body.timings : {},
      media,
    });
    if (!r.replayed) await storage.seal(a.output_key).catch(() => {});
    return { ok: true, replayed: r.replayed as boolean, job_id: a.job_id, state: 'succeeded' };
  }

  async function fail(workerId: string, body: any) {
    const a = await ownAttempt(workerId, body);
    const code = String(body?.code ?? 'worker_error').replace(/[^a-z0-9_]/gi, '_').slice(0, 60);
    const r = await call('c0q_fail', {
      attempt_id: a.id, code, message: scrub(body?.message, 1000), permanent: PERMANENT_ERRORS.has(code),
      backoff_base: cfg.backoffBaseSeconds, timings: body?.timings && typeof body.timings === 'object' ? body.timings : {},
    });
    return { ok: true, job_id: a.job_id, state: r.state as string };
  }

  const setDraining = (workerId: string, draining: boolean) => call('c0q_drain', { worker_id: workerId, draining });

  // -------------------------------------------------------------- recovery

  /** Runs on startup and on a timer, whether or not any worker is polling. */
  const reapExpired = async (): Promise<number> => (await call('c0q_reap')).expired;

  /**
   * Delete attempt objects that lost (after a grace period covering in-flight uploads and
   * finalization), results past retention, and inputs nothing can use any more.
   */
  async function gc() {
    const list = await call('c0q_gc_list', { grace_secs: cfg.gcGraceSeconds, retention_days: cfg.retentionDays });
    const done: Record<string, string[]> = { attempts: [], results: [], inputs: [] };
    for (const kind of ['attempts', 'results', 'inputs']) {
      for (const x of list[kind]) {
        await storage.delete(x.key);
        done[kind].push(x.id);
      }
    }
    if (done.attempts.length + done.results.length + done.inputs.length) await call('c0q_gc_mark', done);
    return { attempts: done.attempts.length, results: done.results.length, inputs: done.inputs.length };
  }

  /** Every tool with its presets and whether a worker that can run it is online. */
  async function tools() {
    const online = new Set<string>(await call('c0q_online', { online_secs: cfg.workerOnlineSeconds }, { stale: true }));
    return TOOLS.map((t) => {
      const info = toolInfo(t);
      const up = info.presets.filter((id) => online.has(id));
      return { ...info, available: up.length > 0, presets_online: up };
    });
  }

  // ----------------------------------------------------------------- admin

  async function createTenant(body: any) {
    const name = String(body?.name ?? '').trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9 ._-]{1,60}$/.test(name)) throw new HttpError(422, 'bad_name', 'tenant name: 2 to 61 letters, digits, space . _ -');
    const id = newId('ten');
    await call('c0q_create_tenant', {
      id, name, max_running: body?.max_running == null ? null : Number(body.max_running),
      max_open: body?.max_open == null ? null : Number(body.max_open),
    });
    return { tenant_id: id, name, ...(await createKey({ tenant_id: id, label: body?.label ?? 'initial' })) };
  }

  const updateTenant = (id: string, body: any) =>
    call('c0q_update_tenant', {
      id,
      ...(body?.max_running !== undefined ? { max_running: body.max_running == null ? null : Number(body.max_running) } : {}),
      ...(body?.max_open !== undefined ? { max_open: body.max_open == null ? null : Number(body.max_open) } : {}),
      ...(typeof body?.approved === 'boolean' ? { approved: body.approved } : {}),
    });
  const listTenants = () => call('c0q_tenants');

  async function createKey(body: any) {
    const role = body?.role === 'operator' ? 'operator' : 'tenant';
    const key = newSecret('c0q');
    const id = newId('key');
    await call('c0q_create_key', {
      id, role, tenant_id: role === 'tenant' ? String(body?.tenant_id ?? '') : null, key_hash: sha256(key),
      label: body?.label ? String(body.label).slice(0, 100) : null,
    });
    return { key_id: id, role, api_key: key };
  }

  /** Creating the identity is the operator's approval of that machine. */
  async function createWorker(body: any) {
    const name = String(body?.name ?? '').trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{1,60}$/.test(name)) throw new HttpError(422, 'bad_name', 'worker name: 2 to 61 letters, digits . _ -');
    const ceiling = Number.isInteger(body?.slots_ceiling) && body.slots_ceiling > 0 ? body.slots_ceiling : 1;
    const token = newSecret('c0w');
    const id = newId('wrk');
    await call('c0q_create_worker', { id, name, token_hash: sha256(token), slots_ceiling: ceiling });
    return { worker_id: id, name, slots_ceiling: ceiling, worker_token: token };
  }

  const listWorkers = (): Promise<any[]> => call('c0q_workers', { online_secs: cfg.workerOnlineSeconds });

  async function updateWorker(id: string, body: any) {
    const w = await call('c0q_update_worker', {
      id,
      slots_ceiling: Number.isInteger(body?.slots_ceiling) && body.slots_ceiling > 0 ? body.slots_ceiling : null,
      status: body?.status === 'revoked' || body?.status === 'approved' ? body.status : null,
      draining: typeof body?.draining === 'boolean' ? body.draining : null,
    });
    authCache.clear();
    return (await listWorkers()).find((x) => x.id === w.id);
  }

  /** What a service operator needs to explain a stalled group. */
  async function overview() {
    const o = await call('c0q_overview', { online_secs: cfg.workerOnlineSeconds }, { stale: true });
    const up = o.workers.filter((w: any) => w.online && w.status === 'approved' && !w.draining);
    return {
      database: db.kind,
      read_replica: db.replica,
      jobs: o.jobs,
      queue: o.queue.map((q: any) => ({
        ...q, compatible_workers_online: up.filter((w: any) => w.presets.includes(q.preset) && w.slots > 0).length,
      })),
      slots: { active: o.workers.reduce((s: number, w: any) => s + w.active, 0), capacity: up.reduce((s: number, w: any) => s + w.slots, 0) },
      workers: o.workers,
      lease_expirations: o.lease_expirations,
      stale_completions: o.stale_completions,
      retry_reasons_24h: o.retry_reasons_24h,
      bytes_transferred: o.bytes_transferred,
      succeeded_24h: o.succeeded_24h,
    };
  }

  // ------------------------------------------------------------------ auth

  // A short cache spares one database round trip per request when the database is remote.
  const authCache = new Map<string, { at: number; who: { principal?: Principal; workerId?: string } | null }>();

  async function authenticate(token: string): Promise<{ principal?: Principal; workerId?: string } | null> {
    if (!token) return null;
    if (cfg.adminKey && safeEqual(token, cfg.adminKey)) return { principal: { role: 'operator' } };
    const hash = sha256(token);
    const hit = authCache.get(hash);
    if (hit && cfg.authCacheSeconds > 0 && Date.now() - hit.at < cfg.authCacheSeconds * 1000) return hit.who;
    const r = await call('c0q_auth', { hash });
    let who: { principal?: Principal; workerId?: string } | null = null;
    if (r?.worker_id && token.startsWith('c0w_')) who = { workerId: r.worker_id };
    else if (r?.role) who = { principal: r.role === 'operator' ? { role: 'operator' } : { role: 'tenant', tenantId: r.tenant_id } };
    if (cfg.authCacheSeconds > 0) {
      if (authCache.size > 5000) authCache.clear();
      authCache.set(hash, { at: Date.now(), who });
    }
    return who;
  }

  // --------------------------------------------------- browser sessions

  const isOperator = (sub: string) => cfg.operatorSubs.includes(sub);

  const operatorTenant = async (sub: string, name: string | null): Promise<string> =>
    (await call('c0q_operator_tenant', { sub, name, tenant_id: newId('ten'), tenant_name: `c0mpute ${sub}`.slice(0, 61) })).tenant_id;

  /** Start a session for a c0mpute account (its user id is the only thing accounts bind to). */
  async function signIn(who: { sub: string; name?: string }) {
    const sub = String(who.sub);
    const name = String(who.name ?? '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 60) || null;
    const token = newSecret('c0s');
    await call('c0q_signin', {
      id: newId('ses'), hash: sha256(token), sub, name, ttl_secs: cfg.sessionDays * 86400,
      operator: isOperator(sub), tenant_id: newId('ten'), tenant_name: `c0mpute ${sub}`.slice(0, 61),
    });
    if (isOperator(sub)) await operatorTenant(sub, name);
    return { token, maxAge: cfg.sessionDays * 86400 };
  }

  /** The principal behind a session cookie, or null. Never cached: sign-out is immediate. */
  async function session(token: string): Promise<Principal | null> {
    if (!token.startsWith('c0s_')) return null;
    const r = await call('c0q_session', { hash: sha256(token) });
    if (!r) return null;
    const account = { sub: r.sub as string, name: (r.name as string) ?? undefined };
    // An operator session from before operators had accounts gets one the first time it is seen.
    if (isOperator(r.sub)) return { role: 'operator', tenantId: (r.tenant_id as string) ?? (await operatorTenant(account.sub, account.name ?? null)), ...account };
    if (!r.tenant_id) return null;
    return { role: r.approved ? 'tenant' : 'pending', tenantId: r.tenant_id, ...account };
  }

  const signOut = async (token: string) => (token.startsWith('c0s_') ? ((await call('c0q_signout', { hash: sha256(token) })).ended as number) : 0);

  return {
    signIn, session, signOut,
    createInput, getInput, inputUploadUrl, finalizeInput, quote, getQuote, submitGroup, getJob, getGroup, listGroups, listAttempts, resultUrl,
    previewUrl, previewFile, receipt, tools, account, connectBilling, disconnectBilling, payGroup, cancelJob, cancelGroup, rerun, retryJob, enroll, claim, renew, progress, uploadUrl, complete, fail, setDraining,
    reapExpired, gc, createTenant, updateTenant, listTenants, createKey, createWorker, updateWorker, listWorkers,
    overview, authenticate,
  };
}
