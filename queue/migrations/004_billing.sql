-- Billing: a free monthly allowance, then work is paid from the person's c0mpute balance.
--
-- What is billable is derived, never stored: for each calendar month (UTC), the cost of an
-- account's jobs that did not fail and were not canceled, less the free allowance. What was
-- paid is the `charges` table. A submission that would take billable above paid is held
-- (`payment = 'pending'`, its jobs not eligible) until c0mpute confirms the charge.

-- The person's c0mpute OAuth key with the "billing" scope, sealed by the coordinator (AES-256-GCM).
alter table tenants add column billing_token text;
alter table tenants add column billing_connected_at timestamptz;

alter table groups add column payment text not null default 'none' check (payment in ('none', 'pending', 'paid', 'refused'));
-- What this group's submission was asked to pay, fixed when it was held. Charged exactly once.
alter table groups add column due_micros bigint not null default 0;

create table charges (
  id                   text primary key,
  tenant_id            text not null references tenants(id),
  group_id             text references groups(id),
  micros               bigint not null check (micros > 0),
  idem_key             text not null unique,   -- the key sent to c0mpute: one charge per held group
  balance_after_micros bigint,
  created_at           timestamptz not null default now()
);
create index charges_tenant on charges (tenant_id, created_at);
create index charges_group on charges (group_id);
