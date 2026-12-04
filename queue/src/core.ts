import type { Config } from './config.ts';
import type { Sql } from './db.ts';
import { PRESETS, PROTOCOL_VERSIONS, WORKLOAD, findPreset, presetId } from './presets.ts';
import type { Storage } from './storage.ts';
import { HttpError, newId, newSecret, safeEqual, scrub, sha256 } from './util.ts';

export type TenantPrincipal = { role: 'tenant'; tenantId: string };
export type Principal = TenantPrincipal | { role: 'operator' };
export interface Ctx {
  sql: Sql;
  cfg: Config;
  storage: Storage;
}

/** Failures that will not get better on another machine: fail the job at once. */
export const PERMANENT_ERRORS = new Set(['unsupported_input', 'corrupt_input']);
const TERMINAL = new Set(['succeeded', 'failed', 'canceled']);
const MD5_RE = /^[0-9a-f]{32}$/;

export type Core = ReturnType<typeof createCore>;

export function createCore({ sql, cfg, storage }: Ctx) {
  const bump = (q: any, name: string) =>
    q`insert into counters (name, value) values (${name}, 1) on conflict (name) do update set value = counters.value + 1`;

  function needTenant(p: Principal): asserts p is TenantPrincipal {
    if (p.role !== 'tenant') throw new HttpError(403, 'tenant_key_required', 'this call needs a tenant key');
  }
  const mine = (p: Principal, tenantId: string) => p.role === 'operator' || p.tenantId === tenantId;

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
    await sql`insert into inputs (id, tenant_id, object_key, filename, content_type, size_bytes, md5, sha256)
      values (${id}, ${p.tenantId}, ${key}, ${body?.filename ? String(body.filename).slice(0, 255) : null},
              ${body?.content_type ? String(body.content_type).slice(0, 100) : null}, ${size}, ${md5},
              ${body?.sha256 ? String(body.sha256).toLowerCase().slice(0, 64) : null})`;
    return {
      input_id: id,
      status: 'pending',
      upload: { method: 'PUT', url: await storage.presignPut(key, cfg.urlTtlSeconds), expires_in: cfg.urlTtlSeconds },
    };
  }

  async function loadInput(p: Principal, id: string) {
    const [i] = await sql`select * from inputs where id = ${id}`;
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
    const [r] = await sql`update inputs set status = 'ready', finalized_at = now() where id = ${id} returning *`;
    return inputView(r);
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
    const bodyHash = sha256(JSON.stringify(norm));
    const groupId = newId('grp');

    const out = await sql.begin(async (tx) => {
      if (idemKey) {
        // Waits for a concurrent first submission of the same key, then sees its row.
        const ins = await tx`insert into submission_keys (tenant_id, idem_key, body_hash, group_id)
          values (${p.tenantId}, ${idemKey}, ${bodyHash}, ${groupId}) on conflict do nothing returning group_id`;
        if (!ins.length) {
          const [ex] = await tx`select body_hash, group_id from submission_keys
            where tenant_id = ${p.tenantId} and idem_key = ${idemKey}`;
          if (ex.body_hash !== bodyHash) {
            throw new HttpError(409, 'idempotency_conflict', 'this idempotency key was used with a different body');
          }
          return { groupId: ex.group_id as string, replayed: true };
        }
      }
      const ids = [...new Set(norm.jobs.map((j: any) => j.input_id))];
      const inputs = new Map<string, any>();
      for (const r of await tx`select id, status from inputs where tenant_id = ${p.tenantId} and id in ${tx(ids)}`) {
        inputs.set(r.id, r);
      }
      const errors: { index: number; code: string; message: string }[] = [];
      const rows = norm.jobs.map((j: any, index: number) => {
        const preset = findPreset(j.preset, j.preset_version);
        const input = inputs.get(j.input_id);
        if (!preset) {
          errors.push({ index, code: 'unknown_preset', message: `no preset ${j.preset}${j.preset_version ? '@' + j.preset_version : ''}` });
        }
        // Same answer for "does not exist" and "belongs to someone else".
        if (!input || input.status === 'deleted') errors.push({ index, code: 'input_not_found', message: `no input ${j.input_id}` });
        else if (input.status !== 'ready') errors.push({ index, code: 'input_not_ready', message: `input ${j.input_id} has not been finalized` });
        return {
          id: newId('job'), tenant_id: p.tenantId, group_id: groupId, idx: index, input_id: j.input_id,
          workload_type: WORKLOAD.type, workload_version: WORKLOAD.version,
          preset: preset?.name ?? '', preset_version: preset?.version ?? 0, max_attempts: cfg.maxAttempts,
        };
      });
      if (errors.length) throw new HttpError(422, 'invalid_jobs', 'fix the listed entries and submit again', { errors });

      const [t] = await tx`select max_open from tenants where id = ${p.tenantId} for update`;
      const [{ open }] = await tx`select count(*) as open from jobs where tenant_id = ${p.tenantId} and state in ('queued', 'running')`;
      const quota = t.max_open ?? cfg.maxOpenJobs;
      if (open + rows.length > quota) {
        throw new HttpError(429, 'quota_exceeded', `${open} jobs open; this submission would exceed the quota of ${quota}`);
      }
      await tx`insert into groups (id, tenant_id, name, job_count) values (${groupId}, ${p.tenantId}, ${norm.name}, ${rows.length})`;
      await tx`insert into jobs ${tx(rows)}`;
      return { groupId, replayed: false };
    });
    return { ...(await getGroup(p, out.groupId)), replayed: out.replayed };
  }

  // ----------------------------------------------------------------- views

  async function onlinePresets(): Promise<Set<string>> {
    const set = new Set<string>();
    for (const w of await sql`select presets from workers where status = 'approved' and not draining and slots > 0
        and last_seen_at > now() - make_interval(secs => ${cfg.workerOnlineSeconds})`) {
      for (const x of w.presets) set.add(x);
    }
    return set;
  }

  const jobRows = (where: any) => sql`
    select j.*, i.filename, a.progress, a.stage, a.worker_id,
           (j.state = 'queued' and j.eligible_at > now()) as delayed,
           extract(epoch from (now() - j.created_at))::float8 as age_seconds,
           (select r.id from jobs r where r.rerun_of = j.id order by r.created_at desc limit 1) as rerun_job_id
    from jobs j join inputs i on i.id = j.input_id
    left join attempts a on a.id = j.current_attempt_id and a.state = 'leased'
    where ${where} order by j.created_at, j.idx`;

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
    const [r] = await jobRows(sql`j.id = ${id}`);
    if (!r || !mine(p, r.tenant_id)) throw new HttpError(404, 'job_not_found', 'job not found');
    return jobView(r, await onlinePresets());
  }

  function summarize(jobs: any[]) {
    const counts: Record<string, number> = { queued: 0, running: 0, succeeded: 0, failed: 0, canceled: 0 };
    let next: Date | null = null;
    let oldest = 0;
    for (const j of jobs) {
      counts[j.state]++;
      if (j.next_eligible_at && (!next || j.next_eligible_at < next)) next = j.next_eligible_at;
      if (j.state === 'queued') oldest = Math.max(oldest, j.queue_age_seconds ?? 0);
    }
    return { counts, next_eligible_at: next, oldest_queued_age_seconds: oldest, done: counts.queued + counts.running === 0 };
  }

  async function getGroup(p: Principal, id: string) {
    const [g] = await sql`select * from groups where id = ${id}`;
    if (!g || !mine(p, g.tenant_id)) throw new HttpError(404, 'group_not_found', 'group not found');
    const online = await onlinePresets();
    const jobs = (await jobRows(sql`j.group_id = ${id}`)).map((r) => jobView(r, online));
    return {
      id: g.id, name: g.name, created_at: g.created_at, job_count: g.job_count,
      ...(g.rerun_of ? { rerun_of: g.rerun_of } : {}),
      ...summarize(jobs),
      jobs,
    };
  }

  async function listGroups(p: Principal, limit = 30) {
    const scope = p.role === 'operator' ? sql`true` : sql`g.tenant_id = ${p.tenantId}`;
    const rows = await sql`
      select g.id, g.name, g.created_at, g.job_count, g.rerun_of, g.tenant_id,
        count(*) filter (where j.state = 'queued') as queued, count(*) filter (where j.state = 'running') as running,
        count(*) filter (where j.state = 'succeeded') as succeeded, count(*) filter (where j.state = 'failed') as failed,
        count(*) filter (where j.state = 'canceled') as canceled,
        coalesce(extract(epoch from (now() - min(j.created_at) filter (where j.state = 'queued'))), 0)::float8 as oldest
      from groups g join jobs j on j.group_id = g.id where ${scope}
      group by g.id order by g.created_at desc limit ${Math.min(Math.max(limit, 1), 200)}`;
    return rows.map((g) => ({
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
    return sql`select id, number, worker_id, state, claimed_at, last_renewed_at, lease_expires_at, finished_at,
        progress, stage, error_code, error_message, timings, bytes_in, bytes_out
      from attempts where job_id = ${jobId} order by number`;
  }

  async function resultUrl(p: Principal, jobId: string) {
    const [j] = await sql`select j.*, i.filename from jobs j join inputs i on i.id = j.input_id where j.id = ${jobId}`;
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

  // ---------------------------------------------------------------- cancel

  async function cancelJobs(tx: any, where: any) {
    const jobs = await tx`select id, state from jobs j where ${where} order by id for update`;
    const open = jobs.filter((j: any) => !TERMINAL.has(j.state)).map((j: any) => j.id);
    if (open.length) {
      await tx`update jobs set state = 'canceled', finished_at = now() where id in ${tx(open)}`;
      // Revoke the lease: the worker learns at its next renewal and stops.
      await tx`update attempts set state = 'canceled', finished_at = now() where job_id in ${tx(open)} and state = 'leased'`;
    }
    return { jobs, canceled: open.length };
  }

  /** If completion already committed, the recorded terminal state is returned unchanged. */
  async function cancelJob(p: Principal, id: string) {
    await getJob(p, id);
    await sql.begin((tx) => cancelJobs(tx, tx`j.id = ${id}`));
    return getJob(p, id);
  }

  async function cancelGroup(p: Principal, id: string) {
    await getGroup(p, id);
    const r = await sql.begin((tx) => cancelJobs(tx, tx`j.group_id = ${id}`));
    return { canceled: r.canceled, ...(await getGroup(p, id)) };
  }

  // ----------------------------------------------------------------- rerun

  /** Reruns are new jobs linked to the originals, whose history stays as it was. */
  async function rerun(p: Principal, groupId: string, body: any) {
    const [g] = await sql`select * from groups where id = ${groupId}`;
    if (!g || !mine(p, g.tenant_id)) throw new HttpError(404, 'group_not_found', 'group not found');
    const only: string[] | null = Array.isArray(body?.job_ids) && body.job_ids.length ? body.job_ids.map(String) : null;
    const newGroup = newId('grp');
    await sql.begin(async (tx) => {
      const src = await tx`select j.*, i.status as input_status from jobs j join inputs i on i.id = j.input_id
        where j.group_id = ${groupId} and j.state in ('failed', 'canceled') order by j.idx`;
      const picked = only ? src.filter((j: any) => only.includes(j.id)) : src;
      if (only && picked.length !== only.length) {
        throw new HttpError(422, 'not_rerunnable', 'only failed or canceled jobs of this group can be rerun');
      }
      if (!picked.length) throw new HttpError(422, 'nothing_to_rerun', 'no failed or canceled jobs in this group');
      const gone = picked.filter((j: any) => j.input_status !== 'ready');
      if (gone.length) {
        throw new HttpError(422, 'input_expired', 'some inputs passed their retention period', { job_ids: gone.map((j: any) => j.id) });
      }
      await tx`insert into groups (id, tenant_id, name, job_count, rerun_of)
        values (${newGroup}, ${g.tenant_id}, ${g.name ? `${g.name} (rerun)` : 'rerun'}, ${picked.length}, ${groupId})`;
      await tx`insert into jobs ${tx(picked.map((j: any, idx: number) => ({
        id: newId('job'), tenant_id: g.tenant_id, group_id: newGroup, idx, input_id: j.input_id,
        workload_type: j.workload_type, workload_version: j.workload_version,
        preset: j.preset, preset_version: j.preset_version, max_attempts: cfg.maxAttempts, rerun_of: j.id,
      })))}`;
    });
    return getGroup(p, newGroup);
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
    const [w] = await sql`update workers set protocol = ${protocol}, presets = ${sql.json(presets)},
        slots = least(slots_ceiling, ${want}), hardware = ${sql.json(body?.hardware ?? {})},
        draining = false, enrolled_at = now(), last_seen_at = now()
      where id = ${workerId} returning id, name, slots, slots_ceiling`;
    return {
      worker_id: w.id, name: w.name, protocol, slots: w.slots, slots_ceiling: w.slots_ceiling, presets,
      lease_seconds: cfg.leaseSeconds, renew_seconds: cfg.renewSeconds, claim_limit: cfg.claimLimit,
    };
  }

  /**
   * Lease the oldest eligible, compatible jobs. One short transaction: the worker row lock
   * serializes this worker's capacity check, SKIP LOCKED keeps competing workers off each
   * other's rows.
   */
  async function claim(workerId: string, body: any) {
    const free = Number.isInteger(body?.free_slots) ? body.free_slots : 1;
    const max = Number.isInteger(body?.max) ? body.max : cfg.claimLimit;
    const r = await sql.begin(async (tx) => {
      const [w] = await tx`select * from workers where id = ${workerId} for update`;
      await tx`update workers set last_seen_at = now() where id = ${workerId}`;
      if (w.draining) return { draining: true, picked: [] as any[] };
      const [{ active }] = await tx`select count(*) as active from attempts where worker_id = ${workerId} and state = 'leased'`;
      const n = Math.max(0, Math.min(free, max, cfg.claimLimit, w.slots - active));
      if (!n || !w.presets.length) return { draining: false, picked: [] as any[] };
      const picked: any[] = [];
      // Usually one pass. A second pass only happens when a tenant's concurrency cap turned
      // candidates away, so the freed slots go to the next oldest jobs instead of idling.
      for (let pass = 0; pass < 3 && picked.length < n; pass++) {
        const cand = await tx`
          select j.id, j.tenant_id, j.attempts, j.preset, j.preset_version, j.workload_type, j.workload_version,
                 i.object_key, i.size_bytes, i.md5, t.max_running
          from jobs j join inputs i on i.id = j.input_id join tenants t on t.id = j.tenant_id
          where j.state = 'queued' and j.eligible_at <= now()
            and (j.preset || '@' || j.preset_version) in (select jsonb_array_elements_text(${tx.json(w.presets)}::jsonb))
            and (t.max_running is null
                 or (select count(*) from jobs r where r.tenant_id = j.tenant_id and r.state = 'running') < t.max_running)
          order by j.created_at, j.idx
          limit ${n - picked.length}
          for update of j skip locked`;
        if (!cand.length) break;
        // Per-tenant concurrency is exact under the tenant row lock.
        const capped = [...new Set(cand.filter((c: any) => c.max_running != null).map((c: any) => c.tenant_id as string))].sort();
        const running = new Map<string, number>();
        if (capped.length) {
          await tx`select id from tenants where id in ${tx(capped)} order by id for update`;
          for (const x of await tx`select tenant_id, count(*) as n from jobs where state = 'running' and tenant_id in ${tx(capped)} group by 1`) {
            running.set(x.tenant_id, x.n);
          }
        }
        let turnedAway = false;
        for (const c of cand) {
          if (c.max_running != null) {
            const cur = running.get(c.tenant_id) ?? 0;
            if (cur >= c.max_running) {
              turnedAway = true;
              continue;
            }
            running.set(c.tenant_id, cur + 1);
          }
          const attemptId = newId('att');
          const token = newSecret('lt');
          const [a] = await tx`insert into attempts (id, job_id, worker_id, number, token, lease_expires_at)
            values (${attemptId}, ${c.id}, ${workerId}, ${c.attempts + 1}, ${token}, now() + make_interval(secs => ${cfg.leaseSeconds}))
            returning lease_expires_at`;
          await tx`update jobs set state = 'running', attempts = attempts + 1, current_attempt_id = ${attemptId},
            started_at = coalesce(started_at, now()) where id = ${c.id}`;
          picked.push({ ...c, attemptId, token, lease_expires_at: a.lease_expires_at });
        }
        if (!turnedAway) break;
      }
      return { draining: false, picked };
    });
    const leases = [];
    for (const c of r.picked) {
      leases.push({
        attempt_id: c.attemptId, token: c.token, job_id: c.id, attempt_number: c.attempts + 1,
        lease_expires_at: c.lease_expires_at, lease_seconds: cfg.leaseSeconds, renew_seconds: cfg.renewSeconds,
        workload: { type: c.workload_type, version: c.workload_version },
        preset: { name: c.preset, version: c.preset_version },
        input: { url: await storage.presignGet(c.object_key, cfg.urlTtlSeconds), size_bytes: c.size_bytes, md5: c.md5 },
        limits: { max_runtime_seconds: cfg.maxRuntimeSeconds },
      });
    }
    return { leases, draining: r.draining };
  }

  /** Only the current, unexpired token renews. */
  async function renew(workerId: string, body: any) {
    const [w] = await sql`update workers set last_seen_at = now() where id = ${workerId} returning draining`;
    const out = [];
    for (const l of Array.isArray(body?.leases) ? body.leases.slice(0, 64) : []) {
      const progress = typeof l?.progress === 'number' ? Math.max(0, Math.min(1, l.progress)) : null;
      const [a] = await sql`update attempts set lease_expires_at = now() + make_interval(secs => ${cfg.leaseSeconds}),
          last_renewed_at = now(), progress = coalesce(${progress}, progress)
        where id = ${String(l?.attempt_id)} and token = ${String(l?.token)} and worker_id = ${workerId}
          and state = 'leased' and lease_expires_at > now()
        returning lease_expires_at`;
      if (a) {
        out.push({ attempt_id: l.attempt_id, ok: true, lease_expires_at: a.lease_expires_at });
      } else {
        const [s] = await sql`select state from attempts where id = ${String(l?.attempt_id)} and worker_id = ${workerId}`;
        out.push({ attempt_id: l?.attempt_id, ok: false, reason: s?.state === 'canceled' ? 'canceled' : 'lease_lost' });
      }
    }
    return { leases: out, draining: !!w?.draining };
  }

  /** Progress is reported independently of renewal and never extends a lease. */
  async function progress(workerId: string, body: any) {
    const p = typeof body?.progress === 'number' ? Math.max(0, Math.min(1, body.progress)) : null;
    const r = await sql`update attempts set progress = coalesce(${p}, progress), stage = coalesce(${body?.stage ? String(body.stage).slice(0, 40) : null}, stage)
      where id = ${String(body?.attempt_id)} and token = ${String(body?.token)} and worker_id = ${workerId} and state = 'leased'
      returning id`;
    return { ok: r.length > 0 };
  }

  async function ownAttempt(workerId: string, body: any) {
    const [a] = await sql`select a.*, (a.lease_expires_at > now()) as live, j.preset, j.preset_version
      from attempts a join jobs j on j.id = a.job_id where a.id = ${String(body?.attempt_id)}`;
    if (!a || a.worker_id !== workerId || !safeEqual(a.token, String(body?.token ?? ''))) {
      throw new HttpError(404, 'unknown_attempt', 'unknown attempt');
    }
    return a;
  }

  /** A write URL for this attempt's own, immutable destination and nothing else. */
  async function uploadUrl(workerId: string, body: any) {
    const a = await ownAttempt(workerId, body);
    if (a.state !== 'leased' || !a.live) throw new HttpError(409, a.state === 'canceled' ? 'canceled' : 'lease_lost', 'lease is no longer held');
    const ext = findPreset(a.preset, a.preset_version)?.ext ?? 'bin';
    const key = `attempts/${a.job_id}/${a.id}/output.${ext}`;
    await sql`update attempts set output_key = ${key}, stage = 'uploading' where id = ${a.id}`;
    return { method: 'PUT', url: await storage.presignPut(key, cfg.urlTtlSeconds), expires_in: cfg.urlTtlSeconds };
  }

  /**
   * Verify the uploaded object, then in one transaction check the lease and job state, publish
   * the winning object reference and record success. Replaying the winning completion returns
   * its recorded success; anything else cannot replace the published result.
   */
  async function complete(workerId: string, body: any) {
    const a0 = await ownAttempt(workerId, body);
    const size = Number(body?.size_bytes);
    const md5 = String(body?.md5 ?? '').toLowerCase();
    if (!a0.output_key) throw new HttpError(409, 'no_upload', 'request an upload url and upload first');
    const st = await storage.stat(a0.output_key);
    if (!st) throw new HttpError(422, 'output_missing', 'no object at the attempt destination');
    if (st.size !== size || st.md5 !== md5) {
      throw new HttpError(422, 'output_mismatch', 'uploaded object does not match the reported size and md5');
    }
    const res = await sql.begin(async (tx) => {
      const [j] = await tx`select * from jobs where id = ${a0.job_id} for update`;
      const [a] = await tx`select *, (lease_expires_at > now()) as live from attempts where id = ${a0.id} for update`;
      if (j.state === 'succeeded' && j.result_attempt_id === a.id) {
        if (j.output_md5 === md5 && j.output_size === size) return { ok: true as const, replayed: true };
        return { err: new HttpError(409, 'conflicting_completion', 'a different result is already recorded for this attempt') };
      }
      if (j.state === 'running' && j.current_attempt_id === a.id && a.state === 'leased' && a.live) {
        const t = body?.timings && typeof body.timings === 'object' ? body.timings : {};
        await tx`update attempts set state = 'succeeded', finished_at = now(), progress = 1, stage = 'done',
            timings = ${tx.json(t)}, bytes_in = ${Number(body?.bytes_in) || null}, bytes_out = ${size}
          where id = ${a.id}`;
        await tx`update jobs set state = 'succeeded', finished_at = now(), result_attempt_id = ${a.id},
            output_key = ${a.output_key}, output_size = ${size}, output_md5 = ${md5},
            output_meta = ${tx.json(body?.media && typeof body.media === 'object' ? body.media : {})},
            output_expires_at = now() + make_interval(days => ${cfg.retentionDays}), error_code = null, error_message = null
          where id = ${j.id}`;
        return { ok: true as const, replayed: false };
      }
      // Stale or superseded: recorded, never published.
      await bump(tx, 'stale_completions');
      if (a.state === 'leased') {
        const superseded = j.state === 'succeeded' || j.current_attempt_id !== a.id;
        await tx`update attempts set state = ${superseded ? 'superseded' : 'expired'}, finished_at = now(),
          error_code = 'lease_lost' where id = ${a.id}`;
        if (!superseded && j.state === 'running') await requeueAfterLeaseLoss(tx, j);
      }
      const code = j.state === 'canceled' || a.state === 'canceled' ? 'canceled' : 'lease_lost';
      return { err: new HttpError(409, code, code === 'canceled' ? 'the job was canceled' : 'this attempt no longer holds the lease') };
    });
    if ('err' in res) throw res.err;
    if (!res.replayed) await storage.seal(a0.output_key).catch(() => {});
    return { ok: true, replayed: res.replayed, job_id: a0.job_id, state: 'succeeded' };
  }

  async function fail(workerId: string, body: any) {
    const a0 = await ownAttempt(workerId, body);
    const code = String(body?.code ?? 'worker_error').replace(/[^a-z0-9_]/gi, '_').slice(0, 60);
    const message = scrub(body?.message, 1000);
    const res = await sql.begin(async (tx) => {
      const [j] = await tx`select * from jobs where id = ${a0.job_id} for update`;
      const [a] = await tx`select *, (lease_expires_at > now()) as live from attempts where id = ${a0.id} for update`;
      if (a.state === 'failed') return { state: j.state, replayed: true };
      if (!(j.state === 'running' && j.current_attempt_id === a.id && a.state === 'leased' && a.live)) {
        return { err: new HttpError(409, a.state === 'canceled' ? 'canceled' : 'lease_lost', 'this attempt no longer holds the lease') };
      }
      await tx`update attempts set state = 'failed', finished_at = now(), error_code = ${code}, error_message = ${message},
        timings = ${tx.json(body?.timings && typeof body.timings === 'object' ? body.timings : {})} where id = ${a.id}`;
      const permanent = PERMANENT_ERRORS.has(code);
      if (permanent || j.attempts >= j.max_attempts) {
        await tx`update jobs set state = 'failed', finished_at = now(), error_code = ${code}, error_message = ${message} where id = ${j.id}`;
        return { state: 'failed', replayed: false };
      }
      // Jittered exponential backoff; the job shows as queued with its next eligible time.
      const delay = cfg.backoffBaseSeconds * 2 ** (j.attempts - 1) * (0.5 + Math.random());
      await tx`update jobs set state = 'queued', eligible_at = now() + make_interval(secs => ${delay}),
        error_code = ${code}, error_message = ${message} where id = ${j.id}`;
      return { state: 'queued', replayed: false };
    });
    if ('err' in res) throw res.err;
    return { ok: true, job_id: a0.job_id, state: res.state };
  }

  async function setDraining(workerId: string, draining: boolean) {
    await sql`update workers set draining = ${draining}, last_seen_at = now() where id = ${workerId}`;
    return { draining };
  }

  // -------------------------------------------------------------- recovery

  /** Lease loss counts against the attempt budget; otherwise the job is eligible again at once. */
  async function requeueAfterLeaseLoss(tx: any, j: any) {
    if (j.attempts >= j.max_attempts) {
      await tx`update jobs set state = 'failed', finished_at = now(), error_code = 'lease_lost',
        error_message = 'the worker stopped renewing its lease and the attempt budget is spent' where id = ${j.id}`;
    } else {
      await tx`update jobs set state = 'queued', eligible_at = now(), error_code = 'lease_lost',
        error_message = 'the worker stopped renewing its lease; retrying on another worker' where id = ${j.id}`;
    }
  }

  /** Runs on startup and on a timer, whether or not any worker is polling. */
  async function reapExpired(): Promise<number> {
    const rows = await sql`select id, job_id from attempts where state = 'leased' and lease_expires_at < now()
      order by lease_expires_at limit 500`;
    let n = 0;
    for (const r of rows) {
      n += await sql.begin(async (tx) => {
        const [j] = await tx`select * from jobs where id = ${r.job_id} for update`;
        const [a] = await tx`select * from attempts where id = ${r.id} and state = 'leased' and lease_expires_at < now() for update`;
        if (!a) return 0;
        await tx`update attempts set state = 'expired', finished_at = now(), error_code = 'lease_lost',
          error_message = 'lease expired without renewal' where id = ${a.id}`;
        await bump(tx, 'lease_expirations');
        if (j.state === 'running' && j.current_attempt_id === a.id) await requeueAfterLeaseLoss(tx, j);
        return 1;
      });
    }
    return n;
  }

  /**
   * Delete attempt objects that lost (after a grace period covering in-flight uploads and
   * finalization), results past retention, and inputs nothing can use any more. The published
   * object of a succeeded job is never a candidate before its retention expiry.
   */
  async function gc() {
    const out = { attempts: 0, results: 0, inputs: 0 };
    for (const a of await sql`select a.id, a.output_key from attempts a
        where a.output_key is not null and a.output_gc_at is null and a.state <> 'succeeded' and a.state <> 'leased'
          and a.finished_at < now() - make_interval(secs => ${cfg.gcGraceSeconds}) limit 500`) {
      await storage.delete(a.output_key);
      await sql`update attempts set output_gc_at = now() where id = ${a.id}`;
      out.attempts++;
    }
    for (const j of await sql`select id, output_key from jobs where state = 'succeeded' and output_deleted_at is null
        and output_expires_at < now() limit 500`) {
      await storage.delete(j.output_key);
      await sql`update jobs set output_deleted_at = now() where id = ${j.id}`;
      out.results++;
    }
    for (const i of await sql`select i.id, i.object_key from inputs i
        where i.status <> 'deleted'
          and ((i.status = 'pending' and i.created_at < now() - interval '1 day')
            or (i.created_at < now() - make_interval(days => ${cfg.retentionDays})
                and not exists (select 1 from jobs j where j.input_id = i.id and j.state in ('queued', 'running'))))
        limit 500`) {
      await storage.delete(i.object_key);
      await sql`update inputs set status = 'deleted' where id = ${i.id}`;
      out.inputs++;
    }
    return out;
  }

  // ----------------------------------------------------------------- admin

  async function createTenant(body: any) {
    const name = String(body?.name ?? '').trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9 ._-]{1,60}$/.test(name)) throw new HttpError(422, 'bad_name', 'tenant name: 2 to 61 letters, digits, space . _ -');
    const id = newId('ten');
    try {
      await sql`insert into tenants (id, name, max_running, max_open) values (${id}, ${name},
        ${body?.max_running == null ? null : Number(body.max_running)}, ${body?.max_open == null ? null : Number(body.max_open)})`;
    } catch (e: any) {
      if (e?.code === '23505') throw new HttpError(409, 'tenant_exists', 'a tenant with this name exists');
      throw e;
    }
    return { tenant_id: id, name, ...(await createKey({ tenant_id: id, label: body?.label ?? 'initial' })) };
  }

  async function updateTenant(id: string, body: any) {
    const [t] = await sql`update tenants set
        max_running = ${body?.max_running === undefined ? sql`max_running` : body.max_running == null ? null : Number(body.max_running)},
        max_open = ${body?.max_open === undefined ? sql`max_open` : body.max_open == null ? null : Number(body.max_open)}
      where id = ${id} returning *`;
    if (!t) throw new HttpError(404, 'tenant_not_found', 'tenant not found');
    return t;
  }

  async function createKey(body: any) {
    const role = body?.role === 'operator' ? 'operator' : 'tenant';
    const tenantId = role === 'tenant' ? String(body?.tenant_id ?? '') : null;
    if (role === 'tenant') {
      const [t] = await sql`select id from tenants where id = ${tenantId}`;
      if (!t) throw new HttpError(404, 'tenant_not_found', 'tenant not found');
    }
    const key = newSecret('c0q');
    const id = newId('key');
    await sql`insert into api_keys (id, tenant_id, role, key_hash, label)
      values (${id}, ${tenantId}, ${role}, ${sha256(key)}, ${body?.label ? String(body.label).slice(0, 100) : null})`;
    return { key_id: id, role, api_key: key };
  }

  /** Creating the identity is the operator's approval of that machine. */
  async function createWorker(body: any) {
    const name = String(body?.name ?? '').trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{1,60}$/.test(name)) throw new HttpError(422, 'bad_name', 'worker name: 2 to 61 letters, digits . _ -');
    const ceiling = Number.isInteger(body?.slots_ceiling) && body.slots_ceiling > 0 ? body.slots_ceiling : 1;
    const token = newSecret('c0w');
    const id = newId('wrk');
    try {
      await sql`insert into workers (id, name, token_hash, slots_ceiling) values (${id}, ${name}, ${sha256(token)}, ${ceiling})`;
    } catch (e: any) {
      if (e?.code === '23505') throw new HttpError(409, 'worker_exists', 'a worker with this name exists');
      throw e;
    }
    return { worker_id: id, name, slots_ceiling: ceiling, worker_token: token };
  }

  async function updateWorker(id: string, body: any) {
    const [w] = await sql`select * from workers where id = ${id} or name = ${id}`;
    if (!w) throw new HttpError(404, 'worker_not_found', 'worker not found');
    const ceiling = Number.isInteger(body?.slots_ceiling) && body.slots_ceiling > 0 ? body.slots_ceiling : w.slots_ceiling;
    const status = body?.status === 'revoked' || body?.status === 'approved' ? body.status : w.status;
    const draining = typeof body?.draining === 'boolean' ? body.draining : w.draining;
    await sql`update workers set slots_ceiling = ${ceiling}, slots = least(slots, ${ceiling}), status = ${status}, draining = ${draining}
      where id = ${w.id}`;
    return (await listWorkers()).find((x) => x.id === w.id);
  }

  async function listWorkers() {
    const rows = await sql`
      select w.id, w.name, w.status, w.draining, w.slots, w.slots_ceiling, w.presets, w.protocol, w.hardware,
        w.enrolled_at, w.last_seen_at,
        coalesce(w.last_seen_at > now() - make_interval(secs => ${cfg.workerOnlineSeconds}), false) as online,
        (select count(*) from attempts a where a.worker_id = w.id and a.state = 'leased') as active
      from workers w order by w.name`;
    return rows.map((w) => ({ ...w }));
  }

  /** What a service operator needs to explain a stalled group. */
  async function overview() {
    const workers = await listWorkers();
    const up = workers.filter((w) => w.online && w.status === 'approved' && !w.draining);
    const ready = await sql`
      select preset || '@' || preset_version as preset,
        count(*) filter (where eligible_at <= now()) as ready, count(*) filter (where eligible_at > now()) as delayed,
        coalesce(extract(epoch from (now() - min(created_at) filter (where eligible_at <= now()))), 0)::float8 as oldest_ready_age_seconds
      from jobs where state = 'queued' group by 1 order by 1`;
    const states = await sql`select state, count(*) as n from jobs group by 1`;
    const [exp] = await sql`select count(*) filter (where finished_at > now() - interval '1 hour') as h1,
        count(*) filter (where finished_at > now() - interval '24 hours') as h24, count(*) as total
      from attempts where state = 'expired'`;
    const reasons = await sql`select coalesce(error_code, 'unknown') as code, count(*) as n from attempts
      where state in ('failed', 'expired') and finished_at > now() - interval '24 hours' group by 1 order by 2 desc`;
    const counters = Object.fromEntries((await sql`select name, value from counters`).map((c) => [c.name, c.value]));
    const [bytes] = await sql`select coalesce(sum(bytes_in), 0)::float8 as bytes_in, coalesce(sum(bytes_out), 0)::float8 as bytes_out from attempts`;
    // Queue delay kept apart from download, CPU and upload time.
    const [t] = await sql`
      select count(*) as n,
        avg(extract(epoch from (a.claimed_at - j.created_at)))::float8 as queue_delay_s,
        (percentile_cont(0.95) within group (order by extract(epoch from (a.claimed_at - j.created_at))))::float8 as queue_delay_p95_s,
        avg((a.timings->>'download_ms')::float8) as download_ms, avg((a.timings->>'exec_ms')::float8) as exec_ms,
        avg((a.timings->>'upload_ms')::float8) as upload_ms,
        avg(extract(epoch from (a.finished_at - a.claimed_at)))::float8 as claim_to_commit_s
      from attempts a join jobs j on j.id = a.job_id
      where a.state = 'succeeded' and a.finished_at > now() - interval '24 hours'`;
    return {
      jobs: Object.fromEntries(states.map((s) => [s.state, s.n])),
      queue: ready.map((r) => ({
        ...r, oldest_ready_age_seconds: Math.round(r.oldest_ready_age_seconds),
        compatible_workers_online: up.filter((w) => w.presets.includes(r.preset) && w.slots > 0).length,
      })),
      slots: { active: workers.reduce((s, w) => s + w.active, 0), capacity: up.reduce((s, w) => s + w.slots, 0) },
      workers,
      lease_expirations: { last_hour: exp.h1, last_24h: exp.h24, total: exp.total },
      stale_completions: counters.stale_completions ?? 0,
      retry_reasons_24h: Object.fromEntries(reasons.map((r) => [r.code, r.n])),
      bytes_transferred: bytes,
      succeeded_24h: t,
    };
  }

  // ------------------------------------------------------------------ auth

  async function authenticate(token: string): Promise<{ principal?: Principal; workerId?: string } | null> {
    if (!token) return null;
    if (cfg.adminKey && safeEqual(token, cfg.adminKey)) return { principal: { role: 'operator' } };
    if (token.startsWith('c0w_')) {
      const [w] = await sql`select id, status from workers where token_hash = ${sha256(token)}`;
      return w && w.status === 'approved' ? { workerId: w.id } : null;
    }
    const [k] = await sql`select role, tenant_id from api_keys where key_hash = ${sha256(token)} and revoked_at is null`;
    if (!k) return null;
    return { principal: k.role === 'operator' ? { role: 'operator' } : { role: 'tenant', tenantId: k.tenant_id } };
  }

  return {
    createInput, getInput, finalizeInput, submitGroup, getJob, getGroup, listGroups, listAttempts, resultUrl,
    cancelJob, cancelGroup, rerun, enroll, claim, renew, progress, uploadUrl, complete, fail, setDraining,
    reapExpired, gc, createTenant, updateTenant, createKey, createWorker, updateWorker, listWorkers, overview, authenticate,
  };
}
