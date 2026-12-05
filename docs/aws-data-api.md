# The data API on AWS: Postgres and PostgREST on one instance

The tables and database functions on PostgreSQL 17, served by a self-hosted
PostgREST at `https://data.boilerindy.app/rest/v1/`, on one EC2 instance in
us-west-2 next to the Render API in Oregon, while sign-in (Supabase Auth) and
the marketplace photos (Supabase Storage) stay on Supabase's Free plan. This
is the runbook: what runs where and what it costs, the setup, the cutover and
its rollback, and running it day to day. The API's side of the move, the
`DATA_API_URL` and `DATA_API_SERVICE_KEY` variables, is in
[data-api.md](data-api.md).

## What runs where

```text
Render API (Oregon)   DATA_API_URL=https://data.boilerindy.app, DATA_API_SERVICE_KEY
  | HTTPS, the service key on every request
  v
EC2 t3a.micro (1 GB), Ubuntu 24.04, Elastic IP, us-west-2
  Caddy on :443 (Let's Encrypt): /rest/v1/* to PostgREST, anything else 404
  PostgREST 14.18 on 127.0.0.1:3000, logged in as authenticator
  Postgres 17 + pg_cron on localhost:5432, data on its own 10 GB volume
    (snapshots: every hour kept a day, every day at 09:00 UTC kept a week)
```

All of it is one CloudFormation stack, `boilerindy-data-api`, from
[infra/aws-data-api/template.yaml](../infra/aws-data-api/template.yaml), and
[infra/aws-data-api/data-api.sh](../infra/aws-data-api/data-api.sh) drives it
from a Mac (run it with no argument for its commands). The owner chose this
over RDS on 2026-12-01 to halve the cost; moving to RDS later is the same dump
and restore.

- **Only HTTPS faces the network.** Postgres listens on the instance's
  localhost, and the security group opens 443 (and 80, for the ACME
  challenge). No SSH port: administration goes through Session Manager
  (`data-api.sh shell`, `data-api.sh run`, and `data-api.sh tunnel` for psql
  to the database).
- **401 without the key.** PostgREST runs without `db-anon-role`, so a request
  without a valid service key is refused before it reaches the database. The
  roles `anon` and `authenticated` exist, with nothing granted, for the
  `GRANT` and `REVOKE` lines in `db/` files.
- **Supabase's behaviour, kept.** `service_role` has BYPASSRLS and every public
  table keeps row level security on with no policy, as on Supabase. The API
  roles carry Supabase's timeouts (3 s for anon, 8 s for authenticated and
  authenticator). Supabase's PostgREST refuses an UPDATE or DELETE with no
  filter (pg-safeupdate); here Caddy does, with the same 400 answer. The
  database sorts text with ICU en-US, Supabase's locale.
  [db/aws/bootstrap.sql](../db/aws/bootstrap.sql) sets this up and
  [db/aws/check.sql](../db/aws/check.sql) proves it (CI runs both).
- **Secrets** live in Parameter Store as SecureStrings under
  `/boilerindy/data-api/`: `postgres-password` (the superuser, for the
  tunnel), `authenticator-password`, `jwt-secret` and `service-key` (the JWT
  the API sends). The instance reads the first three; none is in the
  template, the repo or a log.
- **The SQL cleanup jobs** in `db/supabase-retention.sql` run in pg_cron, as
  postgres, in database `postgres`.
