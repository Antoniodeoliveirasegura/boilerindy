# Background calendar re-sync

Issue #12. A student connects a Brightspace or Purdue Timetabling feed once;
before this, the imported classes and due dates only changed when they
pressed Sync or "Sync all" on the Connect page, so a due date moved in
Brightspace stayed stale here. Now a cron job re-imports every feed on a
schedule.

## How it works

- `POST /api/internal/sources/resync` (`src/routes/sources.mjs`),
  bearer-authenticated with `PUSH_CRON_SECRET`, the same token as the reminder
  runner. With the secret unset the route does not exist. With
  `SCHEDULED_JOBS_IN_PROCESS` on, the server also runs the same re-sync on its
  own timer, which needs no token ([Scheduling](#scheduling)).
- `src/sourceResync.mjs` lists `linked_sources` rows in `ready`, `pending` or
  `error` status in two reads of up to 200 rows each: sources that have
  synced, oldest sync first, and sources that never have (a first sync that
  failed or never finished), oldest attempt first. It picks the ones that are
  due:
  - `ready` / `pending`: never synced, or last synced more than 6 hours ago;
  - `error`: last attempt more than 24 hours ago, so an expired link is
    retried daily instead of every tick (the student can still press Sync).
- Sources that have synced go first, then the never-synced ones, whose
  retries take turns by their last attempt. One account takes at most 2
  places a tick (`DEFAULT_PER_USER`), enough for a student's class schedule
  and Brightspace calendar together. Until 2026-11-07 one window, ordered
  never-synced first, held both kinds: about 200 links that never worked, from
  one account or several, filled it, and every other student's feed stopped
  re-syncing. An account also keeps at most 20 linked calendars (row caps in
  [RATE_LIMITS.md](RATE_LIMITS.md#row-caps)).
- At most 4 sources per tick (15 until 2026-11-03, see [Tuning](#tuning)), synced one at a time with the same
  `runScheduleSync` the manual buttons use (SSRF-safe fetch, host allowlist,
  atomic replace of the items). A sync that fails marks its source `error`
  with the classified message and the tick moves on. After 60 seconds no new
  sync is started; the rest are reported as `deferred` and picked up next hour.
- A demo calendar source (issue #521) is rebuilt in-process instead of
  fetched, so its window moves forward with every re-sync. See
  [demo-calendars.md](demo-calendars.md).
- A feed fetch that fails transiently (a timeout, a dropped or refused
  connection, a 502/503/504 from the feed host) is retried once after 1.5 s
  before the source is marked `error`. Before, one hiccup on a feed that had
  synced every run for a week showed the student "Please check the URL" and
  parked the source until the daily retry (Sentry BOILERINDY-API-8). A feed
  that is still down after the retry is logged as a warning, not an error.
  The Sync buttons do not retry, so a student is never kept waiting twice.
- A tick already in flight answers `409 resync_in_progress`. The lock is per
  process and shared by the route and the in-process timer.
- A Supabase 5xx or timeout on the candidate listing is retried once after
  1.5 s; a second failure answers `503`, logs a warning and leaves the run to
  the next hour (issue #242).

The JSON summary looks like:

```json
{ "ok": true, "scanned": 42, "truncated": false, "due": 9, "synced": 8, "failed": 1, "deferred": 0, "items": 311,
  "failures": [{ "id": "...", "message": "Calendar access denied. The feed URL may have expired - try generating a new one." }],
  "durationMs": 8123 }
```

## Scheduling

`db/supabase-source-resync.sql` holds the `pg_cron` + `pg_net` snippet
(hourly, minute 17). It needs the extensions from `db/supabase-keep-warm.sql`
and `PUSH_CRON_SECRET` set on Render. To run a tick by hand:

```bash
curl -sS -X POST -H "Authorization: Bearer $PUSH_CRON_SECRET" https://boilerindy-api.onrender.com/api/internal/sources/resync
```

Or on the API's own timer: with `SCHEDULED_JOBS_IN_PROCESS` on, the server
runs the re-sync at the same minute 17 of every hour and the job is paused,
not unscheduled. The switch-over, the log lines to look for and the way back
are in [scheduled-jobs-in-process.md](scheduled-jobs-in-process.md).

## What the student sees

A feed that stops syncing (expired link, deleted calendar) used to show only
as a status badge on the Connect page. `SourceErrorNotice` now renders on the
dashboard and on the Tasks page with the source name, the sync error and a link
back to Calendar sources.

## Tuning

Defaults live at the top of `src/sourceResync.mjs` (`DEFAULT_STALE_MS`,
`DEFAULT_ERROR_RETRY_MS`, `DEFAULT_BATCH`, `DEFAULT_BUDGET_MS`). The batch
went from 15 to 4 on 2026-11-03, after the database ran out of memory
([database-outage.md](database-outage.md)): sources linked together come due
together, and 11 of them (about 2,000 items in 30 seconds) used to land in one
run every 6 hours. Four spread that wave over three hourly runs. With more than
about 24 active sources (4 per hour, 6-hour staleness) the oldest wait longer
than 6 hours, which `deferred` and a growing `due` in the `[resync]` log show;
raise the batch or the cron frequency once the database has memory to spare.
`truncated: true` in the summary means one of the two reads came back full (200
rows): more sources than that have synced, and the cap should rise too, or
that many never have, which is a pile of dead links worth a look in the
database.
