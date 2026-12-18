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

-- An operator who signs in with c0mpute also has an account of their own, approved from the
-- start, so they can submit work like anyone else. Bound to the c0mpute user id, as every
-- account is. Safe to call again: it returns the account that is already there.
create or replace function c0q_operator_tenant(a jsonb) returns jsonb language plpgsql volatile as $$
declare t tenants;
begin
  insert into tenants (id, name, c0mpute_sub, c0mpute_name, approved_at)
  values (a->>'tenant_id', a->>'tenant_name', a->>'sub', a->>'name', now())
  on conflict (c0mpute_sub) do update
    set c0mpute_name = coalesce(excluded.c0mpute_name, tenants.c0mpute_name),
        approved_at = coalesce(tenants.approved_at, now())
  returning * into t;
  return jsonb_build_object('tenant_id', t.id);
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
-- Where an account stands. Billable is derived: per calendar month (UTC), the cost of its jobs
-- that did not fail and were not canceled, less the free allowance. Paid is what c0mpute
-- confirmed. Paid above billable is credit; billable above paid is due.
create or replace function c0q_account(a jsonb) returns jsonb language sql stable as $$
  with m as (
    select date_trunc('month', j.created_at at time zone 'utc') as mon, sum(j.cost_micros)::bigint as used
    from jobs j where j.tenant_id = a->>'tenant_id' and j.state not in ('failed', 'canceled') group by 1),
  x as (select
    coalesce((select used from m where mon = date_trunc('month', now() at time zone 'utc')), 0)::bigint as used_month,
    coalesce((select sum(greatest(used - (a->>'allowance')::bigint, 0)) from m), 0)::bigint as billable,
    coalesce((select sum(micros) from charges where tenant_id = a->>'tenant_id'), 0)::bigint as paid)
  select jsonb_build_object(
    'month', to_char(now() at time zone 'utc', 'YYYY-MM'), 'allowance_micros', (a->>'allowance')::bigint,
    'used_month_micros', used_month, 'free_remaining_micros', greatest((a->>'allowance')::bigint - used_month, 0),
    'billable_micros', billable, 'paid_micros', paid,
    'credit_micros', greatest(paid - billable, 0), 'due_micros', greatest(billable - paid, 0),
    'billing_connected', coalesce((select billing_token is not null from tenants where id = a->>'tenant_id'), false),
    'billing_connected_at', (select billing_connected_at from tenants where id = a->>'tenant_id'))
  from x
$$;

-- Called in the transaction that just created a group's jobs. When the account now owes
-- something, the group is held until that is paid: its jobs cannot be claimed. Without a
-- billing key the whole submission is undone (the caller turns C0Q40 into 402).
create or replace function c0q_hold_if_due(tenant text, gid text, allowance bigint, has_billing boolean) returns bigint language plpgsql volatile as $$
declare due bigint;
begin
  perform 1 from tenants where id = tenant for update;
  due := (c0q_account(jsonb_build_object('tenant_id', tenant, 'allowance', allowance))->>'due_micros')::bigint;
  if due <= 0 then return 0; end if;
  if not has_billing then raise exception using errcode = 'C0Q40', message = due::text; end if;
  update groups set payment = 'pending', due_micros = due where id = gid;
  update jobs set eligible_at = 'infinity' where group_id = gid;
  return due;
end $$;

create or replace function c0q_billing_required(due text) returns jsonb language sql immutable as $$
  select c0q_err(402, 'billing_required',
    'this goes past the free allowance: connect billing to pay for it from your c0mpute balance',
    jsonb_build_object('due_micros', due::bigint))
$$;

-- c0mpute confirmed the charge for a held group: record it once and let its jobs run.
create or replace function c0q_paid(a jsonb) returns jsonb language plpgsql volatile as $$
declare g groups;
begin
  select * into g from groups where id = a->>'group_id' for update;
  if g.payment <> 'pending' then return jsonb_build_object('payment', g.payment); end if;
  insert into charges (id, tenant_id, group_id, micros, idem_key, balance_after_micros)
  values (a->>'id', g.tenant_id, g.id, g.due_micros, a->>'idem_key', (a->>'balance_after_micros')::bigint)
  on conflict (idem_key) do nothing;
  update groups set payment = 'paid' where id = g.id;
  update jobs set eligible_at = now() where group_id = g.id and state = 'queued';
  return jsonb_build_object('payment', 'paid');
