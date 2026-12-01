-- RDS only: the data API on AWS (docs/aws-data-api.md). Never run this against
-- Supabase, which has all of it already.
--
-- What a Supabase project has and a plain RDS database lacks, so that the
-- restored tables and PostgREST behave as they do on Supabase:
--
--   1. The schema extensions, with uuid-ossp in it: the tables' column
--      defaults call extensions.uuid_generate_v4().
--   2. The API roles: anon, authenticated and service_role (NOLOGIN), and
--      authenticator (LOGIN, NOINHERIT), the role PostgREST logs in as and
--      switches from. Its password is set apart, by
--      `data-api.sh authenticator-password`, never in this file.
--   3. What service_role needs: usage on public and extensions, and every
--      privilege on public's tables, sequences and functions, for the objects
--      there now and those the master user makes later.
--   4. Row level security. Every public table has it on with zero policies
--      (the posture comment in db/supabase-schema.sql). Supabase's
--      service_role gets through with BYPASSRLS, which the RDS master user can
--      neither hold nor grant, so each public table gets one permissive policy
--      for service_role alone.
--
-- anon and authenticated get no grant and no policy, the same posture as on
-- Supabase (db/ci/postcheck.sql and db/aws/check.sql prove it). PostgREST runs
-- without db-anon-role besides, so a request without the service key never
-- reaches the database.
--
-- Run as the master user in database postgres: `data-api.sh psql -f
-- db/aws/bootstrap.sql`, or let `data-api.sh restore` run it before and after
-- the restore. Safe to run any number of times. A table a later db/ file adds
-- needs a run too, for its policy; db/aws/check.sql names any table without
-- one. CI runs this file after every db/ file (scripts/check-db-apply.mjs).

create schema if not exists extensions;
create extension if not exists "uuid-ossp" with schema extensions;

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

grant usage on schema public to service_role;
grant usage on schema extensions to service_role;
grant all privileges on all tables in schema public to service_role;
grant all privileges on all sequences in schema public to service_role;
grant all privileges on all functions in schema public to service_role;
alter default privileges in schema public grant all on tables to service_role;
alter default privileges in schema public grant all on sequences to service_role;
alter default privileges in schema public grant all on functions to service_role;

do $$
declare
  t record;
begin
  for t in
    select c.relname
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relkind in ('r', 'p')
      and not exists (
        select 1 from pg_policies p
        where p.schemaname = 'public' and p.tablename = c.relname and p.policyname = 'service_role_all')
  loop
    execute format(
      'create policy service_role_all on public.%I as permissive for all to service_role using (true) with check (true)',
      t.relname);
  end loop;
end $$;

-- PostgREST rereads the schema (tables, functions, grants) on this signal.
notify pgrst, 'reload schema';
