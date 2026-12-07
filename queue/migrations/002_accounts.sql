-- Sign in with c0mpute: a tenant can belong to one c0mpute account (bound by its user id, never
-- an email), and a browser session is a row here, so signing out really ends it.

alter table tenants add column c0mpute_sub text unique;
alter table tenants add column c0mpute_name text;
-- Null = signed in but not approved by an operator yet. Tenants made by an operator are approved.
alter table tenants add column approved_at timestamptz;
update tenants set approved_at = created_at;

create table sessions (
  id         text primary key,
  token_hash text not null unique,
  sub        text not null,
  name       text,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);
create index sessions_expiry on sessions (expires_at);