end $$;

-- The charge was refused: the held jobs never run and are not billable.
create or replace function c0q_refuse(a jsonb) returns jsonb language plpgsql volatile as $$
declare n int;
begin
  update groups set payment = 'refused' where id = a->>'group_id' and payment = 'pending';
  if not found then return jsonb_build_object('refused', false); end if;
  update jobs set state = 'canceled', finished_at = now(), error_code = 'payment_refused',
    error_message = 'the charge for this batch was not accepted' where group_id = a->>'group_id' and state = 'queued';
  get diagnostics n = row_count;
  return jsonb_build_object('refused', true, 'canceled', n);
end $$;

-- The sealed billing key of an account, by tenant or by c0mpute user id. Null token = disconnect.
create or replace function c0q_set_billing(a jsonb) returns jsonb language sql volatile as $$
  with u as (
    update tenants set billing_token = a->>'token',
      billing_connected_at = case when a->>'token' is null then null else now() end
    where (a->>'tenant_id' is not null and id = a->>'tenant_id') or (a->>'sub' is not null and c0mpute_sub = a->>'sub')
    returning id)
  select jsonb_build_object('tenant_id', (select id from u))
$$;

create or replace function c0q_billing(a jsonb) returns jsonb language sql stable as $$
  select jsonb_build_object('token', (select billing_token from tenants where id = a->>'tenant_id'))
$$;

-- Entries of a submission or quote that cannot be used, or null when all are fine.
create or replace function c0q_job_errors(tenant text, jobs jsonb, preset_errors jsonb) returns jsonb language sql stable as $$
  select (select jsonb_agg(t.e - 'ord' order by t.n)
          from jsonb_array_elements(jsonb_agg(q.e order by (q.e->>'index')::int, (q.e->>'ord')::int)) with ordinality as t(e, n))
  from (
    select x || jsonb_build_object('ord', 0) as e from jsonb_array_elements(coalesce(preset_errors, '[]'::jsonb)) x
    union all
    select jsonb_build_object('index', (j->>'idx')::int, 'ord', 1,
        'code', case when i.id is null or i.status = 'deleted' then 'input_not_found' else 'input_not_ready' end,
        'message', case when i.id is null or i.status = 'deleted' then 'no input ' || (j->>'input_id')
                        else 'input ' || (j->>'input_id') || ' has not been finalized' end)
    from jsonb_array_elements(jobs) j
    left join inputs i on i.id = j->>'input_id' and i.tenant_id = tenant
    where i.id is null or i.status <> 'ready') q
$$;

-- The price of one job in micro-USD: a flat part plus a part per GiB of input, rounded up.
-- `rates` maps "name@version" to {per_job_micros, per_input_gib_micros}; a missing preset is free.
create or replace function c0q_price(rates jsonb, preset_id text, size_bytes bigint) returns bigint language sql immutable as $$
  select coalesce((rates->preset_id->>'per_job_micros')::bigint, 0)
       + ceil(size_bytes::numeric * coalesce((rates->preset_id->>'per_input_gib_micros')::numeric, 0) / 1073741824)::bigint
$$;

-- Each job of a submission with its price, in submission order.
create or replace function c0q_priced(tenant text, jobs jsonb, rates jsonb) returns jsonb language sql stable as $$
  select coalesce(jsonb_agg(jsonb_build_object(
      'index', (j->>'idx')::int, 'input_id', j->>'input_id', 'preset', (j->>'preset') || '@' || (j->>'preset_version'),
      'size_bytes', i.size_bytes,
      'cost_micros', c0q_price(rates, (j->>'preset') || '@' || (j->>'preset_version'), i.size_bytes))
    order by (j->>'idx')::int), '[]'::jsonb)
  from jsonb_array_elements(jobs) j join inputs i on i.id = j->>'input_id' and i.tenant_id = tenant
