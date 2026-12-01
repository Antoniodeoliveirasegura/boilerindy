-- Read-only: what the database on AWS has to match, read from Supabase by
-- `data-api.sh dump`: the database's locale and encoding (initdb fixes them for
-- good, and text sorts by them), and the settings Supabase keeps on its API
-- roles (timeouts, and the libraries their sessions load), which
-- db/aws/bootstrap.sql mirrors. Only the settings named here are listed, so
-- nothing else stored on a role can reach the output.

select 'locale' as what, datname as name,
       format('collate=%s ctype=%s provider=%s encoding=%s', datcollate, datctype, datlocprovider,
              pg_encoding_to_char(encoding)) as value
from pg_database
where datname = current_database()
union all
select 'role', r.rolname || coalesce('@' || d.datname, ''), s.setting
from pg_db_role_setting rs
join pg_roles r on r.oid = rs.setrole
left join pg_database d on d.oid = rs.setdatabase
cross join lateral unnest(rs.setconfig) as s(setting)
where r.rolname in ('authenticator', 'anon', 'authenticated', 'service_role')
  and split_part(s.setting, '=', 1) in (
    'statement_timeout', 'lock_timeout', 'idle_in_transaction_session_timeout', 'idle_session_timeout',
    'session_preload_libraries', 'search_path',
    'pgrst.db_max_rows', 'pgrst.db_schemas', 'pgrst.db_extra_search_path', 'pgrst.db_anon_role')
order by 1, 2, 3;
