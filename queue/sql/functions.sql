-- c0mpute queue: every queue operation as one database function.
--
-- The coordinator calls `select c0q_<op>($1::text::jsonb)`: one statement, one transaction. That
-- keeps row locks, SKIP LOCKED claims and all-or-nothing writes when the database is reached
-- over an HTTP API that takes a single statement per request (c0mpute db), and it makes the
-- coordinator stateless. Expected failures come back as {"error": {status, code, message}}
-- instead of exceptions, so counters written alongside them are kept.
--
-- This file is re-applied whenever it changes: only `create or replace` belongs here.

create or replace function c0q_err(status int, code text, message text, details jsonb default null)
returns jsonb language sql immutable as $$
  select jsonb_build_object('error', jsonb_strip_nulls(jsonb_build_object(
    'status', status, 'code', code, 'message', message, 'details', details)))
$$;

create or replace function c0q_id(prefix text) returns text language sql volatile as $$
  select prefix || '_' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 24)
$$;

create or replace function c0q_bump(counter text) returns void language sql volatile as $$
  insert into counters (name, value) values (counter, 1)
  on conflict (name) do update set value = counters.value + 1
$$;

-- ------------------------------------------------------------------- auth

create or replace function c0q_auth(a jsonb) returns jsonb language sql stable as $$
  select coalesce(
    (select jsonb_build_object('worker_id', id) from workers where token_hash = a->>'hash' and status = 'approved'),
    -- A tenant's keys stop working while its account is not approved (suspended by an operator).
    (select jsonb_build_object('role', k.role, 'tenant_id', k.tenant_id)
       from api_keys k left join tenants t on t.id = k.tenant_id
      where k.key_hash = a->>'hash' and k.revoked_at is null and (k.role = 'operator' or t.approved_at is not null)),
    'null'::jsonb)
$$;

