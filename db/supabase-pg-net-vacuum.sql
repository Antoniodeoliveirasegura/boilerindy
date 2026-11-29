-- pg_net's response log never gets vacuumed (the 2026-11-29 Disk IO check).
--
-- pg_net keeps every HTTP answer a pg_cron job gets in net._http_response
-- and its background worker deletes each one after pg_net.ttl (6 hours). That
-- worker never reports its inserts and deletes to Postgres's statistics, so
-- autovacuum never sees the dead rows and never runs on the table: on
-- 2026-11-29 production held 29 MB on disk for about 230 kB of live rows, 39%
-- of the whole database, growing about 1 MB a day since the 2026-11-03
-- restart. It is an unlogged table, so only a crash restart ever emptied it.
--
-- This schedules a plain VACUUM every day at 04:50 UTC, after the retention
-- jobs in db/supabase-retention.sql (README step 51), which keeps the freed
-- space reusable so the file stops growing. To give the space already taken
-- back at once, run this by hand first (it rewrites the live rows into a fresh
-- file under an exclusive lock that pg_net's worker waits on for a second or
-- two):
--   VACUUM (FULL, ANALYZE) net._http_response;
--
-- The postgres role may vacuum the table although supabase_admin owns it: it
-- holds the MAINTAIN privilege on it. Plain SQL with no HTTP call or secret.
-- Needs the pg_cron and pg_net extensions from db/supabase-keep-warm.sql
-- (README step 29). Creates no tables. Safe to run more than once:
-- cron.schedule() with an existing job name updates that job in place.
--
-- Verify:
--   select jobname, schedule, active from cron.job
--     where jobname = 'boilerindy-vacuum-pg-net-responses';
--   select pg_size_pretty(pg_total_relation_size('net._http_response'));
-- Remove:
--   select cron.unschedule('boilerindy-vacuum-pg-net-responses');

select cron.schedule(
  'boilerindy-vacuum-pg-net-responses',
  '50 4 * * *', -- 04:50 UTC every day
  $$VACUUM (ANALYZE) net._http_response$$
);