- **Supabase stays awake.** With the tables here, only sign-ins and photo
  uploads reach Supabase's database, and Supabase pauses a Free plan project
  that shows too little database activity over 7 days. So the API reads one
  user through Supabase Auth every 6 hours (05:23, 11:23, 17:23 and 23:23
  UTC) on its own timer (`SCHEDULED_JOBS_IN_PROCESS`) and logs
  `[keep-alive] Supabase Auth answered in N ms`. It goes through Auth, so
  switching Supabase's Data API off does not stop it
  ([scheduled-jobs-in-process.md](scheduled-jobs-in-process.md#the-supabase-keep-alive)).
- **Alarms**, emailed through SNS: the instance's EC2 status checks and burst
  CPU it is billed for, and a health check on the box every 5 minutes
  (Postgres up, PostgREST ready, disks under 80%, 100 MB of memory free) that
  emails when the answer changes.

## Costs

On demand in us-west-2, from the EC2 and VPC price lists on 2026-12-01:

| Item | Per month |
|---|---|
| EC2 t3a.micro | $6.86 |
| EBS, 8 GB system and 10 GB database, gp3 | $1.44 |
| Elastic IP (public IPv4) | $3.65 |
| Snapshots of the database volume (incremental, about 3 GB) | about $0.15 |
| Parameter Store, 2 alarms, SNS email, data out under 100 GB | $0 |
| **Total** | **about $12.10** |

The credits pay it. RDS would have been about $21.70 (db.t4g.micro alone is
$11.68). A t4g instance would save $0.73 a month, but PostgREST's 14.x line,
the major Supabase runs, ships its static Linux build for x86-64 only.

## Setup

Once, by the owner: the AWS console checklist (MFA on root and on the admin
user, the budget), then on the Mac `aws login --profile boilerindy` as the
admin user (region `us-west-2`), `brew install postgresql@17` and
`brew install --cask session-manager-plugin`.

### 1. The secrets

```bash
infra/aws-data-api/data-api.sh secrets
```

Makes the three random secrets (64 URL-safe characters each) and the service
key signed with the JWT secret. An existing one is kept, so it is safe to run
again.

### 2. The stack

```bash
ALARM_EMAIL=<address> AZ=us-west-2a infra/aws-data-api/data-api.sh plan
infra/aws-data-api/data-api.sh apply
```

`plan` makes a change set and lists it; `apply` runs it and waits (about 10
minutes, most of it the instance's first boot:
`/var/log/boilerindy-first-boot.log` on the instance).

- `DbMaxRows` must equal Supabase's "Max rows" (Integrations, Data API,
  Settings), 1000 by default: add `OVERRIDES="DbMaxRows=<n>"` to a plan if it
  differs, then `data-api.sh run 'systemctl restart postgrest'`.
- Confirm the SNS subscription in the email AWS sends to `ALARM_EMAIL`.
- In Cloudflare, add an A record `data` pointing at the stack's `PublicIp`
  output, **DNS only** (never proxied, like the rest of boilerindy.app). Caddy
  waits for the record (asking 1.1.1.1), then gets its certificate on its own.
  A resolver that looked the name up before the record existed keeps "no such
  name" for up to 30 minutes (the zone's SOA minimum): on 2026-12-01 the VPC's
  resolver and the Mac's VPN DNS both did, so add the record first and test
  with `curl --resolve data.boilerindy.app:443:<PublicIp>` meanwhile.

### 3. The database

Keep a tunnel open in one Terminal tab:

```bash
infra/aws-data-api/data-api.sh tunnel
```

and in another:

```bash
infra/aws-data-api/data-api.sh psql -f db/aws/bootstrap.sql
infra/aws-data-api/data-api.sh authenticator-password
infra/aws-data-api/data-api.sh dump
infra/aws-data-api/data-api.sh restore <the file dump printed>
infra/aws-data-api/data-api.sh psql -f db/supabase-retention.sql
```

- `dump` asks for Supabase's database password at a hidden prompt (the
  password only, never a URL) and writes a custom-format dump of `public` to
  `~/.local/share/boilerindy-data-api/` (mode 700). It also prints the
  settings this setup mirrors (locale, role timeouts). The dump holds every
  student's data: delete it once it is loaded and checked.
- `restore` runs the bootstrap, then `pg_restore --clean --if-exists
  --single-transaction` (all or nothing, so a failed reload leaves the
  previous copy), then the bootstrap again for the restored tables' grants,
  then `db/aws/check.sql`.
- `db/supabase-retention.sql` schedules the 10 cleanup jobs in pg_cron. On
  Supabase, a dashboard setting also runs `rls_auto_enable` (it came over in
  the dump) from an event trigger; here nothing calls it, and
  `test/rlsCoverage.test.mjs` keeps every new table's RLS on instead.

### 4. Checks

```bash
infra/aws-data-api/data-api.sh probe users nokey   # 401 without a key, over valid TLS
infra/aws-data-api/data-api.sh probe users         # 200 and the row count
nc -z -G 5 data.boilerindy.app 5432                # fails: no database port outside
```

### 5. A local end-to-end test

Run the API locally against the data API, with the scheduled jobs and the push
ticks off, so a local server never sends a reminder or runs a re-sync:

```bash
infra/aws-data-api/data-api.sh env-file ~/.local/share/boilerindy-data-api/data-api.env
PUSH_TICKS_IN_PROCESS=off SCHEDULED_JOBS_IN_PROCESS=off CAMPUS_ALERT_PUSH=off SENTRY_DSN= node --env-file=.env --env-file=$HOME/.local/share/boilerindy-data-api/data-api.env server.mjs
```

The boot log says `Database: tables and RPCs at https://data.boilerindy.app/rest/v1/
(DATA_API_URL), Auth and Storage at Supabase`, and
`curl -s localhost:3000/api/health/db` answers `{"ok":true}`. With the
frontend's dev server, sign in, then open the schedule, tasks, events,
dining, the marketplace and the board, and join a study group
(`join_study_group`). Writes land on the test copy, which the cutover
replaces.

## The cutover

At a quiet hour, 09:00 to 12:00 UTC (early morning at Purdue), with the tunnel
open. About 15 minutes:

1. `data-api.sh snapshot "before the cutover"`, note the time, then
   `data-api.sh dump` and `data-api.sh restore <file>` (seconds for 30 MB).
2. On Render, set `DATA_API_URL=https://data.boilerindy.app` and
   `DATA_API_SERVICE_KEY` in **one** change, since each save deploys:
   `data-api.sh copy-key` puts the key on the clipboard for the dashboard.