-- Sign in with c0mpute. An operator account (the coordinator's allowlist of c0mpute user ids)
-- gets a session and nothing else. Anyone else gets a tenant bound to their c0mpute user id,
-- created unapproved the first time, plus a session. Expired sessions are swept here.
create or replace function c0q_signin(a jsonb) returns jsonb language plpgsql volatile as $$
declare t tenants;
begin
  delete from sessions where expires_at < now();
  if not coalesce((a->>'operator')::boolean, false) then
    insert into tenants (id, name, c0mpute_sub, c0mpute_name)
    values (a->>'tenant_id', a->>'tenant_name', a->>'sub', a->>'name')
    on conflict (c0mpute_sub) do update set c0mpute_name = excluded.c0mpute_name
    returning * into t;
  end if;
  insert into sessions (id, token_hash, sub, name, expires_at)
  values (a->>'id', a->>'hash', a->>'sub', a->>'name', now() + make_interval(secs => (a->>'ttl_secs')::int));
  return jsonb_build_object('tenant_id', t.id, 'approved', t.approved_at is not null);
end $$;

-- Who a session cookie is. The role is worked out on every call, so approving an account or
-- taking someone off the operator list takes effect at once, without a new sign-in.
create or replace function c0q_session(a jsonb) returns jsonb language sql stable as $$
  select coalesce((
    select jsonb_build_object('sub', s.sub, 'name', s.name, 'tenant_id', t.id, 'approved', t.approved_at is not null)
    from sessions s left join tenants t on t.c0mpute_sub = s.sub
    where s.token_hash = a->>'hash' and s.expires_at > now()), 'null'::jsonb)
$$;

create or replace function c0q_signout(a jsonb) returns jsonb language sql volatile as $$
  with d as (delete from sessions where token_hash = a->>'hash' returning 1)
  select jsonb_build_object('ended', (select count(*) from d))
$$;

-- ----------------------------------------------------------------- inputs

create or replace function c0q_create_input(a jsonb) returns jsonb language sql volatile as $$
  insert into inputs (id, tenant_id, object_key, filename, content_type, size_bytes, md5, sha256)
  values (a->>'id', a->>'tenant_id', a->>'object_key', a->>'filename', a->>'content_type',
          (a->>'size_bytes')::bigint, a->>'md5', a->>'sha256')
  returning jsonb_build_object('id', id)
$$;

create or replace function c0q_get_input(a jsonb) returns jsonb language sql stable as $$
  select coalesce((select to_jsonb(i) from inputs i where i.id = a->>'id'), 'null'::jsonb)
$$;

create or replace function c0q_finalize_input(a jsonb) returns jsonb language sql volatile as $$
  with u as (
    update inputs set status = 'ready', finalized_at = now() where id = a->>'id' and status = 'pending' returning 1)
  select to_jsonb(i) || jsonb_build_object('status', case when exists (select 1 from u) then 'ready' else i.status end,
                                           'finalized_at', coalesce(i.finalized_at, now()))
  from inputs i where i.id = a->>'id'
$$;

-- ------------------------------------------------------------- submission

-- Up to 100 input/preset pairs, all or nothing. Preset checks arrive from the coordinator as
-- preset_errors; input ownership and readiness are checked here. Replay first: the same tenant,
-- key and body return the original group even if its inputs have since expired.
create or replace function c0q_submit(a jsonb) returns jsonb language plpgsql volatile as $$
declare
  tenant text := a->>'tenant_id';
  idem text := a->>'idem_key';
  ex record;
  errs jsonb;
  open_jobs int;
  quota int;
  n int := jsonb_array_length(a->'jobs');
begin
  if idem is not null then
    select body_hash, group_id into ex from submission_keys where tenant_id = tenant and idem_key = idem;
    if found then
      if ex.body_hash <> a->>'body_hash' then
        return c0q_err(409, 'idempotency_conflict', 'this idempotency key was used with a different body');
      end if;
      return jsonb_build_object('group_id', ex.group_id, 'replayed', true);
    end if;
  end if;

  select jsonb_agg(e order by (e->>'index')::int, (e->>'ord')::int) into errs from (
    select x || jsonb_build_object('ord', 0) as e from jsonb_array_elements(coalesce(a->'preset_errors', '[]'::jsonb)) x
    union all
    select jsonb_build_object('index', (j->>'idx')::int, 'ord', 1,
        'code', case when i.id is null or i.status = 'deleted' then 'input_not_found' else 'input_not_ready' end,
        'message', case when i.id is null or i.status = 'deleted' then 'no input ' || (j->>'input_id')
                        else 'input ' || (j->>'input_id') || ' has not been finalized' end)
    from jsonb_array_elements(a->'jobs') j
    left join inputs i on i.id = j->>'input_id' and i.tenant_id = tenant
    where i.id is null or i.status <> 'ready') q;
  if errs is not null then
    return c0q_err(422, 'invalid_jobs', 'fix the listed entries and submit again',
      jsonb_build_object('errors', (select jsonb_agg(e - 'ord') from jsonb_array_elements(errs) e)));
  end if;

  if idem is not null then
    -- Waits for a concurrent first submission of the same key, then sees its row.
    insert into submission_keys (tenant_id, idem_key, body_hash, group_id)
    values (tenant, idem, a->>'body_hash', a->>'group_id') on conflict do nothing;
    if not found then
      select body_hash, group_id into ex from submission_keys where tenant_id = tenant and idem_key = idem;
      if ex.body_hash <> a->>'body_hash' then
        return c0q_err(409, 'idempotency_conflict', 'this idempotency key was used with a different body');
      end if;
      return jsonb_build_object('group_id', ex.group_id, 'replayed', true);
    end if;
  end if;

  select coalesce(max_open, (a->>'max_open_default')::int) into quota from tenants where id = tenant for update;
  select count(*) into open_jobs from jobs where tenant_id = tenant and state in ('queued', 'running');
  if open_jobs + n > quota then
    -- Raise so the submission key written above is rolled back with everything else.
    raise exception using errcode = 'C0Q29', message = format('%s jobs open; this submission would exceed the quota of %s', open_jobs, quota);
  end if;

  insert into groups (id, tenant_id, name, job_count) values (a->>'group_id', tenant, a->>'name', n);
  insert into jobs (id, tenant_id, group_id, idx, input_id, workload_type, workload_version, preset, preset_version, max_attempts)
  select c0q_id('job'), tenant, a->>'group_id', (j->>'idx')::int, j->>'input_id', a->>'workload_type',
         (a->>'workload_version')::int, j->>'preset', (j->>'preset_version')::int, (a->>'max_attempts')::int
  from jsonb_array_elements(a->'jobs') j;
  return jsonb_build_object('group_id', a->>'group_id', 'replayed', false);
exception when sqlstate 'C0Q29' then
  return c0q_err(429, 'quota_exceeded', sqlerrm);
end $$;

-- ------------------------------------------------------------------ views

create or replace function c0q_online_presets(online_secs float8) returns jsonb language sql stable as $$
  select coalesce(jsonb_agg(distinct p), '[]'::jsonb)
  from workers w, jsonb_array_elements_text(w.presets) p
  where w.status = 'approved' and not w.draining and w.slots > 0
    and w.last_seen_at > now() - make_interval(secs => online_secs)
$$;

-- One job (job_id) or every job of a group (group_id), with what a view needs.
create or replace function c0q_view(a jsonb) returns jsonb language sql stable as $$
  select jsonb_build_object(
    'group', (select to_jsonb(g) from groups g where g.id = a->>'group_id'),
    'online', c0q_online_presets((a->>'online_secs')::float8),
    'rows', coalesce((
      select jsonb_agg(to_jsonb(j) || jsonb_build_object(
          'filename', i.filename, 'progress', t.progress, 'stage', t.stage, 'worker_id', t.worker_id,
          'delayed', (j.state = 'queued' and j.eligible_at > now()),
          'age_seconds', extract(epoch from (now() - j.created_at))::float8,
          'rerun_job_id', (select r.id from jobs r where r.rerun_of = j.id order by r.created_at desc limit 1))
        order by j.created_at, j.idx)
      from jobs j join inputs i on i.id = j.input_id
      left join attempts t on t.id = j.current_attempt_id and t.state = 'leased'
      where (a->>'job_id' is not null and j.id = a->>'job_id')
         or (a->>'group_id' is not null and j.group_id = a->>'group_id')), '[]'::jsonb))
$$;

create or replace function c0q_list_groups(a jsonb) returns jsonb language sql stable as $$
  select coalesce(jsonb_agg(to_jsonb(x) order by x.created_at desc), '[]'::jsonb) from (
    select g.id, g.name, g.created_at, g.job_count, g.rerun_of, g.tenant_id,
      count(*) filter (where j.state = 'queued') as queued, count(*) filter (where j.state = 'running') as running,
      count(*) filter (where j.state = 'succeeded') as succeeded, count(*) filter (where j.state = 'failed') as failed,
      count(*) filter (where j.state = 'canceled') as canceled,
      coalesce(extract(epoch from (now() - min(j.created_at) filter (where j.state = 'queued'))), 0)::float8 as oldest
    from groups g join jobs j on j.group_id = g.id
    where a->>'tenant_id' is null or g.tenant_id = a->>'tenant_id'
    group by g.id order by g.created_at desc limit (a->>'limit')::int) x
$$;

create or replace function c0q_attempts(a jsonb) returns jsonb language sql stable as $$
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', id, 'number', number, 'worker_id', worker_id, 'state', state, 'claimed_at', claimed_at,
      'last_renewed_at', last_renewed_at, 'lease_expires_at', lease_expires_at, 'finished_at', finished_at,
      'progress', progress, 'stage', stage, 'error_code', error_code, 'error_message', error_message,
      'timings', timings, 'bytes_in', bytes_in, 'bytes_out', bytes_out) order by number), '[]'::jsonb)
  from attempts where job_id = a->>'job_id'
