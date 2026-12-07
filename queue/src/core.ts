import type { Config } from './config.ts';
import type { Db } from './db.ts';
import { PRESETS, PROTOCOL_VERSIONS, WORKLOAD, findPreset, presetId } from './presets.ts';
import type { Storage } from './storage.ts';
import { HttpError, newId, newSecret, safeEqual, scrub, sha256 } from './util.ts';

/** Set when the caller signed in with c0mpute in a browser (a session cookie), not with a key. */
type Account = { sub?: string; name?: string };
export type TenantPrincipal = { role: 'tenant'; tenantId: string } & Account;
/** `pending`: signed in with c0mpute, waiting for an operator to approve the account. */
export type Principal = TenantPrincipal | ({ role: 'operator' } & Account) | ({ role: 'pending'; tenantId: string } & Account);
export interface Ctx {
  db: Db;
  cfg: Config;
  storage: Storage;
}

/** Failures that will not get better on another machine: fail the job at once. */
export const PERMANENT_ERRORS = new Set(['unsupported_input', 'corrupt_input']);
const MD5_RE = /^[0-9a-f]{32}$/;

export type Core = ReturnType<typeof createCore>;

/**
 * Queue logic as the coordinator sees it. Each step that changes queue state is one database
 * function call (sql/functions.sql): one statement, one transaction. What stays here is
 * validation, presets, signed URLs and object verification.
 */
