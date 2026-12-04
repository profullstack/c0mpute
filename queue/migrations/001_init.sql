-- c0mpute distributed job queue, pilot schema.
-- Only the coordinator writes these tables.

create table tenants (
  id          text primary key,
  name        text not null unique,
  max_running int,            -- per-tenant concurrency; null = unlimited
  max_open    int,            -- quota of queued + running jobs; null = server default
  created_at  timestamptz not null default now()
);

-- Tenant-scoped credentials. Operator keys have no tenant.
create table api_keys (
  id         text primary key,
  tenant_id  text references tenants(id),
  role       text not null check (role in ('tenant', 'operator')),
  key_hash   text not null unique,
  label      text,
  created_at timestamptz not null default now(),
  revoked_at timestamptz,
  check ((role = 'tenant') = (tenant_id is not null))
);

create table inputs (
  id           text primary key,
  tenant_id    text not null references tenants(id),
  object_key   text not null,
  filename     text,
  content_type text,
  size_bytes   bigint not null,
  md5          text not null,
  sha256       text,
  status       text not null default 'pending' check (status in ('pending', 'ready', 'deleted')),
  created_at   timestamptz not null default now(),
  finalized_at timestamptz
);
create index inputs_tenant on inputs (tenant_id, created_at desc);

create table groups (
  id         text primary key,
  tenant_id  text not null references tenants(id),
  name       text,
  job_count  int not null,
  rerun_of   text references groups(id),
  created_at timestamptz not null default now()
);
create index groups_tenant on groups (tenant_id, created_at desc);

-- Tenant-scoped submission (idempotency) keys.
create table submission_keys (
  tenant_id  text not null references tenants(id),
  idem_key   text not null,
  body_hash  text not null,
  group_id   text not null,
  created_at timestamptz not null default now(),
  primary key (tenant_id, idem_key)
);

-- Separate worker identities. The operator creates (approves) each one.
create table workers (
  id            text primary key,
  name          text not null unique,
  token_hash    text not null unique,
  status        text not null default 'approved' check (status in ('approved', 'revoked')),
  slots_ceiling int not null default 1,   -- enrolled machine's capacity ceiling (operator)
  slots         int not null default 0,   -- min(ceiling, the worker's own slot limit)
  presets       jsonb not null default '[]'::jsonb,   -- ["h264-720p@1", ...]
  protocol      int,
  draining      boolean not null default false,
  hardware      jsonb,
  enrolled_at   timestamptz,
  last_seen_at  timestamptz,
  created_at    timestamptz not null default now()
);

create table jobs (
  id                 text primary key,
  tenant_id          text not null references tenants(id),
  group_id           text not null references groups(id),
  idx                int not null,
  input_id           text not null references inputs(id),
  workload_type      text not null default 'ffmpeg.transcode',   -- reserved for an inference adapter
  workload_version   int not null default 1,
  preset             text not null,
  preset_version     int not null,
  state              text not null default 'queued'
                       check (state in ('queued', 'running', 'succeeded', 'failed', 'canceled')),
  attempts           int not null default 0,
  max_attempts       int not null default 3,
  eligible_at        timestamptz not null default now(),
  current_attempt_id text,
  result_attempt_id  text,
  output_key         text,
  output_size        bigint,
  output_md5         text,
  output_meta        jsonb,
  output_expires_at  timestamptz,
  output_deleted_at  timestamptz,
  error_code         text,     -- last cause (kept while a retry is queued)
  error_message      text,
  rerun_of           text references jobs(id),
  created_at         timestamptz not null default now(),
  started_at         timestamptz,
  finished_at        timestamptz
);
-- Ready jobs by eligibility time and age.
create index jobs_ready on jobs (eligible_at, created_at, idx) where state = 'queued';
create index jobs_group on jobs (group_id, idx);
create index jobs_tenant_open on jobs (tenant_id) where state in ('queued', 'running');
create index jobs_rerun_of on jobs (rerun_of) where rerun_of is not null;

create table attempts (
  id               text primary key,
  job_id           text not null references jobs(id),
  worker_id        text not null references workers(id),
  number           int not null,
  token            text not null unique,
  state            text not null default 'leased'
                     check (state in ('leased', 'succeeded', 'failed', 'expired', 'canceled', 'superseded')),
  lease_expires_at timestamptz not null,
  claimed_at       timestamptz not null default now(),
  last_renewed_at  timestamptz,
  finished_at      timestamptz,
  progress         real,
  stage            text,
  error_code       text,
  error_message    text,
  output_key       text,
  output_gc_at     timestamptz,
  timings          jsonb,      -- worker-reported download/probe/exec/upload milliseconds
  bytes_in         bigint,
  bytes_out        bigint
);
-- Active leases by expiry.
create index attempts_active on attempts (lease_expires_at) where state = 'leased';
create index attempts_job on attempts (job_id, number);
create index attempts_worker_active on attempts (worker_id) where state = 'leased';
create index attempts_gc on attempts (finished_at) where output_key is not null and output_gc_at is null;

create table counters (
  name  text primary key,
  value bigint not null default 0
);