$$;

create or replace function c0q_job_raw(a jsonb) returns jsonb language sql stable as $$
  select coalesce((select to_jsonb(j) || jsonb_build_object('filename', i.filename)
                   from jobs j join inputs i on i.id = j.input_id where j.id = a->>'job_id'), 'null'::jsonb)
$$;

-- ----------------------------------------------------------------- cancel

-- Ends queued or running jobs and revokes their leases. A job whose completion already
-- committed keeps its recorded state.
create or replace function c0q_cancel(a jsonb) returns jsonb language plpgsql volatile as $$
declare ids text[];
begin
  select array_agg(id) into ids from (
    select id from jobs
    where ((a->>'job_id' is not null and id = a->>'job_id') or (a->>'group_id' is not null and group_id = a->>'group_id'))
      and state in ('queued', 'running')
    order by id for update) q;
  if ids is null then return jsonb_build_object('canceled', 0); end if;
  update jobs set state = 'canceled', finished_at = now() where id = any(ids);
  update attempts set state = 'canceled', finished_at = now() where job_id = any(ids) and state = 'leased';
  return jsonb_build_object('canceled', array_length(ids, 1));
end $$;

-- ------------------------------------------------------------------ rerun

create or replace function c0q_rerun(a jsonb) returns jsonb language plpgsql volatile as $$
declare
  g groups;
  only_ids jsonb := nullif(a->'job_ids', 'null'::jsonb);
  src jsonb;
  picked int;
  gone jsonb;