export function createCore({ db, cfg, storage }: Ctx) {
  /** Call a queue function; an {"error": ...} answer becomes the matching HTTP error. */
  async function call(fn: string, args: Record<string, unknown> = {}, opts: { stale?: boolean } = {}): Promise<any> {
    const r = await db.call(fn, args, opts);
    if (r && typeof r === 'object' && !Array.isArray(r) && r.error) {
      throw new HttpError(r.error.status, r.error.code, r.error.message, r.error.details);
    }
    return r;
  }

  function needTenant(p: Principal): asserts p is TenantPrincipal {
    if (p.role !== 'tenant') throw new HttpError(403, 'tenant_key_required', 'this call needs a tenant key');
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
    return {
      input_id: id,
      status: 'pending',
      upload: { method: 'PUT', url: await storage.presignPut(key, cfg.urlTtlSeconds), expires_in: cfg.urlTtlSeconds },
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

  async function submitGroup(p: Principal, idemKey: string | null, body: any) {
    needTenant(p);
    const list = body?.jobs;
    if (!Array.isArray(list) || list.length < 1) throw new HttpError(422, 'no_jobs', 'jobs must be a non-empty array');
    if (list.length > cfg.maxGroupJobs) {
      throw new HttpError(422, 'too_many_jobs', `a group holds at most ${cfg.maxGroupJobs} jobs`);
    }
    if (idemKey != null && (idemKey.length < 8 || idemKey.length > 200)) {
      throw new HttpError(422, 'bad_idempotency_key', 'idempotency key must be 8 to 200 characters');
    }
    const norm = {
      name: body?.name ? String(body.name).slice(0, 200) : null,
      jobs: list.map((j: any) => ({
        input_id: String(j?.input_id ?? ''),
        preset: String(j?.preset ?? ''),
        preset_version: j?.preset_version == null ? null : Number(j.preset_version),
      })),
    };
    const presetErrors: { index: number; code: string; message: string }[] = [];
    const jobs = norm.jobs.map((j: any, idx: number) => {
      const preset = findPreset(j.preset, j.preset_version);
      if (!preset) {
        presetErrors.push({ index: idx, code: 'unknown_preset', message: `no preset ${j.preset}${j.preset_version ? '@' + j.preset_version : ''}` });
      }
      return { idx, input_id: j.input_id, preset: preset?.name ?? '', preset_version: preset?.version ?? 0 };
    });
    // One call: replay check, per-entry validation, quota and every insert, all or nothing.
    const out = await call('c0q_submit', {
      tenant_id: p.tenantId, idem_key: idemKey, body_hash: sha256(JSON.stringify(norm)), group_id: newId('grp'),
      name: norm.name, jobs, preset_errors: presetErrors, max_open_default: cfg.maxOpenJobs, max_attempts: cfg.maxAttempts,
      workload_type: WORKLOAD.type, workload_version: WORKLOAD.version,
    });
    return { ...(await getGroup(p, out.group_id)), replayed: out.replayed as boolean };
  }

  // ----------------------------------------------------------------- views

  function jobView(r: any, online: Set<string>) {
    const pid = `${r.preset}@${r.preset_version}`;
    const v: any = {
      id: r.id, group_id: r.group_id, index: r.idx, input_id: r.input_id, filename: r.filename,
      workload: { type: r.workload_type, version: r.workload_version }, preset: pid, state: r.state,
      attempts: r.attempts, max_attempts: r.max_attempts,
      created_at: r.created_at, started_at: r.started_at, finished_at: r.finished_at,
    };
    if (r.rerun_of) v.rerun_of = r.rerun_of;
    if (r.rerun_job_id) v.rerun_job_id = r.rerun_job_id;
    if (r.state === 'queued') {
      v.queue_age_seconds = Math.round(r.age_seconds);
      if (r.delayed) {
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
      jobs,
    };
  }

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

  async function resultUrl(p: Principal, jobId: string) {
    const j = await call('c0q_job_raw', { job_id: jobId });
    if (!j || !mine(p, j.tenant_id)) throw new HttpError(404, 'job_not_found', 'job not found');
    if (j.state !== 'succeeded') throw new HttpError(409, 'no_result', `job is ${j.state}`, { state: j.state });
    if (j.output_deleted_at) throw new HttpError(410, 'result_expired', 'the result passed its retention period');
    const ext = findPreset(j.preset, j.preset_version)?.ext ?? 'bin';
    const base = String(j.filename ?? j.id).replace(/\.[^.]*$/, '').replace(/[^A-Za-z0-9._-]+/g, '_') || j.id;
    const filename = `${base}.${j.preset}.${ext}`;
    return {
      job_id: j.id, url: await storage.presignGet(j.output_key, cfg.urlTtlSeconds, filename), url_expires_in: cfg.urlTtlSeconds,
      filename, size_bytes: j.output_size, md5: j.output_md5, media: j.output_meta, retention_expires_at: j.output_expires_at,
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

  /** Reruns are new jobs linked to the originals, whose history stays as it was. */
  async function rerun(p: Principal, groupId: string, body: any) {
    await getGroup(p, groupId);
    const only = Array.isArray(body?.job_ids) && body.job_ids.length ? body.job_ids.map(String) : null;
    const r = await call('c0q_rerun', { group_id: groupId, job_ids: only, new_group_id: newId('grp'), max_attempts: cfg.maxAttempts });
    return getGroup(p, r.group_id);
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
    const r = await call('c0q_complete', {
      attempt_id: a.id, size_bytes: size, md5, bytes_in: Number(body?.bytes_in) || 0, retention_days: cfg.retentionDays,
      timings: body?.timings && typeof body.timings === 'object' ? body.timings : {},
      media: body?.media && typeof body.media === 'object' ? body.media : {},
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

  /** Start a session for a c0mpute account (its user id is the only thing accounts bind to). */
  async function signIn(who: { sub: string; name?: string }) {
    const sub = String(who.sub);
    const name = String(who.name ?? '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 60) || null;
    const token = newSecret('c0s');
    await call('c0q_signin', {
      id: newId('ses'), hash: sha256(token), sub, name, ttl_secs: cfg.sessionDays * 86400,
      operator: isOperator(sub), tenant_id: newId('ten'), tenant_name: `c0mpute ${sub}`.slice(0, 61),
    });
    return { token, maxAge: cfg.sessionDays * 86400 };
  }

  /** The principal behind a session cookie, or null. Never cached: sign-out is immediate. */
  async function session(token: string): Promise<Principal | null> {
    if (!token.startsWith('c0s_')) return null;
    const r = await call('c0q_session', { hash: sha256(token) });
    if (!r) return null;
    const account = { sub: r.sub as string, name: (r.name as string) ?? undefined };
    if (isOperator(r.sub)) return { role: 'operator', ...account };
    if (!r.tenant_id) return null;
    return { role: r.approved ? 'tenant' : 'pending', tenantId: r.tenant_id, ...account };
  }

  const signOut = async (token: string) => (token.startsWith('c0s_') ? ((await call('c0q_signout', { hash: sha256(token) })).ended as number) : 0);

  return {
    signIn, session, signOut,
    createInput, getInput, finalizeInput, submitGroup, getJob, getGroup, listGroups, listAttempts, resultUrl,
    cancelJob, cancelGroup, rerun, enroll, claim, renew, progress, uploadUrl, complete, fail, setDraining,
    reapExpired, gc, createTenant, updateTenant, listTenants, createKey, createWorker, updateWorker, listWorkers,
    overview, authenticate,
  };
}
