# The data API on AWS: RDS behind PostgREST

The tables and database functions on PostgreSQL 17 in Amazon RDS, in us-west-2
next to the Render API in Oregon, served by a self-hosted PostgREST at
`https://data.boilerindy.app/rest/v1/`, while sign-in (Supabase Auth) and the
marketplace photos (Supabase Storage) stay on Supabase's Free plan. This is the
runbook: what runs where and what it costs, the setup, the cutover and its
rollback, and running it day to day. The API's side of the move, the
`DATA_API_URL` and `DATA_API_SERVICE_KEY` variables, is in
[data-api.md](data-api.md).

## What runs where

```text
Render API (Oregon)   DATA_API_URL=https://data.boilerindy.app, DATA_API_SERVICE_KEY
  | HTTPS, the service key on every request
  v
EC2 t3a.nano with an Elastic IP, public subnet, us-west-2
  Caddy on :443 (Let's Encrypt): /rest/v1/* to PostgREST, anything else 404
  PostgREST 14.18 on 127.0.0.1:3000, logged in as authenticator
  | TLS, port 5432, from this instance's security group only
  v
RDS PostgreSQL 17, db.t4g.micro, 20 GB gp3 growing to 50 GB, private subnets,
backups kept 7 days, pg_cron for the retention jobs
```

All of it is one CloudFormation stack, `boilerindy-data-api`, from
[infra/aws-data-api/template.yaml](../infra/aws-data-api/template.yaml), and
[infra/aws-data-api/data-api.sh](../infra/aws-data-api/data-api.sh) drives it
from a Mac (run it with no argument for its commands).

- **No way in but HTTPS.** The database has no public address, and its
  security group takes Postgres only from the instance's. The instance has no
  SSH port: administration goes through Session Manager (`data-api.sh shell`,
  `data-api.sh run`, and `data-api.sh tunnel` for psql to the database).
- **401 without the key.** PostgREST runs without `db-anon-role`, so a request
  without a valid service key is refused before it reaches the database. The
  roles `anon` and `authenticated` exist, with nothing granted, for the
  `GRANT` and `REVOKE` lines in `db/` files.
- **service_role and row level security.** Every public table keeps row level
  security on with no policy for `anon` or `authenticated`, as on Supabase. On
  Supabase, `service_role` gets through with BYPASSRLS; on RDS the master user
  can neither hold nor grant it, so each public table gets one permissive
  policy, `service_role_all`, for `service_role` alone
  ([db/aws/bootstrap.sql](../db/aws/bootstrap.sql), checked by
  [db/aws/check.sql](../db/aws/check.sql) and in CI).
- **Secrets.** The RDS master password is RDS-managed in Secrets Manager (RDS
  rotates it every 7 days; `data-api.sh` reads it each time). PostgREST's JWT
  secret, the `authenticator` role's password and the service key are
  SecureString parameters under `/boilerindy/data-api/`, and the instance
  reads the first two each time PostgREST starts. None is in the template,
  the repo or a log.
- **The SQL cleanup jobs.** The 10 jobs in `db/supabase-retention.sql` run in
  RDS's pg_cron, as the master user, in database `postgres`.
- **Alarms**, emailed through SNS: RDS freeable memory, free storage, CPU
  credits and connections, the instance's status checks, and burst CPU the
  instance is billed for.

## Costs

On demand in us-west-2, from the RDS, EC2 and VPC price lists on 2026-12-01:

| Item | Per month |
|---|---|
| RDS db.t4g.micro, single-AZ | $11.68 |
| RDS storage, 20 GB gp3 | $2.30 |
| EC2 t3a.nano | $3.43 |
| EBS, 8 GB gp3 | $0.64 |
| Elastic IP (public IPv4) | $3.65 |
| Secrets Manager, the master password | $0.40 |
| Backups (free up to the 20 GB of storage), Parameter Store, 6 alarms, SNS email | $0 |
| **Total** | **about $22** |

The credits pay it. Data out to the internet is free up to 100 GB a month,
far more than the API moves. A t4g instance would save $0.36 a month, but
PostgREST's 14.x line, the major Supabase runs, ships its static Linux build
for x86-64 only.

## Setup

Once, by the owner: the AWS console checklist (MFA on root, an admin user, the
budget), then on the Mac `aws login --profile boilerindy` (region
`us-west-2`), `brew install postgresql@17` and
`brew install --cask session-manager-plugin`.

### 1. The secrets

```bash
infra/aws-data-api/data-api.sh secrets
```

Makes `/boilerindy/data-api/jwt-secret` and `authenticator-password` (64
random URL-safe characters each) and `service-key`, the JWT the API sends.
An existing one is kept, so it is safe to run again.

### 2. The stack

Pick a zone where both the instance and the database type are offered, and a
second zone (an RDS subnet group needs two):

```bash
aws ec2 describe-instance-type-offerings --profile boilerindy --location-type availability-zone --filters Name=instance-type,Values=t3a.nano --query 'InstanceTypeOfferings[].Location'
```

Then make the change set, read it, and run it (about 15 minutes):

```bash
ALARM_EMAIL=<address> AZ=us-west-2a AZ2=us-west-2b infra/aws-data-api/data-api.sh plan
infra/aws-data-api/data-api.sh apply
```