begin
  select * into g from groups where id = a->>'group_id';
  select coalesce(jsonb_agg(to_jsonb(x) order by x.idx), '[]'::jsonb) into src from (
    select j.id, j.idx, j.input_id, j.workload_type, j.workload_version, j.preset, j.preset_version, i.status as input_status
    from jobs j join inputs i on i.id = j.input_id
    where j.group_id = g.id and j.state in ('failed', 'canceled')
      and (only_ids is null or j.id in (select jsonb_array_elements_text(only_ids)))) x;
  picked := jsonb_array_length(src);
  if only_ids is not null and picked <> jsonb_array_length(only_ids) then
    return c0q_err(422, 'not_rerunnable', 'only failed or canceled jobs of this group can be rerun');
  end if;
  if picked = 0 then return c0q_err(422, 'nothing_to_rerun', 'no failed or canceled jobs in this group'); end if;
  select jsonb_agg(e->>'id') into gone from jsonb_array_elements(src) e where e->>'input_status' <> 'ready';
  if gone is not null then
    return c0q_err(422, 'input_expired', 'some inputs passed their retention period', jsonb_build_object('job_ids', gone));
  end if;
  insert into groups (id, tenant_id, name, job_count, rerun_of)
  values (a->>'new_group_id', g.tenant_id, case when g.name is null then 'rerun' else g.name || ' (rerun)' end, picked, g.id);
  insert into jobs (id, tenant_id, group_id, idx, input_id, workload_type, workload_version, preset, preset_version, max_attempts, rerun_of)
  select c0q_id('job'), g.tenant_id, a->>'new_group_id', (e.ord - 1)::int, e.v->>'input_id', e.v->>'workload_type',
         (e.v->>'workload_version')::int, e.v->>'preset', (e.v->>'preset_version')::int, (a->>'max_attempts')::int, e.v->>'id'
  from jsonb_array_elements(src) with ordinality as e(v, ord);
  return jsonb_build_object('group_id', a->>'new_group_id');
end $$;

-- -------------------------------------------------------- worker protocol

create or replace function c0q_enroll(a jsonb) returns jsonb language sql volatile as $$
  update workers set protocol = (a->>'protocol')::int, presets = a->'presets',
      slots = least(slots_ceiling, (a->>'slots')::int), hardware = coalesce(a->'hardware', '{}'::jsonb),
      draining = false, enrolled_at = now(), last_seen_at = now()
  where id = a->>'worker_id'
  returning jsonb_build_object('id', id, 'name', name, 'slots', slots, 'slots_ceiling', slots_ceiling)
$$;

-- Lease the oldest eligible, compatible jobs. The worker row lock serializes this worker's
-- capacity check; SKIP LOCKED keeps competing workers off each other's rows.
create or replace function c0q_claim(a jsonb) returns jsonb language plpgsql volatile as $$
declare
  w workers;
  active int;
  n int;
  cands jsonb;
  c jsonb;
  cur int;
  turned boolean;
  att text;
  tok text;
  exp timestamptz;
  picked jsonb := '[]'::jsonb;
  pass int := 0;
begin
  select * into w from workers where id = a->>'worker_id' for update;
  update workers set last_seen_at = now() where id = w.id;
  if w.draining then return jsonb_build_object('draining', true, 'leases', picked); end if;
  select count(*) into active from attempts where worker_id = w.id and state = 'leased';
  n := greatest(0, least((a->>'free')::int, (a->>'max')::int, (a->>'claim_limit')::int, w.slots - active));
  if n = 0 or jsonb_array_length(w.presets) = 0 then return jsonb_build_object('draining', false, 'leases', picked); end if;

  -- Usually one pass. Another pass only when a tenant's concurrency cap turned candidates
  -- away, so the freed slots go to the next oldest jobs instead of idling.
  while pass < 3 and jsonb_array_length(picked) < n loop
    pass := pass + 1;
    turned := false;
    select coalesce(jsonb_agg(to_jsonb(x) order by x.created_at, x.idx), '[]'::jsonb) into cands from (
      select j.id, j.tenant_id, j.attempts, j.preset, j.preset_version, j.workload_type, j.workload_version,
             j.created_at, j.idx, i.object_key, i.size_bytes, i.md5, t.max_running
      from jobs j join inputs i on i.id = j.input_id join tenants t on t.id = j.tenant_id
      where j.state = 'queued' and j.eligible_at <= now()
        and (j.preset || '@' || j.preset_version) in (select jsonb_array_elements_text(w.presets))
        and (t.max_running is null
             or (select count(*) from jobs r where r.tenant_id = j.tenant_id and r.state = 'running') < t.max_running)
      order by j.created_at, j.idx
      limit n - jsonb_array_length(picked)
      for update of j skip locked) x;
    exit when jsonb_array_length(cands) = 0;
    -- Per-tenant concurrency is exact under the tenant row lock (taken in id order).
    perform 1 from tenants
      where id in (select e->>'tenant_id' from jsonb_array_elements(cands) e where e->'max_running' <> 'null'::jsonb)
      order by id for update;
    for c in select e from jsonb_array_elements(cands) e loop
      if c->'max_running' <> 'null'::jsonb then
        select count(*) into cur from jobs where tenant_id = c->>'tenant_id' and state = 'running';
        if cur >= (c->>'max_running')::int then
          turned := true;
          continue;
        end if;
      end if;
      att := c0q_id('att');
      tok := 'lt_' || replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
      insert into attempts (id, job_id, worker_id, number, token, lease_expires_at)
      values (att, c->>'id', w.id, (c->>'attempts')::int + 1, tok, now() + make_interval(secs => (a->>'lease_secs')::float8))
      returning lease_expires_at into exp;
      update jobs set state = 'running', attempts = attempts + 1, current_attempt_id = att,
        started_at = coalesce(started_at, now()) where id = c->>'id';
      picked := picked || jsonb_build_array(c || jsonb_build_object(
        'attempt_id', att, 'token', tok, 'attempt_number', (c->>'attempts')::int + 1, 'lease_expires_at', exp));
    end loop;
    exit when not turned;
  end loop;
  return jsonb_build_object('draining', false, 'leases', picked);