$$;

create or replace function c0q_cap_error(total bigint, cap bigint, spent bigint default 0) returns jsonb language sql immutable as $$
  select c0q_err(402, 'cost_cap_exceeded',
    format('this would bring the quoted cost to %s micro-USD, above the maximum of %s', spent + total, cap),
    jsonb_build_object('cost_micros', total, 'already_quoted_micros', spent, 'max_cost_micros', cap))
$$;

-- A price for a set of jobs, kept so a submission can be bound to it. Charges nothing.
create or replace function c0q_quote(a jsonb) returns jsonb language plpgsql volatile as $$
declare
  tenant text := a->>'tenant_id';
  idem text := a->>'idem_key';
  cap bigint := (a->>'cap_micros')::bigint;
  q quotes;
  errs jsonb;
  items jsonb;
  total bigint;
begin
  if idem is not null then
    select * into q from quotes where tenant_id = tenant and idem_key = idem;
    if found then
      if q.body_hash <> a->>'body_hash' then
        return c0q_err(409, 'idempotency_conflict', 'this idempotency key was used with a different body');
      end if;
      return to_jsonb(q) || jsonb_build_object('replayed', true);
    end if;
  end if;
  errs := c0q_job_errors(tenant, a->'jobs', a->'preset_errors');
  if errs is not null then
    return c0q_err(422, 'invalid_jobs', 'fix the listed entries and ask again', jsonb_build_object('errors', errs));
  end if;
  items := c0q_priced(tenant, a->'jobs', a->'rates');
  select coalesce(sum((x->>'cost_micros')::bigint), 0) into total from jsonb_array_elements(items) x;
  if cap is not null and total > cap then return c0q_cap_error(total, cap); end if;
  insert into quotes (id, tenant_id, idem_key, body_hash, jobs_hash, total_micros, cap_micros, items, rates, expires_at)
  values (a->>'id', tenant, idem, a->>'body_hash', a->>'jobs_hash', total, cap, items, a->'rates',
          now() + make_interval(secs => (a->>'ttl_secs')::float8))
  on conflict do nothing;
  if not found then
    -- A concurrent first use of the same key won: answer with its quote.
    select * into q from quotes where tenant_id = tenant and idem_key = idem;
    if q.body_hash <> a->>'body_hash' then
      return c0q_err(409, 'idempotency_conflict', 'this idempotency key was used with a different body');
    end if;
    return to_jsonb(q) || jsonb_build_object('replayed', true);
  end if;
  select * into q from quotes where id = a->>'id';
  return to_jsonb(q) || jsonb_build_object('replayed', false);
end $$;

create or replace function c0q_get_quote(a jsonb) returns jsonb language sql stable as $$
  select coalesce((select to_jsonb(q) from quotes q where q.id = a->>'id'), 'null'::jsonb)
$$;