3. Check, as in [data-api.md](data-api.md) "Checking it after setting them":
   the boot line names the data API; `/api/health/db` answers 200 (UptimeRobot
   watches it); no `[session] user_sessions is not available` line; a real
   sign-in on the website and in the app; then the next `[resync]` at :17,
   the next `[campus-events] run:` slot and the push ticks.
4. Writes between the dump and the deploy are lost. Compare
   `data-api.sh counts supabase` with `data-api.sh counts`: the busy tables
   (`user_sessions`, `calendar_items`, `users`, `push_deliveries`) should
   match, or differ only by rows written in the gap.
5. The admin scripts in `scripts/` follow both variables too. Keep them in
   `~/.local/share/boilerindy-data-api/data-api.env` (`data-api.sh env-file`)
   and run a script with
   `node --env-file=$HOME/.local/share/boilerindy-data-api/data-api.env scripts/<name>.mjs`;
   in `.env` they would point `pnpm run dev` at production's tables as well.

**Done** after a day of clean Render logs (no `[database]` or `[unhandled]`
lines), working sign-ins and a green UptimeRobot monitor.

**Rolling back**, in the first hours: unset both variables on Render, and the
API reads Supabase again at once. First, in Supabase's Data API (Integrations,
Data API), check it is switched on and expose `public` again under Settings, or
those reads fail too: since 2026-12-05 it exposes only an empty `api` schema,
which keeps its PostgREST from logging `schema "pg_pgrst_no_exposed_schemas"
does not exist` every 30 seconds. Rows written to the instance since the cutover are not on Supabase: copy
the changed tables back (`pg_dump --data-only` through the tunnel) before
leaving it for good.

## Running it

- **Health.** `data-api.sh probe` from anywhere; on the instance,
  `data-api.sh run 'systemctl is-active postgresql-boilerindy postgrest caddy'`
  and `data-api.sh run 'journalctl -u postgrest -u postgresql-boilerindy -n 50 --no-pager'`.
  Caddy's error lines carry the failed request's URL and headers but no key:
  Caddy hides `Authorization` and the cookies, and a filter in the Caddyfile
  deletes the `apikey` header. The URL can hold a user's id, so read Caddy's
  journal in `data-api.sh shell` rather than through `run`, whose output
  Systems Manager keeps. What to do when something is down:
  [database-outage.md](database-outage.md#recovering).
- **Restart.** `data-api.sh run 'systemctl restart postgrest'` (or `caddy`,
  or `postgresql-boilerindy`); the whole instance with `systemctl reboot`,
  about a minute.
- **A new db/ file** (a migration) goes to the instance after the cutover,
  not to Supabase's SQL Editor: `data-api.sh psql -f db/<file>.sql`, then
  `data-api.sh psql -f db/aws/bootstrap.sql` for the grants (and the
  PostgREST schema reload), and `db/aws/check.sql` to prove it.
- **Updates.** Ubuntu's unattended upgrades install security updates every
  day, Postgres's minor releases from its own repository included, and reboot
  at 09:30 UTC when an update needs it.
- **PostgREST or Caddy upgrades.** The first boot installs pinned versions
  checked against their SHA-256 digests. To move one: on the instance, fetch
  the new release, check its digest against the one GitHub lists, replace the
  binary in `/usr/local/bin`, and restart the service; then update the
  version and digest in the template so a new instance gets the same.
- **Rotating a secret.** Delete the parameter and run `data-api.sh secrets`
  again. The JWT secret: delete `service-key` too, so a new key is signed,
  restart PostgREST and set the new `DATA_API_SERVICE_KEY` on Render (one
  change). The authenticator password: `data-api.sh authenticator-password`,
  then restart PostgREST. The postgres password:
  `data-api.sh run` an `alter role postgres password` as on the first boot.
- **Snapshots and restores.** The snapshot policy keeps 24 hourly and 7 daily
  snapshots of the database volume; `data-api.sh snapshot` takes one by hand.
  To restore: stop Postgres (`systemctl stop postgresql-boilerindy`), make a
  volume from the snapshot in the same zone, swap it for the database volume
  at `/dev/sdf`, and start Postgres; it recovers as after a crash. A deploy
  then shows the swap as drift on `DataVolume`.
- **The instance is replaceable.** The database lives on `DataVolume`, so a
  new instance finds it, mounts it at `/srv/postgres` and starts on the same
  data; only a new `ImageId` replaces the instance, so leave it be. The
  first-boot script (`UserData` in the template) runs on a new instance
  only, and a change to it makes the next `apply` stop and start the running
  one (a minute or two offline): make the same change on the running
  instance with `data-api.sh run` when it lands, and apply at a quiet hour.
- **Removing it.** Delete the stack. The database volume leaves a final
  snapshot, which costs storage until deleted, and the Parameter Store
  secrets stay until deleted by hand.