end $$;

-- Only the current, unexpired token renews.
create or replace function c0q_renew(a jsonb) returns jsonb language plpgsql volatile as $$
declare
  l jsonb;
  exp timestamptz;
  st text;
  res jsonb := '[]'::jsonb;
  dr boolean;
begin
  update workers set last_seen_at = now() where id = a->>'worker_id' returning draining into dr;
  for l in select e from jsonb_array_elements(coalesce(a->'leases', '[]'::jsonb)) e loop
    update attempts set lease_expires_at = now() + make_interval(secs => (a->>'lease_secs')::float8),
        last_renewed_at = now(), progress = coalesce((l->>'progress')::real, progress)
    where id = l->>'attempt_id' and token = l->>'token' and worker_id = a->>'worker_id'
      and state = 'leased' and lease_expires_at > now()
    returning lease_expires_at into exp;
    if found then
      res := res || jsonb_build_array(jsonb_build_object('attempt_id', l->>'attempt_id', 'ok', true, 'lease_expires_at', exp));
    else
      select state into st from attempts where id = l->>'attempt_id' and worker_id = a->>'worker_id';
      res := res || jsonb_build_array(jsonb_build_object('attempt_id', l->>'attempt_id', 'ok', false,
        'reason', case when st = 'canceled' then 'canceled' else 'lease_lost' end));
    end if;
  end loop;
  return jsonb_build_object('leases', res, 'draining', coalesce(dr, false));
end $$;

-- Progress is reported independently of renewal and never extends a lease.
create or replace function c0q_progress(a jsonb) returns jsonb language sql volatile as $$
  with u as (
    update attempts set progress = coalesce((a->>'progress')::real, progress), stage = coalesce(a->>'stage', stage)
    where id = a->>'attempt_id' and token = a->>'token' and worker_id = a->>'worker_id' and state = 'leased'
    returning 1)
  select jsonb_build_object('ok', exists (select 1 from u))
$$;

create or replace function c0q_attempt(a jsonb) returns jsonb language sql stable as $$
  select coalesce((
    select jsonb_build_object('id', t.id, 'job_id', t.job_id, 'state', t.state, 'output_key', t.output_key,
      'live', t.lease_expires_at > now(), 'preset', j.preset, 'preset_version', j.preset_version)
    from attempts t join jobs j on j.id = t.job_id
    where t.id = a->>'attempt_id' and t.worker_id = a->>'worker_id' and t.token = a->>'token'), 'null'::jsonb)
$$;

create or replace function c0q_set_output_key(a jsonb) returns jsonb language sql volatile as $$
  with u as (
    update attempts set output_key = a->>'key', stage = 'uploading'
    where id = a->>'attempt_id' and state = 'leased' and lease_expires_at > now() returning 1)
  select jsonb_build_object('ok', exists (select 1 from u))
$$;

-- Lease loss counts against the attempt budget; otherwise the job is eligible again at once.
create or replace function c0q_requeue(jid text, tried int, budget int) returns void language plpgsql volatile as $$
begin
  if tried >= budget then
    update jobs set state = 'failed', finished_at = now(), error_code = 'lease_lost',
      error_message = 'the worker stopped renewing its lease and the attempt budget is spent' where id = jid;
  else
    update jobs set state = 'queued', eligible_at = now(), error_code = 'lease_lost',
      error_message = 'the worker stopped renewing its lease; retrying on another worker' where id = jid;
  end if;
end $$;

-- Called after the coordinator verified the uploaded object. Checks the lease and job state,
-- publishes the winning object reference and records success, all or nothing. Replaying the
-- winning completion returns its recorded success; nothing else can replace the result.
create or replace function c0q_complete(a jsonb) returns jsonb language plpgsql volatile as $$
declare
  j jobs;
  t attempts;
  live boolean;
  superseded boolean;
  code text;
