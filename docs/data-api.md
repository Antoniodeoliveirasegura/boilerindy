# The data API: the tables apart from Supabase

Two variables, `DATA_API_URL` and `DATA_API_SERVICE_KEY`, send the API's
tables and database functions to a PostgREST other than Supabase's, while
sign-in (Supabase Auth) and the marketplace photos (Supabase Storage) stay on
Supabase. Both are unset in production, which changes nothing. They exist so
that moving only the data off Supabase's Nano instance (the plan of
2026-11-30: a database on AWS behind PostgREST, next to Render) is a
configuration change rather than a code change.

## What goes where

| Call | Variables unset | Variables set |
|---|---|---|
| A table (`.from()`) or a database function (`.rpc()`), from any module | `SUPABASE_URL/rest/v1/`, with the service role key | `DATA_API_URL/rest/v1/`, with `DATA_API_SERVICE_KEY` |
| Auth: `auth.admin.*` and `auth.getUser` (`src/routes/auth.mjs`, `src/purdueIdentity.mjs`, the keep-alive in `src/scheduledJobs.mjs`) and the password check (`verifySupabasePassword` in `server.mjs`) | Supabase | Supabase |
| Storage: the marketplace photos (`src/marketplacePhotos.mjs`) | Supabase | Supabase |

`server.mjs` still builds one supabase-js client (`createServerClient` in
`src/dataApi.mjs`). supabase-js sends tables and functions to `<url>/rest/v1/`,
Auth to `<url>/auth/v1/` and Storage to `<url>/storage/v1/`, so with both
variables set, the client's fetch sends each `/rest/v1/` request to the data
API with its key, and passes every other request on to Supabase untouched.

Why one client rather than a second one for the data: the split follows the
request's path, which is exactly the line the move draws. A table call from any
module goes to the data API, the modules that also use Auth or Storage
included, and an Auth or Storage call can never reach it. With two clients,
every module would have to pick the right one, and a wrong pick would only show
on the day the variables are set, since with them unset both would be the same
client.

What follows the tables:

- `GET /api/health/db`, the database probe the UptimeRobot alarm watches
  ([database-outage.md](database-outage.md)), reads `users` through the data
  API, so the alarm watches the database the tables are in.
- The session store (`user_sessions`) and every other table.
- The admin scripts in `scripts/` that read or write tables build their client
  with `createServerClient` too, and `confirmWriteTarget` names the data API's
  host before a write. The photo cleanup
  (`scripts/cleanup-marketplace-photos.mjs`) lists Storage on Supabase and
  checks the listings through the data API, so it never sees a stale copy of
  them. `scripts/test-marketplace-photo-storage.mjs` touches only Storage and
  is unchanged.

## The settings

- `DATA_API_URL`: the base URL, as `SUPABASE_URL` is for Supabase. PostgREST
  must answer at `<DATA_API_URL>/rest/v1/`. Only `https://`, or `http://` to
  `localhost`, `127.0.0.1` or `[::1]` for a local test, since the key goes with
  every request.
- `DATA_API_SERVICE_KEY`: a key that PostgREST accepts as the `service_role`
  (a JWT signed with its secret, as Supabase's service role key is). It is sent
  as both `apikey` and `Authorization: Bearer`, and never to Supabase; the
  Supabase key is never sent to the data API.
- Both or neither. One without the other stops the server at boot with an
  error naming the missing one, so a typo can never leave the data half on each
  database. On Render the deploy fails and the previous one keeps serving.

Setting up the data API itself (the database, PostgREST, and the roles `anon`,
`authenticated`, `service_role` and `authenticator`) and copying the rows
across are separate steps, done before the variables are set.
[aws-data-api.md](aws-data-api.md) is the runbook for the one on AWS:
Postgres and PostgREST on one EC2 instance at `https://data.boilerindy.app`.

## Checking it after setting them

- The boot log says
  `Database: tables and RPCs at https://<host>/rest/v1/ (DATA_API_URL), Auth and Storage at Supabase`
  instead of `Database: Supabase`.
- `curl -s https://boilerindy-api.onrender.com/api/health/db` answers 200
  `{"ok":true}`.
- The boot log has no `[session] user_sessions is not available` warning. A
  key the data API refuses would otherwise put the sessions in memory, which
  signs every student out on each restart.
- A sign-in works end to end: Auth on Supabase, the session and the `users`
  row on the data API.

## Going back

Unset both and redeploy: every request goes to Supabase again. First, in
Supabase's Data API (Integrations, Data API), check it is switched on and
expose `public` again under Settings, or those requests fail: since 2026-12-05
it exposes only an empty `api` schema. Rows written to the data API in the meantime
are not on Supabase, so copy them back before going back for good.
