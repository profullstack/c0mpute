-- Quotes, cost caps and receipts. Amounts are whole micro-USD.
--
-- Nothing here charges anyone. A job's cost is the price quoted for it, fixed when it is created
-- and unchanged by retries of that job. A cap is the most a group and every rerun of it may add
-- up to, so the reruns of one submission (a "chain") can never be quoted past what was agreed.

alter table groups add column root_group_id text;
with recursive chain as (
  select id, id as root from groups where rerun_of is null
  union all
  select g.id, c.root from groups g join chain c on g.rerun_of = c.id
)
update groups g set root_group_id = c.root from chain c where c.id = g.id;
update groups set root_group_id = id where root_group_id is null;
alter table groups alter column root_group_id set not null;
create index groups_root on groups (root_group_id);

alter table groups add column quote_id text;
alter table groups add column cost_micros bigint not null default 0;
-- Only read on the first group of a chain. Null: no cap was given (allowed while nothing is priced).
alter table groups add column cost_cap_micros bigint;
-- Who runs the jobs. Only the operator's own enrolled workers: public P2P execution is not offered.
alter table groups add column execution text not null default 'trusted' check (execution = 'trusted');

alter table jobs add column cost_micros bigint not null default 0;

create table quotes (
  id           text primary key,
  tenant_id    text not null references tenants(id),
  idem_key     text,
  body_hash    text not null,
  jobs_hash    text not null,   -- the input/preset pairs alone: what a submission must match
  currency     text not null default 'USD',
  total_micros bigint not null,
  cap_micros   bigint,
  items        jsonb not null,
  rates        jsonb not null,
  group_id     text,            -- set once, by the submission that used this quote
  created_at   timestamptz not null default now(),
  expires_at   timestamptz not null
);
create unique index quotes_idem on quotes (tenant_id, idem_key) where idem_key is not null;
create index quotes_expiry on quotes (expires_at);