create or replace function c0q_submit(a jsonb) returns jsonb language plpgsql volatile as $$
declare
  tenant text := a->>'tenant_id';
  idem text := a->>'idem_key';
  ex record;
  errs jsonb;
  open_jobs int;
  quota int;
  n int := jsonb_array_length(a->'jobs');
  items jsonb;
  total bigint;
  cap bigint := (a->>'cap_micros')::bigint;
  q quotes;
  due bigint;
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

  errs := c0q_job_errors(tenant, a->'jobs', a->'preset_errors');
  if errs is not null then
    return c0q_err(422, 'invalid_jobs', 'fix the listed entries and submit again', jsonb_build_object('errors', errs));
  end if;

  -- Price, quote and cap, before anything is written.
  items := c0q_priced(tenant, a->'jobs', a->'rates');
  select coalesce(sum((x->>'cost_micros')::bigint), 0) into total from jsonb_array_elements(items) x;
  if a->>'quote_id' is not null then
    -- The lock makes a second submission with this quote wait, then see that it was used.
    select * into q from quotes where id = a->>'quote_id' and tenant_id = tenant for update;
    if not found then return c0q_err(404, 'quote_not_found', 'no such quote'); end if;
    if q.group_id is not null then
      return c0q_err(409, 'quote_used', 'this quote was already used by a submission', jsonb_build_object('group_id', q.group_id));
    end if;
    if q.expires_at < now() then return c0q_err(409, 'quote_expired', 'this quote has expired; ask for a new one'); end if;
    if q.jobs_hash <> a->>'jobs_hash' then
      return c0q_err(409, 'quote_mismatch', 'this quote was made for different jobs');
    end if;
    if q.total_micros <> total then
      return c0q_err(409, 'quote_stale', 'prices changed since this quote was made; ask for a new one',
        jsonb_build_object('quoted_micros', q.total_micros, 'cost_micros', total));
    end if;
    cap := least(cap, q.cap_micros);
  end if;
  if total > 0 and cap is null then
    return c0q_err(422, 'cost_cap_required', 'this submission has a price: send max_cost_usd or a quote_id that carries one',
      jsonb_build_object('cost_micros', total));
  end if;
  if cap is not null and total > cap then return c0q_cap_error(total, cap); end if;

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

  insert into groups (id, tenant_id, name, job_count, root_group_id, quote_id, cost_micros, cost_cap_micros)
  values (a->>'group_id', tenant, a->>'name', n, a->>'group_id', a->>'quote_id', total, cap);
  insert into jobs (id, tenant_id, group_id, idx, input_id, workload_type, workload_version, preset, preset_version, max_attempts, cost_micros)
  select c0q_id('job'), tenant, a->>'group_id', (j->>'idx')::int, j->>'input_id', a->>'workload_type',
         (a->>'workload_version')::int, j->>'preset', (j->>'preset_version')::int, (a->>'max_attempts')::int,
         (select (x->>'cost_micros')::bigint from jsonb_array_elements(items) x where (x->>'index')::int = (j->>'idx')::int)
  from jsonb_array_elements(a->'jobs') j;
  if a->>'quote_id' is not null then update quotes set group_id = a->>'group_id' where id = a->>'quote_id'; end if;
  due := c0q_hold_if_due(tenant, a->>'group_id', coalesce((a->>'allowance')::bigint, 0), coalesce((a->>'has_billing')::boolean, false));
  return jsonb_build_object('group_id', a->>'group_id', 'replayed', false, 'due_micros', due);
exception when sqlstate 'C0Q29' then
  return c0q_err(429, 'quota_exceeded', sqlerrm);
when sqlstate 'C0Q40' then
  return c0q_billing_required(sqlerrm);
end $$;

-- ------------------------------------------------------------------ views

create or replace function c0q_online_presets(online_secs float8) returns jsonb language sql stable as $$
  select coalesce(jsonb_agg(distinct p), '[]'::jsonb)
  from workers w, jsonb_array_elements_text(w.presets) p
  where w.status = 'approved' and not w.draining and w.slots > 0
    and w.last_seen_at > now() - make_interval(secs => online_secs)
$$;

-- Presets some online worker can run right now: what makes a tool "available".
create or replace function c0q_online(a jsonb) returns jsonb language sql stable as $$
  select c0q_online_presets((a->>'online_secs')::float8)
$$;

-- A group with what its chain (the group and every rerun of it) is quoted at and capped to.
create or replace function c0q_group_json(g groups) returns jsonb language sql stable as $$
  select to_jsonb(g) || jsonb_build_object(
    'chain_cost_micros', (select coalesce(sum(x.cost_micros), 0) from groups x where x.root_group_id = g.root_group_id),
    'chain_cap_micros', (select r.cost_cap_micros from groups r where r.id = g.root_group_id),
    'charged_micros', (select coalesce(sum(c.micros), 0) from charges c where c.group_id = g.id))
$$;

