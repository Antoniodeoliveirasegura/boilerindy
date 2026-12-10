# The re-sync, the ingest and the Supabase keep-alive in the API process

The hourly calendar re-sync ([source-resync.md](source-resync.md)) and the
6-hourly campus events ingest ([campus-events-ingest.md](campus-events-ingest.md))
can run on the API server's own timers instead of waiting for pg_cron to POST
them through pg_net, behind `SCHEDULED_JOBS_IN_PROCESS` (off by default), as
the push ticks do behind `PUSH_TICKS_IN_PROCESS`
([push-notifications.md](push-notifications.md#running-the-ticks-in-the-api-process)).
Once both switches are on and their jobs paused, pg_cron only runs SQL inside
the database and no running job carries `PUSH_CRON_SECRET`. The same switch
runs a Supabase Auth call every 6 hours that keeps the Supabase project from
being paused for inactivity ([the Supabase keep-alive](#the-supabase-keep-alive)),
and with `CAMPUS_EVENTS_CAMPUS_BORD` on, Campus Bord's one read a day
([Campus Bord's daily read](#campus-bords-daily-read)).

## What runs when

| Job | pg_cron job (README step) | Slot, in UTC | Route the job calls |
|---|---|---|---|
| Calendar re-sync | `boilerindy-source-resync` (32), job 3 in production | minute 17 of every hour (`17 * * * *`) | `POST /api/internal/sources/resync` |
| Campus events ingest | `boilerindy-campus-events-ingest` (44), job 4 in production | 00:41, 06:41, 12:41 and 18:41 (`41 */6 * * *`) | `POST /api/internal/campus-events/ingest` |
| Supabase keep-alive | none | 05:23, 11:23, 17:23 and 23:23 (`23 5,11,17,23 * * *`) | none: one Supabase Auth read, `auth.admin.listUsers` |
| Campus Bord's daily read, with `CAMPUS_EVENTS_CAMPUS_BORD` on and no `CAMPUS_BORD_RELAY_SECRET` | none | 11:15 in Indianapolis: 16:15 in winter, 15:15 in summer | none: `router.readCampusBord`, which admins also reach from `POST /api/admin/campus-bord/read` |

With the switch on, the server starts them once it is listening
(`startScheduledJobs` in `src/scheduledJobs.mjs`, on the runners
`createSourcesRouter` and `createCampusEventsRouter` expose as
`router.runResync` and `router.runIngest`, and the server's Supabase client
for the keep-alive), at the jobs' own slots: clock times, not an interval from
boot, so the Render log keeps its times and a deploy cannot push the ingest
back by up to 6 hours. The timers need no `PUSH_CRON_SECRET`, and the server
logs one line when they start:

```text
[scheduled-jobs] in-process re-sync, ingest and keep-alive on: the source re-sync at minute 17 of every hour, next 11:17 UTC; the campus events ingest at 00:41, 06:41, 12:41 and 18:41 UTC, next 12:41 UTC; the Supabase Auth keep-alive at 05:23, 11:23, 17:23 and 23:23 UTC, next 11:23 UTC
```

With `CAMPUS_EVENTS_CAMPUS_BORD` on, the line ends with
`; Campus Bord's daily read at 11:15 in Indianapolis, next 16:15 UTC`.

Why:

- Since the push ticks moved into the API (2026-11-29), these two are the
  only active pg_cron jobs that call out of the database. The others run SQL
  inside it: the retention deletes and the pg_net vacuum (README step 61).
- Each of them carries `PUSH_CRON_SECRET` as a bearer token in its command,
  and with `cron.log_statement` on, each run most likely writes the command,
  secret included, to the Postgres log. A paused job keeps its command but
  never runs it.
- Each run opens a fresh Postgres backend and queues a pg_net request on the
  Nano instance, which is already in swap
  ([database-outage.md](database-outage.md)).
- A database host other than Supabase, such as AWS RDS, offers pg_cron but
  most likely not pg_net, so these calls have to leave the database before the
  data can.

## Switching over (owner)

After a release that includes this:

1. Set `SCHEDULED_JOBS_IN_PROCESS=on` on Render and let it redeploy; the log
   shows the line above. For a while both the timers and the jobs run, which
   is safe: each job holds one lock per process, shared by its route and its
   timer, so whichever comes second at :17 or :41 is answered 409 and does
   nothing.
2. Pause the two jobs. `active := false` keeps each job's command, so the cron
   secret never has to be typed again; never unschedule them, for the same
   reason. In the Supabase SQL Editor:

   ```sql
   select cron.alter_job((select jobid from cron.job where jobname = 'boilerindy-source-resync'), active := false);
   select cron.alter_job((select jobid from cron.job where jobname = 'boilerindy-campus-events-ingest'), active := false);
   select jobid, jobname, schedule, active from cron.job order by jobid;
   ```

   The last line lists every job without reading its command: jobs 3 and 4
   now read `active = f`, and every job still active runs SQL only.
3. Optional: rotate `PUSH_CRON_SECRET` on Render, since the current one has
   most likely been in the Postgres log for weeks. With both in-process
   switches on and the four HTTP jobs paused, nothing sends it any more. A
   rotation means that re-activating a paused job takes re-creating its
   command with the new secret first (the `cron.schedule` block in its
   `db/*.sql` file).

Keep something calling the API at least every 15 minutes, or Render's free
instance sleeps and the timers sleep with it: pg_cron's calls used to wake it.
The UptimeRobot monitor on `/api/health/db` (every 5 minutes, see
[database-outage.md](database-outage.md#alerts)) already does that for the
push ticks ([keep-warm.md](keep-warm.md)).

## The Supabase keep-alive

Since 2026-12-01 the tables live on the AWS data API
([aws-data-api.md](aws-data-api.md)), and Supabase's Free plan serves only
sign-in (Supabase Auth) and the marketplace photos (Supabase Storage). So only
sign-ins and photo uploads reach Supabase's database, and Supabase pauses a
Free plan project that shows too little database activity over 7 days
([Supabase's page on pausing](https://supabase.com/docs/guides/platform/free-project-pausing)).
A quiet week, such as the winter break, would leave sign-in down until someone
resumed the project from the Supabase dashboard.

So every 6 hours, at 05:23, 11:23, 17:23 and 23:23 UTC, the server asks
Supabase Auth for the first page of users, one user long
(`auth.admin.listUsers({ page: 1, perPage: 1 })`), which Auth reads from
`auth.users` in Supabase's database. It logs one line each time, how long Auth
took or the error's message, and nothing of the user it read:

```text
[keep-alive] Supabase Auth answered in 184 ms
[keep-alive] Supabase Auth failed: Invalid API key (HTTP 401)
```

- It goes through Auth, which supabase-js sends to `SUPABASE_URL` whatever
  `DATA_API_URL` says ([data-api.md](data-api.md)), and not through Supabase's
  Data API (`/rest/v1/`), so it keeps working once that is switched off.
- A failure is an error line, so Sentry gets it too, and the next slot runs
  as usual.
- It needs no variable of its own and no pg_cron job: `SCHEDULED_JOBS_IN_PROCESS`
  on is enough.

Supabase promises no number. Its page says that a handful of requests each
day typically keeps a project awake, with no guarantee, which is why the call
runs four times a day rather than once, and it does not say whether Auth's own
reads of its tables count. Supabase emails the owner about a week before it
pauses a project. If that email comes, open the project in the Supabase
dashboard, which counts as activity, and run the keep-alive more often
(`KEEP_ALIVE_SLOT` in `src/scheduledJobs.mjs`). A paused project can be
resumed from the dashboard for up to a year.

## Campus Bord's daily read

Campus Bord's owner asked for one read a day, after its moderators approve
the day's new events by 11:00 ([campus-events-ingest.md](campus-events-ingest.md#campus-bord)).
So with `CAMPUS_EVENTS_CAMPUS_BORD` on, a fourth timer starts a full ingest
with Campus Bord in it at 11:15 on the campus clock, through the same lock as
the 6-hourly runs, which never read the board. Its slot follows the campus
clock across the clock changes (`nextCampusClockTime` in
`src/campusEventsIngest.mjs`), so it is 16:15 UTC in winter and 15:15 in
summer. Cloudflare challenges that read from Render, so with
`CAMPUS_BORD_RELAY_SECRET` set the timer does not start, and a GitHub workflow
reads the board and relays its answer instead
([campus-events-ingest.md](campus-events-ingest.md#reading-campus-bord-from-github)).

The router decides whether the read runs (`readCampusBord` in
`src/routes/campusEvents.mjs`): not before 11:15, and not once a read has
succeeded that day. A deploy across 11:15 misses the slot, and a read can fail;
either way an admin presses Read now on the admin overview's Campus Bord card,
which the same rule guards. The read logs its run line, and a timer's read the
router refused logs
`[campus-events] Campus Bord's daily read: skipped. <why>`.

## Checking it

- The ingest logs the same line at every slot, from its timer or its route:
  `[campus-events] run: purdue_events=... iu_events=..., N rows, N upserted in M ms`.
  A source that failed reads `key=failed (why)`, for instance
  `wrsp_events=failed (timed out)`, and a downtown one left out before README
  step 49 `key=skipped`.
- The re-sync logs its summary, `[resync] {...}`, only when sources are due.
  From the timer, an hour with nothing due logs
  `[resync] in-process run: nothing due, N sources checked in M ms`, so every
  hour leaves a line either way.
- A warning or an error from a timer's run names the timer,
  `[resync] in-process run` or `[campus-events] in-process run`, rather than
  the route. A run skipped because the last one, or a call from the route,
  was still going logs a line saying so.
- The keep-alive logs `[keep-alive] Supabase Auth answered in N ms` at
  05:23, 11:23, 17:23 and 23:23 UTC, or its `failed:` line. A slot with
  neither means the process was asleep or restarting at that minute.
- In the database, `select max(last_synced_at) from linked_sources;` moves
  through the day while feeds come due (each one 6 hours after its last
  sync), and `select max(last_seen_at) from campus_events;` moves at each
  ingest slot.

## Going back

Run the same `cron.alter_job` lines with `active := true`, then set
`SCHEDULED_JOBS_IN_PROCESS=off`. The routes never went away. If
`PUSH_CRON_SECRET` was rotated in the meantime, re-create the two jobs'
commands with the new secret first. The switch off stops the keep-alive too,
and the Supabase project is then kept awake only by sign-ins, photo uploads
and visits to it in the Supabase dashboard.

## Limits

- A slot the process misses (asleep, or restarting through a deploy at :17,
  :41 or :23) is not made up; the next slot runs. For the keep-alive that is
  6 hours later.
- A run still going when its next slot comes is skipped, not stacked.
- Each job's lock is per process. A second instance of the server would run
  each job twice, and two ingests at once could sweep each other's rows, so
  keep the service on one instance while the switch is on.