begin
  select job_id into code from attempts where id = a->>'attempt_id';
  select * into j from jobs where id = code for update;
  select * into t from attempts where id = a->>'attempt_id' for update;
  live := t.lease_expires_at > now();
  if j.state = 'succeeded' and j.result_attempt_id = t.id then
    if j.output_md5 = a->>'md5' and j.output_size = (a->>'size_bytes')::bigint then
      return jsonb_build_object('ok', true, 'replayed', true, 'job_id', j.id);
    end if;
    return c0q_err(409, 'conflicting_completion', 'a different result is already recorded for this attempt');
  end if;
  if j.state = 'running' and j.current_attempt_id = t.id and t.state = 'leased' and live then
    update attempts set state = 'succeeded', finished_at = now(), progress = 1, stage = 'done',
      timings = coalesce(a->'timings', '{}'::jsonb), bytes_in = nullif((a->>'bytes_in')::bigint, 0),
      bytes_out = (a->>'size_bytes')::bigint where id = t.id;
    update jobs set state = 'succeeded', finished_at = now(), result_attempt_id = t.id, output_key = t.output_key,
      output_size = (a->>'size_bytes')::bigint, output_md5 = a->>'md5', output_meta = coalesce(a->'media', '{}'::jsonb),
      output_expires_at = now() + make_interval(days => (a->>'retention_days')::int), error_code = null, error_message = null
      where id = j.id;
    return jsonb_build_object('ok', true, 'replayed', false, 'job_id', j.id, 'output_key', t.output_key);
  end if;
  -- Stale or superseded: recorded, never published.
  perform c0q_bump('stale_completions');
  if t.state = 'leased' then
    superseded := j.state = 'succeeded' or j.current_attempt_id is distinct from t.id;
    update attempts set state = case when superseded then 'superseded' else 'expired' end, finished_at = now(),
      error_code = 'lease_lost' where id = t.id;
    if not superseded and j.state = 'running' then perform c0q_requeue(j.id, j.attempts, j.max_attempts); end if;
  end if;
  if j.state = 'canceled' or t.state = 'canceled' then
    return c0q_err(409, 'canceled', 'the job was canceled');
  end if;
  return c0q_err(409, 'lease_lost', 'this attempt no longer holds the lease');
end $$;

create or replace function c0q_fail(a jsonb) returns jsonb language plpgsql volatile as $$
declare
  j jobs;
  t attempts;
  jid text;
  delay float8;
begin
  select job_id into jid from attempts where id = a->>'attempt_id';
  select * into j from jobs where id = jid for update;
  select * into t from attempts where id = a->>'attempt_id' for update;
  if t.state = 'failed' then return jsonb_build_object('state', j.state, 'job_id', j.id); end if;
  if not (j.state = 'running' and j.current_attempt_id = t.id and t.state = 'leased' and t.lease_expires_at > now()) then
    return c0q_err(409, case when t.state = 'canceled' then 'canceled' else 'lease_lost' end, 'this attempt no longer holds the lease');
  end if;
  update attempts set state = 'failed', finished_at = now(), error_code = a->>'code', error_message = a->>'message',
    timings = coalesce(a->'timings', '{}'::jsonb) where id = t.id;
  if (a->>'permanent')::boolean or j.attempts >= j.max_attempts then
    update jobs set state = 'failed', finished_at = now(), error_code = a->>'code', error_message = a->>'message' where id = j.id;
    return jsonb_build_object('state', 'failed', 'job_id', j.id);
  end if;
  -- Jittered exponential backoff; the job shows as queued with its next eligible time.
  delay := (a->>'backoff_base')::float8 * power(2, j.attempts - 1) * (0.5 + random());
  update jobs set state = 'queued', eligible_at = now() + make_interval(secs => delay),
    error_code = a->>'code', error_message = a->>'message' where id = j.id;
  return jsonb_build_object('state', 'queued', 'job_id', j.id);
end $$;

create or replace function c0q_drain(a jsonb) returns jsonb language sql volatile as $$
  update workers set draining = (a->>'draining')::boolean, last_seen_at = now() where id = a->>'worker_id'
  returning jsonb_build_object('draining', draining)
$$;

-- --------------------------------------------------------------- recovery

-- Runs on startup and on a timer, whether or not any worker is polling. Safe to run from
-- several coordinators at once: each attempt is re-checked under its job's row lock.
create or replace function c0q_reap(a jsonb) returns jsonb language plpgsql volatile as $$
declare
  r record;
  j jobs;
  n int := 0;
begin
  for r in select id, job_id from attempts where state = 'leased' and lease_expires_at < now()
           order by lease_expires_at limit 500 loop
    select * into j from jobs where id = r.job_id for update;
    perform 1 from attempts where id = r.id and state = 'leased' and lease_expires_at < now() for update;
    continue when not found;
    update attempts set state = 'expired', finished_at = now(), error_code = 'lease_lost',
      error_message = 'lease expired without renewal' where id = r.id;
    perform c0q_bump('lease_expirations');
    if j.state = 'running' and j.current_attempt_id = r.id then perform c0q_requeue(j.id, j.attempts, j.max_attempts); end if;
    n := n + 1;
  end loop;
  return jsonb_build_object('expired', n);