-- One job (job_id) or every job of a group (group_id), with what a view needs.
create or replace function c0q_view(a jsonb) returns jsonb language sql stable as $$
  select jsonb_build_object(
    'group', (select c0q_group_json(g) from groups g where g.id = a->>'group_id'),
    'online', c0q_online_presets((a->>'online_secs')::float8),
    'rows', coalesce((
      select jsonb_agg(to_jsonb(j) || jsonb_build_object(
          'filename', i.filename, 'progress', t.progress, 'stage', t.stage, 'worker_id', t.worker_id,
          'delayed', (j.state = 'queued' and j.eligible_at > now()),
          'age_seconds', extract(epoch from (now() - j.created_at))::float8,
          'payment', (select gg.payment from groups gg where gg.id = j.group_id),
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
  root groups;
  idem text := a->>'idem_key';
  ex record;
  only_ids jsonb := nullif(a->'job_ids', 'null'::jsonb);
  src jsonb;
  picked int;
  gone jsonb;
  added bigint;
  spent bigint;
  cap bigint;
  due bigint;
begin
  select * into g from groups where id = a->>'group_id';
  -- One rerun of a chain at a time: the cap, the "already rerun" check and the replay of an
  -- idempotency key all depend on it.
  select * into root from groups where id = g.root_group_id for update;
  if idem is not null then
    select body_hash, group_id into ex from submission_keys where tenant_id = g.tenant_id and idem_key = idem;
    if found then
      if ex.body_hash <> a->>'body_hash' then
        return c0q_err(409, 'idempotency_conflict', 'this idempotency key was used with a different body');
      end if;
      return jsonb_build_object('group_id', ex.group_id, 'replayed', true);
    end if;
  end if;
  -- A job whose rerun is queued, running or has succeeded is not rerun again, so two retries of
  -- one job can never both run.
  select coalesce(jsonb_agg(to_jsonb(x) order by x.idx), '[]'::jsonb) into src from (
    select j.id, j.idx, j.input_id, j.workload_type, j.workload_version, j.preset, j.preset_version, j.cost_micros, i.status as input_status
    from jobs j join inputs i on i.id = j.input_id
    where j.group_id = g.id and j.state in ('failed', 'canceled')
      and not exists (select 1 from jobs r where r.rerun_of = j.id and r.state in ('queued', 'running', 'succeeded'))
      and (only_ids is null or j.id in (select jsonb_array_elements_text(only_ids)))) x;
  picked := jsonb_array_length(src);
  if only_ids is not null and picked <> jsonb_array_length(only_ids) then
    return c0q_err(422, 'not_rerunnable', 'only failed or canceled jobs of this group, with no rerun under way or done, can be rerun');
  end if;
  if picked = 0 then return c0q_err(422, 'nothing_to_rerun', 'no failed or canceled jobs in this group are waiting for a rerun'); end if;
  select jsonb_agg(e->>'id') into gone from jsonb_array_elements(src) e where e->>'input_status' <> 'ready';
  if gone is not null then
    return c0q_err(422, 'input_expired', 'some inputs passed their retention period', jsonb_build_object('job_ids', gone));
  end if;

  -- A job is rerun at the price it was quoted at, and the chain's cap covers the new jobs too.
  select coalesce(sum((e->>'cost_micros')::bigint), 0) into added from jsonb_array_elements(src) e;
  select coalesce(sum(x.cost_micros), 0) into spent from groups x where x.root_group_id = root.id;
  -- A cap sent with the rerun replaces the chain's cap: raising it is the tenant's explicit act.
  cap := coalesce((a->>'cap_micros')::bigint, root.cost_cap_micros);
  if added > 0 and cap is null then
    return c0q_err(422, 'cost_cap_required', 'this rerun has a price: send max_cost_usd', jsonb_build_object('cost_micros', added));
  end if;
  if cap is not null and spent + added > cap then return c0q_cap_error(added, cap, spent); end if;
  if a->>'cap_micros' is not null then update groups set cost_cap_micros = cap where id = root.id; end if;

  if idem is not null then
    insert into submission_keys (tenant_id, idem_key, body_hash, group_id)
    values (g.tenant_id, idem, a->>'body_hash', a->>'new_group_id');
  end if;
  insert into groups (id, tenant_id, name, job_count, rerun_of, root_group_id, cost_micros)
  values (a->>'new_group_id', g.tenant_id, case when g.name is null then 'rerun' else g.name || ' (rerun)' end, picked, g.id, root.id, added);
  insert into jobs (id, tenant_id, group_id, idx, input_id, workload_type, workload_version, preset, preset_version, max_attempts, rerun_of, cost_micros)
  select c0q_id('job'), g.tenant_id, a->>'new_group_id', (e.ord - 1)::int, e.v->>'input_id', e.v->>'workload_type',
         (e.v->>'workload_version')::int, e.v->>'preset', (e.v->>'preset_version')::int, (a->>'max_attempts')::int, e.v->>'id',
         (e.v->>'cost_micros')::bigint
  from jsonb_array_elements(src) with ordinality as e(v, ord);
  due := c0q_hold_if_due(g.tenant_id, a->>'new_group_id', coalesce((a->>'allowance')::bigint, 0), coalesce((a->>'has_billing')::boolean, false));
  return jsonb_build_object('group_id', a->>'new_group_id', 'replayed', false, 'due_micros', due);
exception when sqlstate 'C0Q40' then
  return c0q_billing_required(sqlerrm);
end $$;

-- What a receipt is made of: each job with its input, its published result and the attempt
-- that produced it, plus the group. Pass job_id or group_id.
create or replace function c0q_receipt(a jsonb) returns jsonb language sql stable as $$
  select jsonb_build_object(
    'group', (select c0q_group_json(g) from groups g
              where g.id = coalesce(a->>'group_id', (select group_id from jobs where id = a->>'job_id'))),
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
          'id', j.id, 'tenant_id', j.tenant_id, 'group_id', j.group_id, 'idx', j.idx, 'state', j.state,
          'preset', j.preset, 'preset_version', j.preset_version, 'attempts', j.attempts, 'rerun_of', j.rerun_of,
          'cost_micros', j.cost_micros, 'created_at', j.created_at, 'started_at', j.started_at, 'finished_at', j.finished_at,
          'error_code', j.error_code,
          'input_id', i.id, 'filename', i.filename, 'input_size', i.size_bytes, 'input_md5', i.md5,
          'output_size', j.output_size, 'output_md5', j.output_md5, 'output_meta', j.output_meta,
          'timings', t.timings, 'bytes_in', t.bytes_in, 'bytes_out', t.bytes_out)
        order by j.created_at, j.idx)
      from jobs j join inputs i on i.id = j.input_id
      left join attempts t on t.id = j.result_attempt_id
      where (a->>'job_id' is not null and j.id = a->>'job_id')
         or (a->>'group_id' is not null and j.group_id = a->>'group_id')), '[]'::jsonb))
$$;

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
  select coalesce((select to_jsonb(u) - 'billing_token' from u), c0q_err(404, 'tenant_not_found', 'tenant not found'))
$$;

create or replace function c0q_tenants(a jsonb) returns jsonb language sql stable as $$
  select coalesce(jsonb_agg((to_jsonb(t) - 'billing_token') || jsonb_build_object('billing_connected', t.billing_token is not null) order by t.created_at), '[]'::jsonb) from tenants t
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
  if a->>'table' not in ('tenants', 'api_keys', 'inputs', 'quotes', 'groups', 'charges', 'submission_keys', 'workers', 'jobs', 'attempts', 'counters') then
    return c0q_err(422, 'bad_table', 'unknown table');
  end if;
  execute format('select coalesce(jsonb_agg(to_jsonb(t)), ''[]''::jsonb) from %I t', a->>'table') into r;
  return r;
end $$;

create or replace function c0q_import(a jsonb) returns jsonb language plpgsql volatile as $$
declare n int;
begin
  if a->>'table' not in ('tenants', 'api_keys', 'inputs', 'quotes', 'groups', 'charges', 'submission_keys', 'workers', 'jobs', 'attempts', 'counters') then
    return c0q_err(422, 'bad_table', 'unknown table');
  end if;
  execute format('insert into %I select * from jsonb_populate_recordset(null::%I, $1) on conflict do nothing', a->>'table', a->>'table')
    using a->'rows';
  get diagnostics n = row_count;
  return jsonb_build_object('inserted', n);
end $$;
