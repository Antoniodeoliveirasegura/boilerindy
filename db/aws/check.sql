-- The data API on AWS only, read-only (docs/aws-data-api.md). Run after
-- db/aws/bootstrap.sql (`data-api.sh restore` does). Each check lists every
-- offender and raises, so with ON_ERROR_STOP a failure stops the caller:
--   1. every public table has row level security on;
--   2. service_role has BYPASSRLS, as on Supabase, and holds select, insert,
--      update and delete on every public table;
--   3. anon and authenticated hold no privilege and no policy on any public
--      table, the Supabase posture db/ci/postcheck.sql also proves.
-- CI runs it after the bootstrap on the scratch database
-- scripts/check-db-apply.mjs builds.

do $$
declare
  bad text;
begin
  select string_agg(c.relname, ', ' order by c.relname) into bad
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public'
    and c.relkind in ('r', 'p')
    and not c.relrowsecurity;
  if bad is not null then
    raise exception 'public table(s) without row level security: %', bad;
  end if;
end $$;

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'service_role' and rolbypassrls) then
    raise exception 'service_role lacks BYPASSRLS (run db/aws/bootstrap.sql)';
  end if;
end $$;

do $$
declare
  bad text;
begin
  select string_agg(c.relname, ', ' order by c.relname) into bad
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public'
    and c.relkind in ('r', 'p')
    and not (has_table_privilege('service_role', c.oid, 'select')
         and has_table_privilege('service_role', c.oid, 'insert')
         and has_table_privilege('service_role', c.oid, 'update')
         and has_table_privilege('service_role', c.oid, 'delete'));
  if bad is not null then
    raise exception 'service_role lacks select, insert, update or delete on: % (run db/aws/bootstrap.sql)', bad;
  end if;
end $$;

do $$
declare
  bad text;
begin
  select string_agg(format('%s (%s to %s)', table_name, privilege_type, grantee), ', '
           order by table_name, grantee, privilege_type) into bad
  from information_schema.role_table_grants
  where table_schema = 'public'
    and grantee in ('anon', 'authenticated');
  if bad is not null then
    raise exception 'anon/authenticated hold public table privileges: %', bad;
  end if;
end $$;

do $$
declare
  bad text;
begin
  select string_agg(format('%s on %s (%s)', policyname, tablename, roles::text), ', '
           order by tablename, policyname) into bad
  from pg_policies
  where schemaname = 'public'
    and roles && array['anon', 'authenticated', 'public']::name[];
  if bad is not null then
    raise exception 'policy(ies) in public expose anon/authenticated: %', bad;
  end if;
end $$;