end $$;

-- Objects that can go: losing attempt outputs after the grace period, results past retention,
-- inputs nothing can use any more. A succeeded job's published object is never listed before
-- its retention expiry.
create or replace function c0q_gc_list(a jsonb) returns jsonb language sql stable as $$
  select jsonb_build_object(
    'attempts', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'key', output_key)) from (
      select id, output_key from attempts
      where output_key is not null and output_gc_at is null and state <> 'succeeded' and state <> 'leased'
        and finished_at < now() - make_interval(secs => (a->>'grace_secs')::float8) limit 500) x), '[]'::jsonb),
    'results', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'key', output_key)) from (
      select id, output_key from jobs
      where state = 'succeeded' and output_deleted_at is null and output_expires_at < now() limit 500) x), '[]'::jsonb),
    'inputs', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'key', object_key)) from (
      select i.id, i.object_key from inputs i
      where i.status <> 'deleted'
        and ((i.status = 'pending' and i.created_at < now() - interval '1 day')
          or (i.created_at < now() - make_interval(days => (a->>'retention_days')::int)
              and not exists (select 1 from jobs j where j.input_id = i.id and j.state in ('queued', 'running'))))
      limit 500) x), '[]'::jsonb))
$$;

create or replace function c0q_gc_mark(a jsonb) returns jsonb language plpgsql volatile as $$
begin
  update attempts set output_gc_at = now() where id in (select jsonb_array_elements_text(a->'attempts'));
  update jobs set output_deleted_at = now() where id in (select jsonb_array_elements_text(a->'results'));
  update inputs set status = 'deleted' where id in (select jsonb_array_elements_text(a->'inputs'));
  return '{}'::jsonb;
end $$;

-- ------------------------------------------------------------------ admin

create or replace function c0q_create_tenant(a jsonb) returns jsonb language plpgsql volatile as $$
begin
  insert into tenants (id, name, max_running, max_open, approved_at)
  values (a->>'id', a->>'name', (a->>'max_running')::int, (a->>'max_open')::int, now());
  return jsonb_build_object('id', a->>'id');
exception when unique_violation then
  return c0q_err(409, 'tenant_exists', 'a tenant with this name exists');
end $$;

create or replace function c0q_update_tenant(a jsonb) returns jsonb language sql volatile as $$
  with u as (
    update tenants set
      max_running = case when a ? 'max_running' then (a->>'max_running')::int else max_running end,
      max_open = case when a ? 'max_open' then (a->>'max_open')::int else max_open end,
      approved_at = case when a ? 'approved' then (case when (a->>'approved')::boolean then coalesce(approved_at, now()) end) else approved_at end
    where id = a->>'id' returning *)
  select coalesce((select to_jsonb(u) from u), c0q_err(404, 'tenant_not_found', 'tenant not found'))
$$;

create or replace function c0q_tenants(a jsonb) returns jsonb language sql stable as $$
  select coalesce(jsonb_agg(to_jsonb(t) order by t.created_at), '[]'::jsonb) from tenants t
$$;

create or replace function c0q_create_key(a jsonb) returns jsonb language plpgsql volatile as $$
begin
  if a->>'role' = 'tenant' and not exists (select 1 from tenants where id = a->>'tenant_id') then
    return c0q_err(404, 'tenant_not_found', 'tenant not found');
  end if;
  insert into api_keys (id, tenant_id, role, key_hash, label)
  values (a->>'id', a->>'tenant_id', a->>'role', a->>'key_hash', a->>'label');
  return jsonb_build_object('id', a->>'id');
end $$;

-- Creating the identity is the operator's approval of that machine.
create or replace function c0q_create_worker(a jsonb) returns jsonb language plpgsql volatile as $$
begin
  insert into workers (id, name, token_hash, slots_ceiling)
  values (a->>'id', a->>'name', a->>'token_hash', (a->>'slots_ceiling')::int);
  return jsonb_build_object('id', a->>'id');
exception when unique_violation then
  return c0q_err(409, 'worker_exists', 'a worker with this name exists');
end $$;

create or replace function c0q_update_worker(a jsonb) returns jsonb language sql volatile as $$
  with u as (
    update workers set
      slots_ceiling = coalesce((a->>'slots_ceiling')::int, slots_ceiling),
      slots = least(slots, coalesce((a->>'slots_ceiling')::int, slots_ceiling)),
      status = coalesce(a->>'status', status),
      draining = coalesce((a->>'draining')::boolean, draining)
    where id = a->>'id' or name = a->>'id' returning id)
  select coalesce((select jsonb_build_object('id', id) from u), c0q_err(404, 'worker_not_found', 'worker not found'))
