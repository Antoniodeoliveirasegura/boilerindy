-- Read-only: the exact row count of every public table, one "table count" line
-- each, for comparing Supabase with RDS (`data-api.sh counts` and
-- `data-api.sh counts supabase`). Fine on either side: the data is about 30 MB.

select format('select %L, count(*) from public.%I', tablename, tablename)
from pg_tables
where schemaname = 'public'
order by tablename
\gexec
