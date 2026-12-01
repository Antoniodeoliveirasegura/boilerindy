-- The data API on AWS only (docs/aws-data-api.md): Postgres 17 on the data API
-- instance. Never run this against Supabase, which has all of it already.
--
-- What a Supabase project has and a plain Postgres lacks, so that the restored
-- tables and PostgREST behave as they do on Supabase:
--
--   1. The schema extensions with uuid-ossp in it (the tables' column defaults
--      call extensions.uuid_generate_v4()), and pg_cron where it is installed,
--      for db/supabase-retention.sql's jobs.
--   2. The API roles: anon, authenticated and service_role (NOLOGIN), and
--      authenticator (LOGIN, NOINHERIT), the role PostgREST logs in as and
--      switches from. Its password is set apart, by
--      `data-api.sh authenticator-password`, never in this file.
--   3. Supabase's settings on those roles (db/aws/role-settings.sql read them
--      on 2026-12-01): the statement and lock timeouts. Supabase also loads
--      pg-safeupdate for authenticator; here Caddy refuses an UPDATE or
--      DELETE without a filter instead (infra/aws-data-api/template.yaml).
--   4. service_role: BYPASSRLS, as on Supabase, since every public table has
--      row level security on with zero policies (the posture comment in
--      db/supabase-schema.sql), plus usage on public and extensions and every
--      privilege on public's tables, sequences and functions, for the objects
--      there now and those made later.
--
-- anon and authenticated get no grant and no policy, the same posture as on
-- Supabase (db/ci/postcheck.sql and db/aws/check.sql prove it). PostgREST runs
-- without db-anon-role besides, so a request without the service key never
-- reaches the database.
--
-- Run as postgres in database postgres: `data-api.sh psql -f
-- db/aws/bootstrap.sql`, or let `data-api.sh restore` run it before and after
-- a restore. Safe to run any number of times. CI runs it after every db/ file
-- (scripts/check-db-apply.mjs).

create schema if not exists extensions;
create extension if not exists "uuid-ossp" with schema extensions;

do $$
begin
  if exists (select 1 from pg_available_extensions where name = 'pg_cron') then
    create extension if not exists pg_cron;
  end if;
end $$;

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon nologin noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    create role service_role nologin noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticator') then
    create role authenticator login noinherit;
  end if;
end $$;

grant anon, authenticated, service_role to authenticator;

alter role anon set statement_timeout = '3s';
alter role authenticated set statement_timeout = '8s';
alter role authenticator set statement_timeout = '8s';
alter role authenticator set lock_timeout = '8s';

alter role service_role bypassrls;

grant usage on schema public to service_role;
grant usage on schema extensions to service_role;
grant all privileges on all tables in schema public to service_role;
grant all privileges on all sequences in schema public to service_role;
grant all privileges on all functions in schema public to service_role;
alter default privileges in schema public grant all on tables to service_role;
alter default privileges in schema public grant all on sequences to service_role;
alter default privileges in schema public grant all on functions to service_role;

-- PostgREST rereads the schema (tables, functions, grants) on this signal.
notify pgrst, 'reload schema';