$$;

create or replace function c0q_workers(a jsonb) returns jsonb language sql stable as $$
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', w.id, 'name', w.name, 'status', w.status, 'draining', w.draining, 'slots', w.slots,
      'slots_ceiling', w.slots_ceiling, 'presets', w.presets, 'protocol', w.protocol, 'hardware', w.hardware,
      'enrolled_at', w.enrolled_at, 'last_seen_at', w.last_seen_at,
      'online', coalesce(w.last_seen_at > now() - make_interval(secs => (a->>'online_secs')::float8), false),
      'active', (select count(*) from attempts t where t.worker_id = w.id and t.state = 'leased')) order by w.name), '[]'::jsonb)
  from workers w
$$;

-- What a service operator needs to explain a stalled group.
create or replace function c0q_overview(a jsonb) returns jsonb language sql stable as $$
  select jsonb_build_object(
    'jobs', coalesce((select jsonb_object_agg(state, n) from (select state, count(*) as n from jobs group by 1) s), '{}'::jsonb),
    'queue', coalesce((select jsonb_agg(to_jsonb(q) order by q.preset) from (
      select preset || '@' || preset_version as preset,
        count(*) filter (where eligible_at <= now()) as ready, count(*) filter (where eligible_at > now()) as delayed,
        round(coalesce(extract(epoch from (now() - min(created_at) filter (where eligible_at <= now()))), 0))::int as oldest_ready_age_seconds
      from jobs where state = 'queued' group by 1) q), '[]'::jsonb),
    'workers', c0q_workers(a),
    'lease_expirations', (select jsonb_build_object(
        'last_hour', count(*) filter (where finished_at > now() - interval '1 hour'),
        'last_24h', count(*) filter (where finished_at > now() - interval '24 hours'), 'total', count(*))
      from attempts where state = 'expired'),
    'stale_completions', coalesce((select value from counters where name = 'stale_completions'), 0),
    'retry_reasons_24h', coalesce((select jsonb_object_agg(code, n) from (
      select coalesce(error_code, 'unknown') as code, count(*) as n from attempts
      where state in ('failed', 'expired') and finished_at > now() - interval '24 hours' group by 1) r), '{}'::jsonb),
    'bytes_transferred', (select jsonb_build_object('bytes_in', coalesce(sum(bytes_in), 0)::float8, 'bytes_out', coalesce(sum(bytes_out), 0)::float8) from attempts),
    -- Queue delay kept apart from download, CPU and upload time.
    'succeeded_24h', (select jsonb_build_object(
        'n', count(*),
        'queue_delay_s', avg(extract(epoch from (t.claimed_at - j.created_at)))::float8,
        'queue_delay_p95_s', (percentile_cont(0.95) within group (order by extract(epoch from (t.claimed_at - j.created_at))))::float8,
        'download_ms', avg((t.timings->>'download_ms')::float8), 'exec_ms', avg((t.timings->>'exec_ms')::float8),
        'upload_ms', avg((t.timings->>'upload_ms')::float8),
        'claim_to_commit_s', avg(extract(epoch from (t.finished_at - t.claimed_at)))::float8)
      from attempts t join jobs j on j.id = t.job_id
      where t.state = 'succeeded' and t.finished_at > now() - interval '24 hours'))
$$;

-- ----------------------------------------------------- moving databases

-- Copy tables between databases (scripts/copy-db.ts). Not reachable from the HTTP API.
create or replace function c0q_export(a jsonb) returns jsonb language plpgsql stable as $$
declare r jsonb;
begin
  if a->>'table' not in ('tenants', 'api_keys', 'inputs', 'groups', 'submission_keys', 'workers', 'jobs', 'attempts', 'counters') then
    return c0q_err(422, 'bad_table', 'unknown table');
  end if;
  execute format('select coalesce(jsonb_agg(to_jsonb(t)), ''[]''::jsonb) from %I t', a->>'table') into r;
  return r;
end $$;

create or replace function c0q_import(a jsonb) returns jsonb language plpgsql volatile as $$
declare n int;
begin
  if a->>'table' not in ('tenants', 'api_keys', 'inputs', 'groups', 'submission_keys', 'workers', 'jobs', 'attempts', 'counters') then
    return c0q_err(422, 'bad_table', 'unknown table');
  end if;
  execute format('insert into %I select * from jsonb_populate_recordset(null::%I, $1) on conflict do nothing', a->>'table', a->>'table')
    using a->'rows';
  get diagnostics n = row_count;
  return jsonb_build_object('inserted', n);
end $$;