- `DbMaxRows` must equal Supabase's "Max rows" (Integrations, Data API,
  Settings), 1000 by default: add `OVERRIDES="DbMaxRows=<n>"` to the plan if
  it differs.
- The first plan creates the database without deletion protection, so a failed
  first create can still roll back. Step 4 turns it on.
- Confirm the SNS subscription in the email AWS sends to `ALARM_EMAIL`.
- In Cloudflare, add an A record `data` pointing at the stack's `PublicIp`
  output, **DNS only** (never proxied, like the rest of boilerindy.app). Caddy
  waits for the record, then gets its certificate on its own.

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
infra/aws-data-api/data-api.sh psql -c 'create extension if not exists pg_cron'
infra/aws-data-api/data-api.sh psql -f db/supabase-retention.sql
```

- `dump` asks for Supabase's database password at a hidden prompt (the
  password only, never a URL) and writes a custom-format dump of `public` to
  `~/.local/share/boilerindy-data-api/` (mode 700). The dump holds every
  student's data: delete it once it is loaded.
- `restore` runs the bootstrap, then `pg_restore --clean --if-exists
  --single-transaction` (all or nothing, so a failed reload leaves the
  previous copy), then the bootstrap again for the restored tables' grants
  and policies, then `db/aws/check.sql`.
- The roles' session settings mirror Supabase's (`db/aws/role-settings.sql`,
  which `dump` prints).

### 4. Checks

```bash
infra/aws-data-api/data-api.sh probe users nokey   # 401 without a key, over valid TLS
infra/aws-data-api/data-api.sh probe users         # 200 and the row count, through RLS
aws rds describe-db-instances --profile boilerindy --db-instance-identifier boilerindy-data --query 'DBInstances[0].PubliclyAccessible'
```

The last one answers `false`, and `nc -z -G 5 <DatabaseEndpoint> 5432` from
the Mac fails. Then turn on deletion protection:

```bash
OVERRIDES="DeletionProtection=true" infra/aws-data-api/data-api.sh plan
infra/aws-data-api/data-api.sh apply
```

### 5. A local end-to-end test

Run the API locally against the data API with the scheduled jobs and the
push ticks off, so a local server never sends a reminder or writes a
re-sync:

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

At a quiet hour, 09:00 to 12:00 UTC (early morning at Purdue). About 15
minutes, with the tunnel open:

1. Note the time, then `data-api.sh dump`, then `data-api.sh restore <file>`
   (about a minute for 30 MB).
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
5. Add both variables to the local `.env` as well: the admin scripts in
   `scripts/` follow them.

**Done** after a day of clean Render logs (no `[database]` or `[unhandled]`
lines), working sign-ins and a green UptimeRobot monitor.

**Rolling back**, in the first hours: unset both variables on Render, and the
API reads Supabase again at once. Rows written to RDS since the cutover are
not on Supabase: copy the changed tables back (`pg_dump --data-only` from RDS
through the tunnel) before leaving RDS for good.

## Running it

- **Health.** `data-api.sh probe` from anywhere; on the instance,
  `data-api.sh run 'systemctl is-active postgrest caddy'` and
  `data-api.sh run 'journalctl -u postgrest -u caddy -n 50 --no-pager'`.
- **Restart.** `data-api.sh run 'systemctl restart postgrest'` (or `caddy`).
  The database: RDS console, Actions, Reboot, about a minute.
- **A new db/ file** (a migration) goes to RDS after the cutover, not to
  Supabase's SQL Editor: `data-api.sh psql -f db/<file>.sql`, then
  `data-api.sh psql -f db/aws/bootstrap.sql` for the new table's grants and
  policy (and the PostgREST schema reload), and `db/aws/check.sql` to prove
  it. A new pg_cron job's file runs the same way.
- **Updates.** The instance installs security updates every day
  (`dnf-automatic`). A kernel update needs a reboot to apply: once a month,
  `data-api.sh run 'dnf needs-restarting -r'` says whether one is due, and
  `data-api.sh run 'systemctl reboot'` does it (about a minute down, at a
  quiet hour). RDS applies minor versions in its window, Sundays 09:00 to
  09:30 UTC.
- **PostgREST or Caddy upgrades.** The first boot installs pinned versions
  checked against their SHA-256 digests. To move one: on the instance, fetch
  the new release, check its digest against the one GitHub lists, replace the
  binary in `/usr/local/bin`, and restart the service; then update the
  version and digest in the template so a new instance gets the same.
- **Rotating a secret.** Delete the parameter, run `data-api.sh secrets`
  again, then: for the JWT secret, delete `service-key` too, so a new key is
  signed, restart PostgREST and set the new `DATA_API_SERVICE_KEY` on Render
  (one change); for the authenticator password, run
  `data-api.sh authenticator-password` and restart PostgREST.
- **Restoring a backup.** RDS console, Automated backups, Restore to point in
  time, into a new instance in the stack's subnet group and database security
  group; then point `/boilerindy/data-api/db-host` at its endpoint and restart
  PostgREST. Up to 7 days back.
- **Removing it.** Turn deletion protection off
  (`OVERRIDES="DeletionProtection=false"`, plan, apply), then delete the stack. The
  database leaves a final snapshot, which costs storage until it is deleted.
  The Parameter Store secrets stay until deleted by hand.
