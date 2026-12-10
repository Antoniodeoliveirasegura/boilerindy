# BoilerIndy

BoilerIndy is a campus services web application for Purdue University Indianapolis. It combines a Node.js/Express backend with a React + Vite frontend, integrating Supabase, Purdue authentication, campus schedules, dining, transit, board, and an AI campus assistant.

---

## Repository structure

```
boilerindy/
├── server.mjs                  # Express backend entry point
├── src/                        # Backend modules imported by server.mjs
│   ├── scheduleSync.mjs            # Purdue schedule import + recurrence expansion
│   ├── icsFeed.mjs                 # Subscribable .ics calendar feed builder
│   ├── nutrisliceDining.mjs        # Dining data (Nutrislice API)
│   ├── boardProfanity.mjs          # Board content moderation
│   ├── gradeTracker.mjs            # Grade tracker + degree planner logic
│   ├── advertiser*.mjs             # Advertiser portal (auth, campaigns, ad serving, admin)
│   └── …                           # analytics, rate limiting, email, password hashing, etc.
├── test/                       # Backend unit tests (node:test) - one *.test.mjs per module
├── e2e/                        # Playwright end-to-end tests
├── db/                         # SQL schema/migrations (where each one runs: Database setup)
│   ├── supabase-schema.sql         # Core DB schema (run once)
│   ├── supabase-board-only.sql     # Board tables
│   ├── supabase-user-tasks.sql     # User tasks
│   └── …                           # calendar feed, lost & found, dashboard, advertiser, analytics
├── scripts/                    # Admin / maintenance CLI scripts
├── infra/aws-data-api/         # The AWS stack that serves production's tables (docs/aws-data-api.md)
├── docs/                       # Feature & ops documentation (index: docs/README.md)
├── .env.example                # Backend env template - copy to .env
└── boilerindy-react/           # React + Vite frontend
    ├── src/
    │   ├── pages/                  # Route-level page components
    │   ├── components/             # Layout, navbar, auth guards
    │   ├── context/                # Auth and theme context
    │   └── lib/                    # API helpers, Supabase client, utilities
    ├── vite.config.js              # Vite config with dev proxy
    └── .env.example                # Frontend env template - copy to .env
```

**Branches:**
- `main` - production (deployed to Vercel + Render)
- `develop` - local development and testing

---

## Local Development Setup

This section explains how to run the full stack (frontend + backend) on your own machine. No hosted dev backend is needed - the backend runs locally and Vite proxies all API calls to it automatically.

### Prerequisites

- **Node.js 22 (22.22.2 or newer) or Node.js 24 (24.15 or newer)** - check with `node -v`. Use Node 22: both `.nvmrc` files (repo root and `boilerindy-react/`) hold just `22`, so CI and the Render backend follow the newest 22.x release. Vercel is the one exception and still builds the frontend on Node 24.x, which CI does not run (see Production deployment). Install Node 22 from [nodejs.org](https://nodejs.org) or run `nvm install` in either folder, which downloads and selects the newest 22.x. `nvm use` never downloads one: it switches to the newest 22.x already on your machine even when that is older than 22.22.2, and CI cannot catch this because it always runs the newest 22.x. So run `nvm install` rather than `nvm use` in the repo, again after each Node 22 release, and confirm `node -v` prints 22.22.2 or newer. nvm keeps global packages per Node version, so a pnpm installed with `npm install -g` stays behind on the old 22.x: run `nvm install --reinstall-packages-from=current` to copy it to the new one, or install pnpm again. Both `package.json` files declare the supported range, `^22.22.2 || ^24.15.0`, in `engines` (jsdom 30 sets that floor). A pnpm 11 installed with npm runs on your Node and fails to start on Node older than 22.13; the standalone pnpm from pnpm's install script bundles its own Node and starts anyway. When pnpm does start on a Node outside the range, pnpm 11.6 prints an `Unsupported engine` warning on `pnpm install` and `pnpm run` and carries on, and your scripts run on that Node; pnpm's docs say a project `engines` mismatch should fail the install, so do not rely on that warning.
- **pnpm 11 or newer** - see [pnpm.io/installation](https://pnpm.io/installation). Both `package.json` files pin `pnpm@11.6.0` in `packageManager`, and pnpm 11+ downloads and runs that exact version on its own. Do not install dependencies with npm: it ignores `pnpm-lock.yaml`, resolves fresh versions and writes a `package-lock.json`, so your tree would no longer match CI or production.
- **Supabase project** - you and your teammate share the same Supabase project. Get the credentials from the project owner or the Supabase dashboard.

---

### 1. Clone the repo and switch to develop

```bash
git clone https://github.com/Antoniodeoliveirasegura/boilerindy.git
cd boilerindy
git checkout develop
```

---

### 2. Install backend dependencies

From the **repo root**:

```bash
pnpm install --frozen-lockfile
```

---

### 3. Set up the backend `.env`

```bash
# macOS / Linux
cp .env.example .env

# Windows
copy .env.example .env
```

Open `.env` and fill in the values:

| Variable | Where to get it |
|---|---|
| `SUPABASE_URL` | Supabase dashboard → Settings → API → Project URL |
| `SUPABASE_SERVICE_ROLE_KEY` | Supabase dashboard → Settings → API → service_role key |
| `SUPABASE_ANON_KEY` | Supabase dashboard → Settings → API → anon (public) key |
| `DATA_API_URL`, `DATA_API_SERVICE_KEY` | Production sets both: its tables and RPCs have lived on the AWS data API at `https://data.boilerindy.app` since 2026-12-01 ([docs/aws-data-api.md](docs/aws-data-api.md)). Leave both unset in `.env` for local development, which then uses the Supabase project's own copy of the tables, frozen at the move and not production's; the admin scripts get them from a file of their own (see Useful commands). Set together, the tables and RPCs go to the PostgREST at `<DATA_API_URL>/rest/v1/` (https, or http to localhost only) with that service_role key, while sign-in and the marketplace photos stay on Supabase; the admin scripts follow. One without the other stops the server at boot. See [docs/data-api.md](docs/data-api.md) |
| `SESSION_SECRET` | Any long random string (e.g. `openssl rand -hex 32`) |
| `GROQ_API_KEY` | [console.groq.com](https://console.groq.com) → API Keys (starts with `gsk_`). This is Groq, not xAI's Grok. Optional `GROQ_MODEL` picks the model (default `openai/gpt-oss-120b`); optional `GROQ_FALLBACK_MODEL` is retried once when that model answers 429 or a 5xx (default `openai/gpt-oss-20b`, empty turns it off) |
| `PORT` | Leave as `3000` |
| `HOST` | Leave as `127.0.0.1` |
| `CLIENT_APP_URL` | Leave as `http://localhost:5173` |
| `PURDUE_AUTH_MODE` | Leave as `mock` for local dev |
| `DEV_PURDUE_EMAIL` | Any `@purdue.edu` address, used on the mock link screen |
| `PURDUE_CALENDAR_AUTOMATION` | Leave as `0`. Dev-only: `1` lets the server open a local browser to capture your UniTime schedule URL; it cannot work on Render |
| `PURDUE_UNITIME_PERSONAL_SCHEDULE_URL` | Leave blank to open the default UniTime personal schedule page |
| `NATIVE_APP_SCHEME` | Optional. URL scheme the native app registers (default `boilerindyapp`); the Purdue link handoff returns to `<scheme>://purdue-linked`. See [docs/purdue-link.md](docs/purdue-link.md) |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | Optional. `pnpm run vapid:generate` prints a pair; leave blank to keep push notifications off. See [docs/push-notifications.md](docs/push-notifications.md) |
| `PUSH_CRON_SECRET` | Optional. Bearer token the Supabase cron jobs use to trigger deadline reminders, the hourly calendar re-sync and the shared campus events ingest; blank disables all three endpoints. See [docs/source-resync.md](docs/source-resync.md) and [docs/campus-events-ingest.md](docs/campus-events-ingest.md) |
| `PUSH_TICKS_IN_PROCESS` | `off` (default; only `on`, `1` or `true` turn it on). On, this process runs the reminder run every 5 minutes and the fast tick every minute on its own timers, so the pg_cron jobs of steps 30 and 57 can be paused and the database left idle between requests. Needs no `PUSH_CRON_SECRET`. See [docs/push-notifications.md](docs/push-notifications.md#running-the-ticks-in-the-api-process) |
| `SCHEDULED_JOBS_IN_PROCESS` | `off` (default; only `on`, `1` or `true` turn it on). On, this process runs the calendar re-sync at minute 17 of every hour and the shared campus events ingest at 00:41, 06:41, 12:41 and 18:41 UTC on its own timers, the slots of their pg_cron jobs, so the jobs of steps 32 and 44 can be paused and no running job carries `PUSH_CRON_SECRET`. It also reads one user through Supabase Auth every 6 hours (05:23, 11:23, 17:23 and 23:23 UTC), so the Supabase Free project, which since the move to the data API serves only sign-in and the marketplace photos, is not paused for inactivity in a quiet week. With `CAMPUS_EVENTS_CAMPUS_BORD` on, it also reads Campus Bord once a day at 11:15 in Indianapolis, unless `CAMPUS_BORD_RELAY_SECRET` hands that read to GitHub. Needs no `PUSH_CRON_SECRET`. See [docs/scheduled-jobs-in-process.md](docs/scheduled-jobs-in-process.md) |
| `SENTRY_DSN` | Optional. Node project DSN from sentry.io; blank keeps error tracking off (zero events locally). See [docs/error-tracking.md](docs/error-tracking.md) |

> **Note:** `GROQ_API_KEY` is optional. If omitted, the campus assistant replies with an offline notice, board AI suggestions return a 503, new posts are not auto-tagged, and everything else works.

<details>
<summary><strong>Advanced variables</strong> (everything else the server reads)</summary>

The table above is what a local run needs. These have working defaults, so set
them only when the default is wrong for your deployment. Each one is also in
[`.env.example`](.env.example) with a longer comment, and
[`test/envExample.test.mjs`](test/envExample.test.mjs) fails the build if the
code starts reading a name that file does not list (issue #210).

| Variable | What it changes |
|---|---|
| `NODE_ENV` | `production`, `development` or `test`. Any other value stops the server at boot rather than running a half-production configuration. Unset means development |
| `TRUST_PROXY` | `1` trusts the `X-Forwarded-For` chain outside production, so `req.ip` is the real client and rate-limit buckets are per client. Production always trusts the proxy |
| `BACKEND_PUBLIC_URL` | Public base URL the backend uses for links to itself. Defaults to `BETTER_AUTH_URL`, then `http://HOST:PORT` |
| `PURDUE_CAS_LOGIN_URL`, `PURDUE_CAS_VALIDATE_URL` | Required when `PURDUE_AUTH_MODE=cas`; not read in `mock` mode |
| `ADMIN_EMAILS` | Comma-separated addresses that get the admin pages and the moderation routes. Whichever account holds a listed address is an admin, so no password sign-up (403 `email-reserved`) and no Settings email change (400) may take one; a new account for one needs a Google sign-in. List only addresses whose account already exists and is yours |
| `APPLE_TEAM_ID`, `APPLE_SIGN_IN_KEY_ID`, `APPLE_SIGN_IN_PRIVATE_KEY`, `APPLE_SIGN_IN_SERVICES_ID` | Needed for the App Store release: deleting an account revokes the Sign in with Apple token the native app sends, as Apple asks. The Team ID, the Key ID and `.p8` contents of a key with Sign in with Apple enabled, and the Services ID listed first in Supabase's Apple provider, all from the Apple Developer account. Blank, deletion still works and its answer says the token was not revoked. See [docs/sign-in-with-apple.md](docs/sign-in-with-apple.md) |
| `DEMO_CALENDARS` | `on` (default; only `off`, `0` or `false` turn it off). The demo Purdue timetable and Brightspace calendar for the App Review account: `<origin>/api/demo/calendars/purdue-timetable.ics` and `<origin>/api/demo/calendars/brightspace.ics`, with `<origin>` either `CLIENT_APP_URL` or `BACKEND_PUBLIC_URL`. Pasted into Setup, either link fills only the account that added it, from a feed the server builds itself with no fetch. Off, new demo links are refused, those already added fail their sync, and both links answer 404. See [docs/demo-calendars.md](docs/demo-calendars.md) |
| `BOARD_BLOCKED_WORDS` | Extra comma-separated blocked words for the community text filter (board, guide, lost and found, study groups, marketplace, friend bio), added to the built-in list. Read once at first use |
| `MARKETPLACE_PHOTO_REVIEW` | `off` (default; only `on`, `1` or `true` turn it on). When on, a marketplace listing posted with photos, or an edit that adds a photo, waits for an admin on the Photo review page (`/admin/photos`): until then only the seller and admins get its photo URLs, and other students see a placeholder. Run step 46 below first. See [docs/moderation.md](docs/moderation.md#photo-review) |
| `RATE_LIMIT_ENABLED`, `RATE_LIMIT_<NAME>_MAX`, `RATE_LIMIT_<NAME>_WINDOW_MS` | Master switch and per-bucket tuning. See [docs/RATE_LIMITS.md](docs/RATE_LIMITS.md) for the bucket names |
| `RESEND_API_KEY`, `RESEND_FROM`, `MAIL_REPLY_TO`, `MAIL_POSTAL_ADDRESS` | Outbound email: advertiser password resets, the Purdue email verification codes (issue #181), the two-step sign-in codes and the heads-up to `abuse@boilerindy.app` about each new content report (spaced out, see [docs/moderation.md](docs/moderation.md#new-report-alerts)), on the same sender; blank keeps email off, and a production code request then answers 503 while a report alert is skipped and logged |
| `LOGIN_TWO_FACTOR` | `off` (default; only `on`, `1` or `true` turn it on). When on, email + password sign-in and sign-up wait on an emailed 6-digit code; "Trust this device" skips it for 30 days; Google sign-in skips it. Needs step 41 below and, in production, `RESEND_*` with a domain that delivers to students. Locally without `RESEND_*`, the code prints to the server console |
| `LOGIN_TWO_FACTOR_SYNC_GATE` | `off` (default) until the native app has a code screen. When `on`, `POST /api/auth/supabase-sync` refuses password-only Supabase tokens, so the code cannot be skipped |
| `PASSKEY_SIGN_IN` | `off` (default; only `on`, `1` or `true` turn it on). When on, a Supabase token from a passkey sign-in (`amr` method `passkey`) skips the emailed code at `POST /api/auth/supabase-sync`, as Google does. Turn it on with the website's `VITE_PASSKEYS` and the Supabase Passkeys settings. See [docs/passkeys.md](docs/passkeys.md) |
| `TRANSLOC_API_KEY` | Live transit feed. Blank turns transit off: `/api/transit/*` answers 503 `Transit is not configured.` |
| `NUTRISLICE_API_BASE`, `NUTRISLICE_CACHE_MS` | Dining menu upstream and how long its answers are cached |
| `PARKING_STATUS_URL`, `PARKING_STATUS_CACHE_MS` | Garage occupancy upstream and its cache window |
| `BOILERLINK_CLUBS_URL`, `BOILERLINK_CLUBS_CACHE_MS` | Club directory upstream and its cache window |
| `CAMPUS_EVENTS_ENGAGE` | `off` (default). The Engage event searches the shared campus events ingest also reads: `boilerlink`, `thespot`, a comma list, or `on` (also `1`, `true`, `all`) for both. Both sites' robots.txt disallows `/api/`: Purdue's Student Activities and Organizations agreed to BoilerLink on 2026-10-18, TheSpot's admins have not been asked, so production runs `boilerlink`. See [docs/campus-events-ingest.md](docs/campus-events-ingest.md) |
| `CAMPUS_EVENTS_DOWNTOWN` | `off` (default; only `on`, `1` or `true` turn it on). When on, the ingest also reads the downtown sources, White River State Park's events calendar (the museums, the zoo, the parks) and, with `CAMPUS_EVENTS_LIBRARY` on, the Central Library's teen and adult events, and `/events` and `/free-food` list their rows with a "Downtown" label and pill; when off, the ingest and every read are what they were before. Turn it on after step 49; before it a real run leaves those sources out with one log line. See [docs/campus-events-ingest.md](docs/campus-events-ingest.md#downtown-events) |
| `CAMPUS_EVENTS_LIBRARY` | `off` (default; only `on`, `1` or `true` turn it on). With `CAMPUS_EVENTS_DOWNTOWN` on, the ingest also reads the Indianapolis Public Library's calendar file for its Central Library (teen and adult events, 60 days), listed under Downtown. Off until the library answers the permission email the owner held it for on 2026-10-18. See [docs/campus-events-ingest.md](docs/campus-events-ingest.md#the-central-library) |
| `CAMPUS_EVENTS_CAMPUS_BORD` | `off` (default; only `on`, `1` or `true` turn it on). When on, the ingest also reads Campus Bord's approved events (campusbord.com), once a day at 11:15 in Indianapolis, after its moderators approve the day's events by 11:00, one request, as its owner asked when agreeing on 2026-12-04 at the latest. The in-process timer (`SCHEDULED_JOBS_IN_PROCESS`) reads it then, and an admin can press Read now on the admin overview's Campus Bord card once 11:15 has passed while no read has succeeded that day; the 6-hourly runs never read it. Cloudflare challenges that read from Render, so with `CAMPUS_BORD_RELAY_SECRET` set (on Render and as a repo secret) the workflow `.github/workflows/campus-bord-read.yml` reads the board from GitHub's runners at 16:20 UTC instead and relays the answer, under the same once-a-day rule; its Run workflow by hand forces a read at any hour. Its rows read "via Campus Bord", link to their page there and keep a short blurb, and `/events` points clubs to the board to submit theirs. Turned off, its rows drop out of every read within 26 hours; delete them at once with `delete from campus_events where source_key = 'campus_bord';`. See [docs/campus-events-ingest.md](docs/campus-events-ingest.md#campus-bord) |
| `CAMPUS_EVENTS_FEED` | `off` (default; only `on`, `1` or `true` turn it on). When on, `/events` and `/free-food` list the upcoming shared campus events beside each student's own calendar, a student with no linked calendar included, through `GET /api/me/calendar?shared=1` and `GET /api/me/events`, and a signed-out visitor to `/free-food` gets the ones with free food through `GET /api/campus-events/free-food` (issue #366), and the native app's guests get every one through `GET /api/campus-events` (boilerindy-app #202). Turn it on after step 43 and a first ingest run; without the table the pages show each student's own calendar alone. See [docs/campus-events-feed.md](docs/campus-events-feed.md) |
| `CAMPUS_EVENTS_CLASSIFY` | `off` (default; `on`, `1` or `true` turn it on, `shadow` stores Jev's answers without using them). With `TYPESAFE_API_KEY` set, the shared campus events ingest asks Jev, TypeSafe's classifier, four questions about each new or edited listing and refines `free_food`, `open_to_all`, `category` and `venue_kind` by thresholds tuned on 2026-10-18. Only the public listing text is sent. Start with `shadow`. See [docs/campus-events-ingest.md](docs/campus-events-ingest.md#jev-classification) |
| `TYPESAFE_API_KEY` | [console.typesafe.ai/keys](https://console.typesafe.ai/keys). Read only when `CAMPUS_EVENTS_CLASSIFY` is `on` or `shadow`: a key alone sends nothing |
| `VAPID_SUBJECT` | Contact address push services can reach. Defaults to `mailto:support@boilerindy.app` |
| `PUSH_KINDS_OFF` | Blank (default). Kind ids from `src/notificationKinds.mjs`, comma-separated, that the server stops sending without a code change, for example `dining-favorites`. See [docs/push-notifications.md](docs/push-notifications.md#kind-registry) |
| `EXPO_ACCESS_TOKEN` | Blank (default). Expo access token sent with every native push. Set it before turning on enhanced push security for the project in EAS, which refuses every send without it |
| `CAMPUS_ALERT_PUSH` | `off` (default; only `on`, `1` or `true` turn it on). With `CAMPUS_ALERTS` also on, the fast tick (`POST /api/internal/push/fast-tick`, step 57's job, every minute) pushes each new IU Indianapolis emergency and its "Campus Status Normal" to the phones and browsers of every account that has not turned campus alerts off, and IU's tests to admins only. Turn it on after steps 56 and 57. Off, the tick answers at once and reads nothing; `CAMPUS_ALERTS=off` stops the banner and the push together. See [docs/campus-alerts.md](docs/campus-alerts.md#push-notifications) |
| `APNS_KEY_P8`, `APNS_KEY_ID`, `APNS_TEAM_ID` | Blank (default). The APNs auth key that signs the Track this bus Live Activity's updates: the `.p8` file's contents (with its line breaks, or `\n` for each), its 10-character key id, and the 10-character Apple team id. All three or none; a key that does not load is refused at boot and logged without its contents. Set them after step 58; the updates also need the VAPID keys and step 57's job. Without them `GET /api/push/config` answers `liveActivities: false` and `POST /api/live-activities` 503 `live_activity_disabled`. See [docs/push-notifications.md](docs/push-notifications.md#track-this-bus-the-live-activity) |
| `GROQ_REASONING_EFFORT` | Reasoning effort passed to Groq for assistant replies |
| `DOTENV_CONFIG_QUIET` | `true` keeps dotenv from printing its summary line at boot |
| `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`, `PLAYWRIGHT_BROWSERS_PATH` | Local-only: where the Purdue schedule auto-capture finds its browser |
| `ADVERTISER_EMAIL`, `ADVERTISER_PASSWORD`, `ADVERTISER_COMPANY`, `ADVERTISER_CONTACT` | Read by `scripts/create-advertiser.mjs` only |
| `SUPABASE_SMOKE_PUBLIC_KEY` | Read by `scripts/test-marketplace-photo-storage.mjs` only, for the anonymous half of the check |
| `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `XAI_API_KEY` | Deprecated. Fallbacks for `SESSION_SECRET` and `BACKEND_PUBLIC_URL`, and the old AI provider key, which is now read only to warn at boot. Prefer the replacements |

</details>

---

### 4. Install frontend dependencies

```bash
cd boilerindy-react
pnpm install --frozen-lockfile
cd ..
```

---

### 5. Set up the frontend `.env`

```bash
# macOS / Linux
cd boilerindy-react && cp .env.example .env && cd ..

# Windows
cd boilerindy-react
copy .env.example .env
cd ..
```

Open `boilerindy-react/.env` and fill in:

| Variable | Where to get it |
|---|---|
| `VITE_SUPABASE_URL` | Same Supabase URL as the backend |
| `VITE_SUPABASE_ANON_KEY` | Supabase dashboard → Settings → API → anon (public) key |
| `VITE_PASSKEYS` | Optional, off by default (only `on`, `1` or `true` turn it on). Shows "Sign in with a passkey" on `/login` and the Passkeys card in Settings. See [docs/passkeys.md](docs/passkeys.md) |

Leave `VITE_API_PROXY` commented out - it defaults to `http://127.0.0.1:3000` which is where the local backend runs.

---

### 6. Run the backend

From the **repo root**:

```bash
pnpm run dev
```

You should see:

```
BoilerIndy backend listening on http://127.0.0.1:3000
Purdue link mode: mock
Database: Supabase
```

---

### 7. Run the frontend

In a **separate terminal**, from `boilerindy-react/`:

```bash
cd boilerindy-react
pnpm run dev
```

Vite starts at **http://localhost:5173**.

---

### 8. Verify the connection

Open http://localhost:5173. The login page should load. To confirm the frontend is talking to the backend, run:

```bash
curl http://localhost:5173/api/session
# Expected: {"authenticated":false,"session":null}
```

If you get a valid JSON response, the full stack is working.

---

### How the dev proxy works

In development, **you never need to set a backend URL in the frontend**. Vite automatically proxies:

- `/api/*` → `http://127.0.0.1:3000/api/*`
- `/auth/purdue/*` → `http://127.0.0.1:3000/auth/purdue/*`

This is configured in `boilerindy-react/vite.config.js`. In production, Vercel rewrites handle the same routing to the Render backend - the frontend code never changes between environments.

---

### Troubleshooting

**`Cannot find package 'dotenv'` or module not found on backend start**
Run `pnpm install --frozen-lockfile` from the repo root. Dependencies aren't installed.

**`'vite' is not recognized` on frontend start**
Run `pnpm install --frozen-lockfile` from inside `boilerindy-react/`. Frontend dependencies aren't installed.

**Backend exits immediately with `Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY`**
Your `.env` is missing or empty. Make sure `.env` exists in the **repo root** (not inside `boilerindy-react/`) and contains valid Supabase credentials.

**Frontend loads but all API calls fail**
The backend isn't running. Start it first (`pnpm run dev` from repo root), then start the frontend in a second terminal.

**Port 3000 already in use**
Another process holds port 3000. Kill it, or change `PORT` in the root `.env` and set `VITE_API_PROXY=http://127.0.0.1:<new-port>` in `boilerindy-react/.env`.

**Port 5173 already in use**
Vite automatically tries 5174, 5175, etc. Check which port Vite actually started on in the terminal output, then update `CLIENT_APP_URL` in the root `.env` to match (e.g. `http://localhost:5174`).

**CORS errors in the browser console**
This should not happen with the Vite proxy active. If you see CORS errors, make sure you're accessing the app through Vite (`http://localhost:5173`) and not directly from `http://localhost:3000`.

**`fetch failed` errors in the backend console**
The backend makes outbound requests to Nutrislice (dining), TransLoc (transit), and Groq (AI). These can fail when external services are down - it does not affect auth, calendar, or board features.

**Supabase errors - `table does not exist` or `schema cache`**
The database schema hasn't been applied. See the [Database setup](#database-setup) section below.

---

## What a teammate needs to do

1. Get the Supabase credentials (URL, service role key, anon key) from the project owner.
2. Follow steps 1-8 above.
3. That's it - no Render account, no Vercel account, no separate backend hosting required.

---

## Database setup

Run these SQL files (in `db/`) **once** in your Supabase project's SQL Editor
(Supabase dashboard → SQL Editor), **top to bottom**. This list covers every
file in `db/`; running it in order satisfies each file's dependencies.

**Production runs on the AWS data API since 2026-12-01.** Its tables and
database functions moved to one AWS instance, Postgres 17 behind PostgREST at
`https://data.boilerindy.app` ([docs/aws-data-api.md](docs/aws-data-api.md)).
Supabase keeps sign-in and the marketplace photos, plus its copy of the
tables, frozen at the move and kept for a rollback until it is archived. So a
new file reaches production through `infra/aws-data-api/data-api.sh`, with
`data-api.sh tunnel` open in another terminal: `data-api.sh psql -f
db/<file>.sql`, then `data-api.sh psql -f db/aws/bootstrap.sql` for the grants
on what it made and PostgREST's schema reload, then `data-api.sh psql -f
db/aws/check.sql` to prove it. Running a file in Supabase's SQL Editor changes
only the frozen copy. The move copied the `public` schema, so the instance has
every table, column, index and function the steps below made in production,
and "Already applied to production" means the instance from then on. It runs
`pg_cron` (step 51's ten cleanup jobs) but has no `pg_net`, so steps 29 and 61
are for Supabase only, and the API does the work of the jobs in steps 30, 32,
44 and 57 on its own timers (`PUSH_TICKS_IN_PROCESS`,
`SCHEDULED_JOBS_IN_PROCESS`).

- **Steps 1-11** are the core install. Step 1 is required before anything else;
  the rest back the always-on surfaces (tasks, sessions, calendar, dashboard, admin).
- **Steps 12-22** are per-feature. Skip any page you are not running yet.
- **Steps 23-27** are the advertiser portal, a separate product surface that most
  installs never need.
- **Step 28** is a follow-up alter to the tasks tables from step 3. It is appended
  rather than slotted in next to step 3 so the numbering above stays stable.
- **Step 29** is operational rather than schema: the cron job that keeps the
  production API awake. Skip it for a local install.

1. `db/supabase-schema.sql` - **required, run first** - core tables (`users`, `linked_sources`, `calendar_items`, `board_posts`, `board_replies`, `board_upvotes`), the `uuid-ossp` extension, and the shared `update_updated_at_column()` trigger function that most later files reuse
2. `db/supabase-board-only.sql` - **conditional fallback** - re-creates only the campus board tables plus `update_updated_at_column()`. Needed just when the board tables are missing separately, or when `board_posts.tags` / `.edited_at` never landed. Skip it if step 1 ran cleanly.
3. `db/supabase-user-tasks.sql` - tasks tables: `user_task_completions`, `user_manual_tasks`
4. `db/supabase-sessions.sql` - adds `user_sessions` so server sessions survive a backend restart (issue #111). Until this runs, the backend logs a warning at startup and keeps sessions in memory, which signs everyone out whenever Render spins down.
5. `db/supabase-session-invalidation.sql` - adds `users.password_changed_at`, so changing a password invalidates every session issued before it (issue #132)
6. `db/supabase-admin-users.sql` - adds `users.is_admin` plus a partial index; required before the deals, marketplace, guide, and soft-delete admin gates do anything
7. `db/supabase-calendar-feed.sql` - adds `users.calendar_feed_token` for the subscribable calendar feed
8. `db/supabase-calendar-indexes.sql` - adds composite `calendar_items` indexes for the calendar read path and drops the now-redundant `idx_calendar_items_user_id`
9. `db/supabase-dashboard-layout.sql` - adds `users.dashboard_layout` for the customizable home dashboard
10. `db/supabase-services-layout.sql` - adds `users.services_layout` for the customizable Student Services board
11. `db/supabase-analytics.sql` - adds the `analytics_events` table and `users.analytics_opt_out` for first-party usage analytics (issue #51)
12. *(optional)* `db/supabase-lost-found.sql` - adds the `lost_found_items` table for the Lost & Found feature
13. *(optional)* `db/supabase-marketplace.sql` - adds `marketplace_listings` and `marketplace_reports` for the Student Marketplace
14. *(optional)* `db/supabase-campus-deals.sql` - adds the `deals` table for Campus Perks (admin-curated local deals)
15. *(optional)* `db/supabase-neighborhood-guide.sql` - adds `guide_recommendations` and `guide_upvotes` for the Neighborhood Guide
16. *(optional)* `db/supabase-study-groups.sql` - adds `study_groups`, `study_group_members`, `study_group_courses`, and `users.study_groups_opt_in` for the Study Group Finder
17. *(optional)* `db/supabase-friend-matching.sql` - adds `user_profiles`, `connections`, and `friend_match_courses` for Friend Matching
18. *(optional)* `db/supabase-grade-tracker.sql` - adds the `user_grades` table for the Grade Tracker and GPA calculation
19. *(optional)* `db/supabase-degree-plan.sql` - adds `users.major` for the degree planner
20. *(optional)* `db/supabase-dining-favorites.sql` - adds the `user_dining_favorites` table for favorites on the Dining menu
21. *(optional)* `db/supabase-soft-delete.sql` - adds `deleted_at` plus live/deleted partial indexes to `board_posts`, `marketplace_listings`, `lost_found_items`, `guide_recommendations`, and `deals`. **Run this after steps 12-15** - it does a plain `ALTER TABLE` on each and fails outright if one of those tables is missing.
22. `db/supabase-atomic-counters.sql` - adds `sync_board_post_upvote_count()`, `sync_board_post_reply_count()` and `sync_guide_rec_upvote_count()`, the row-locking recount functions the server calls instead of a read-modify-write on the denormalized board/guide counters (issue #151), and repairs whatever drift the old code already left behind. **Run this after steps 1 and 15** - the one-time repair statements at the bottom are plain `UPDATE`s against the board and guide tables, so it fails outright if either is missing. Until it runs the server still works: it falls back to a non-atomic count-then-write.
23. *(optional, advertiser portal)* `db/supabase-advertiser-portal.sql` - adds `advertisers` and `advertiser_leads`, the invite-only advertiser sign-in kept isolated from the student `users` table
24. *(optional, advertiser portal)* `db/supabase-advertiser-campaigns.sql` - adds the `campaigns` table with its draft/review/active status column; needs step 23
25. *(optional, advertiser portal)* `db/supabase-advertiser-side-rail.sql` - widens the `campaigns_placement_check` constraint to allow the desktop side-rail placement; needs step 24
26. *(optional, advertiser portal)* `db/supabase-advertiser-ad-events.sql` - adds `ad_events`, the PII-free impression and tap log for served ads; needs step 24
27. *(optional, advertiser portal)* `db/supabase-advertiser-password-resets.sql` - adds `advertiser_password_resets`, storing only SHA-256 hashes of single-use reset tokens; needs step 23
28. `db/supabase-manual-task-due-optional.sql` - drops the `NOT NULL` on `user_manual_tasks.due_at` so a task can be created without a deadline; needs step 3. Until this runs, `POST /api/me/tasks/manual` rejects any create that omits `dueAt`, which is every task the mobile client makes
29. *(optional, production only)* `db/supabase-keep-warm.sql` - creates the `pg_cron` and `pg_net` extensions every scheduled job below needs, and keeps as a commented block the job that pings the Render API every 5 minutes so it stops cold-starting (issue #164). Production unscheduled that ping on 2026-11-03, after the database ran out of memory ([docs/database-outage.md](docs/database-outage.md)): the push jobs from steps 30 and 57 call the API often enough to keep it awake, so run the block only in a project with neither. Creates no tables and needs no other step. See [docs/keep-warm.md](docs/keep-warm.md).
30. *(optional)* `db/supabase-push.sql` - adds `push_subscriptions`, `push_settings` and `push_deliveries` for Web Push deadline reminders (issue #9); needs step 1. Until it runs, `/api/push/*` answers `503 push_not_configured` and the Settings card says notifications are not set up yet. The commented block at the bottom schedules the reminder cron and needs the extensions from step 29. See [docs/push-notifications.md](docs/push-notifications.md).
31. *(optional)* `db/supabase-marketplace-gallery-pricing.sql` - adds `image_urls` (the ordered photo gallery, backfilled from `image_url`) and `price_mode` (`fixed` / `free` / `best_offer`, backfilled from `price_cents`) to `marketplace_listings`, with their check constraints and a GIN index; needs step 13. Additive and safe to rerun; keep the columns if rolling back code. Until it runs, `GET /api/marketplace/capabilities` answers 503 and both clients hold off on galleries and price choices. Already applied to production on 2026-09-09. See [docs/marketplace-photos.md](docs/marketplace-photos.md).
32. *(optional, production only)* `db/supabase-source-resync.sql` - schedules the hourly `pg_cron` call to `POST /api/internal/sources/resync` so linked Brightspace and Purdue feeds are re-imported without the student pressing Sync (issue #12). Creates no tables; needs the extensions from step 29 and `PUSH_CRON_SECRET` on Render. With `SCHEDULED_JOBS_IN_PROCESS` on, the API runs the re-sync itself at the same minute, and this job is paused with `cron.alter_job`, never unscheduled ([docs/scheduled-jobs-in-process.md](docs/scheduled-jobs-in-process.md)). See [docs/source-resync.md](docs/source-resync.md).
33. `db/supabase-calendar-category-counts.sql` - adds `calendar_category_counts()`, which counts a user's `calendar_items` per category in Postgres for `GET /api/me/calendar/categories` instead of streaming every row to Node, where PostgREST's 1000-row cap silently under-counted (issue #198); needs step 1. Read-only and safe to rerun. Until it runs the server still works: the route falls back to counting in Node.
34. *(optional)* `db/supabase-study-groups-soft-delete.sql` - adds `deleted_at` plus live/deleted partial indexes to `study_groups`, so a group's creator or an admin can take it down with `DELETE /api/study-groups/:id` and an admin can restore it from the Deleted content page (issue #195); needs step 16. Idempotent and safe to rerun. Until it runs the study-group lists still work, while that delete route answers 503 `study_groups_schema_missing` and the Study groups tab of the Deleted content page answers 503 `moderation_schema_missing`. Neither response names this file; the server log names it on the first hit after each restart (see [docs/api-error-codes.md](docs/api-error-codes.md)).
35. *(optional)* `db/supabase-study-group-join.sql` - adds `join_study_group()`, which locks the group row and then counts, checks capacity and inserts the member in one transaction, so two students taking the last seat at the same time can no longer both get it (issue #207); needs step 16. Safe to rerun and deletes nothing. Until it runs joins still work: `POST /api/study-groups/:id/join` falls back to the old read-then-insert, which stays racy. The file's header explains how to verify the lock by hand from two SQL Editor sessions. Already applied to production on 2026-09-22.
36. *(optional)* `db/supabase-user-id-indexes.sql` - adds a `user_id` index to `board_posts`, `marketplace_listings`, `guide_recommendations` and `study_group_members`, the four tables that cascade from `users` without one (issue #212); needs steps 1, 13, 15 and 16. Index-only, idempotent and safe to rerun: it reads, writes and deletes no rows. Speeds up `GET /api/marketplace/mine`, `GET /api/me/study-groups`, and the per-table `DELETE ... WHERE user_id = $1` that Postgres runs on each of the four when a student deletes their account. Until it runs nothing breaks: those two reads and the account-deletion cascade scan the table. Already applied to production on 2026-09-23.
37. *(optional)* `db/supabase-schedule-overrides.sql` - adds `user_schedule_overrides`, one JSONB document per student holding hidden meeting series, corrected class details and hand-added class blocks, so a schedule edit survives an ICS re-sync and follows the student to a new device; needs step 1. Idempotent and safe to rerun. Until it runs nothing breaks: `GET /api/me/schedule-overrides` answers with an empty override set and `unavailable: true`, the client falls back to the `localStorage` copy it already keeps, and only `PUT /api/me/schedule-overrides` fails, with a 500 rather than the usual 503 `*_schema_missing` (see the PR notes). Already applied to production on 2026-09-25.
38. `db/supabase-report-and-block.sql` - adds `content_reports`, the one queue of student reports on board posts and replies, lost and found items, guide recommendations, study groups, marketplace listings and users, and `blocked_users`, one row per block, which the server applies in both directions (issue #192); needs step 1. Idempotent and safe to rerun. Until it runs nothing breaks: `POST /api/reports` answers 503 `content_reports_schema_missing` for everything but a marketplace listing, whose report keeps working through its own table, the block routes answer 503 with their schema-missing code, and the admin Reports page says reporting is not set up yet. Already applied to production on 2026-09-29. See [docs/moderation.md](docs/moderation.md).
39. `db/supabase-purdue-email-verification.sql` - adds `purdue_email_challenges`, one row per verification code mailed to a `@purdue.edu` address, storing only a hash of the code, so a student can link a Purdue address by typing the six-digit code instead of going through CAS (issue #181); needs step 1. Idempotent and safe to rerun. Until it runs nothing breaks: the three `/api/me/purdue-email/*` routes answer 503 `purdue_email_verification_schema_missing` and every other way of linking is unchanged. Already applied to production on 2026-09-29. See [docs/purdue-email-verification.md](docs/purdue-email-verification.md).
40. *(optional)* `db/supabase-push-devices.sql` - adds `push_devices`, one row per phone that registered an Expo push token through `POST /api/me/push-token`, so deadline reminders and test sends reach the native app as well as the browsers in `push_subscriptions` (issue #194). Applies with step 1 alone, but nothing is sent without step 30, whose settings and delivery ledger it shares. Idempotent and safe to rerun. Until it runs nothing breaks: `/api/me/push-token` answers `503 push_not_configured`, and Web Push, the Settings card and the reminder runner carry on as before. See [docs/push-notifications.md](docs/push-notifications.md#native-devices-expo).
41. *(optional, before `LOGIN_TWO_FACTOR=on`)* `db/supabase-sign-in-challenges.sql` - adds `sign_in_challenges`, one row per pending two-step sign-in, holding only an HMAC of the emailed code and the guess and send counts, so the five-guess limit and single use hold when requests arrive in parallel; needs step 1. Idempotent and safe to rerun. Until it runs nothing breaks while `LOGIN_TWO_FACTOR` is off; with it on, a sign-in that needs a code answers 503 `sign_in_codes_schema_missing`.
42. *(optional)* `db/supabase-dining-favorite-alerts.sql` - adds `push_settings.dining_favorite_alerts`, off by default: a student who turns it on in Settings gets at most one push a day naming their favorite dishes on that day's menu, sent by the reminder run from 8:00 AM to 7:00 PM campus time and claimed in `push_deliveries` (issue #469); needs step 30. Idempotent and safe to rerun. Until it runs nothing breaks: the Settings switch says the alerts are not set up yet, turning it on answers 503 `dining_alerts_schema_missing`, and the reminder run skips them. See [docs/push-notifications.md](docs/push-notifications.md).
43. *(optional)* `db/supabase-campus-events.sql` - adds `campus_events`, one row per event from a public campus calendar (Purdue's Localist group "Purdue in Indianapolis", IU's LiveWhale category "IU Indianapolis", IU Indy athletics' home games, PurdueME's "indianapolis" category, and BoilerLink and TheSpot when `CAMPUS_EVENTS_ENGAGE` is on), shared by every student and written only by the ingest cron route (issue #30); needs step 1. Idempotent and safe to rerun. Until it runs nothing breaks: with `CAMPUS_EVENTS_FEED` on, `/events` and `/free-food` show each student's own calendar alone and the server log names this file once, the ingest's dry run works without it, and a real run answers 503 `campus_events_schema_missing`. See [docs/campus-events-ingest.md](docs/campus-events-ingest.md) and [docs/campus-events-feed.md](docs/campus-events-feed.md).
44. *(optional, production only)* `db/supabase-campus-events-ingest.sql` - schedules the `pg_cron` call to `POST /api/internal/campus-events/ingest` every 6 hours (issue #30). Creates no tables; needs step 43, the extensions from step 29 and `PUSH_CRON_SECRET` on Render. Run the dry run it describes first. With `SCHEDULED_JOBS_IN_PROCESS` on, the API runs the ingest itself at the same slots, and this job is paused with `cron.alter_job`, never unscheduled ([docs/scheduled-jobs-in-process.md](docs/scheduled-jobs-in-process.md)). See [docs/campus-events-ingest.md](docs/campus-events-ingest.md).
45. `db/supabase-signup-ref.sql` - adds `users.signup_ref`, the tag of the marketing link that brought each new account (`?ref=flyer-a`, or a `?utm_source=`), saved once when the account is created and never overwritten, with a `CHECK` that holds it to a short slug; needs step 1. Idempotent and safe to rerun; existing accounts keep `NULL`. Until it runs nothing breaks: sign-up works as before, saves no source, and the server log names this file once. `node scripts/signup-refs.mjs` prints the counts. See [docs/analytics.md](docs/analytics.md#sign-up-source).
46. *(optional, before `MARKETPLACE_PHOTO_REVIEW=on`)* `db/supabase-marketplace-photo-review.sql` - adds `marketplace_listings.photos_review` (`pending`, `approved` or `rejected`, default `approved`, so existing listings stay as they are), `photos_reviewed_at` and `photos_reviewed_by`, with a partial index for the admin photo queue (issue #504); needs steps 1 and 13. Idempotent and safe to rerun; it writes no rows. Until it runs nothing breaks while the switch is off: every listing reads as approved, the admin Photo review page answers 503 `photo_review_schema_missing` and the overview shows no count. Turning the switch on before it runs makes posting or editing a listing with photos answer that 503, so run this first. See [docs/moderation.md](docs/moderation.md#photo-review).
47. *(optional)* `db/supabase-push-local-reminders.sql` - adds `push_devices.local_reminders`, off by default: a phone that registers with `localReminders: true`, because the app schedules its class and task reminders on the phone, gets no deadline reminders from the reminder run, so the student does not see each one twice. Favorite-dish alerts, test sends and the student's browsers and other phones are unchanged (Antoniodeoliveirasegura/boilerindy-app#55); needs step 40. Idempotent and safe to rerun; existing phones read `false`. Until it runs nothing breaks: phones still register, without the flag, and the server log names this file once, `GET /api/push/settings` lists every phone with `localReminders: false`, and the reminder run sends deadline reminders to every phone as before. See [docs/push-notifications.md](docs/push-notifications.md#phones-with-local-reminders).
48. *(optional)* `db/supabase-club-follows.sql` - adds `campus_events.organization_key` (`boilerlink:<Id>` or `thespot:<Id>`, the Engage organization that listed the event, `NULL` for the Purdue and IU calendars) with a partial index, and `club_follows`, one row per student and BoilerLink club they follow on `/clubs`, at most 100 each, deleted with the account (issue #16); needs steps 1 and 43. Idempotent and safe to rerun; it writes no rows, and the next ingest run fills the column on the rows it writes. Until it runs nothing breaks: the ingest writes its rows without the column and the server log names this file once, `/events` and `/free-food` list every row as before with no Clubs I follow pill, and the `/api/me/club-follows` routes answer 503 `club_follows_schema_missing`, so `/clubs` shows no Follow buttons. See [docs/clubs.md](docs/clubs.md#following-a-club).
49. *(optional, before `CAMPUS_EVENTS_DOWNTOWN=on`)* `db/supabase-campus-events-downtown.sql` - widens the `CHECK` on `campus_events.venue_kind` to allow `downtown`, the venue of the rows a downtown source writes (White River State Park's events calendar and the Central Library's, issue #30); needs step 43. Writes no rows; idempotent and safe to rerun. Until it runs nothing breaks: with the switch off nothing writes a downtown row, and with it on a real ingest run leaves the downtown source out, logs one line naming this file, and writes every other source as before. See [docs/campus-events-ingest.md](docs/campus-events-ingest.md#downtown-events).
50. `db/supabase-anon-lockdown.sql` - the Data API lockdown: revokes every `public`-schema table and sequence privilege from the `anon` and `authenticated` roles, and sets default privileges so objects created later by the same role are denied too, so the Supabase Data API (PostgREST, reachable with the public anon key in the browser and app bundles) can read and write nothing in `public`. This is defense in depth beneath the RLS-on, zero-policy posture that `test/rlsCoverage.test.mjs` enforces; the server is unaffected, since it uses the service-role key, which bypasses both. Needs step 1; run it last, after every table file above, and re-run it after adding any new table file. Creates nothing, writes no rows, idempotent and safe to rerun. Until it runs nothing breaks: the browser and the app only call Supabase Auth, never the Data API. Already applied to production on 2026-11-03. See [docs/security/data-api-lockdown.md](docs/security/data-api-lockdown.md).
51. *(optional, production only)* `db/supabase-retention.sql` - schedules `pg_cron` jobs that keep the retention the Privacy policy promises (issue #528): `analytics_events` older than 12 months go daily, `push_deliveries` older than 60 days weekly, expired `user_sessions` daily, Expo's `push_tickets` older than 2 days daily (step 55), the campus alert messages and incidents older than 12 months weekly (step 56), Track this bus's `live_activities` a day after their 30 minutes end, daily (step 58), the closed rows of `content_reports` 12 months after an admin closed them and `marketplace_reports` older than 12 months, both daily (steps 38 and 13; an open report is never deleted, see [docs/moderation.md](docs/moderation.md#what-the-privacy-page-says)), and one more job deletes `pg_cron`'s own run log (`cron.job_run_details`) older than 7 days, which the every-5-minute jobs and the every-minute fast tick otherwise grow forever. Plain SQL with no HTTP call or secret; needs the `pg_cron` extension from step 29 and the tables from steps 4, 11, 13, 30 and 38 (a job whose table comes in a later step fails only its own runs until that step has run, so re-run this file after steps 55, 56 and 58). Creates no tables, so step 50 needs no re-run; idempotent and safe to rerun. Until it runs nothing breaks, but those rows stay until someone deletes them by hand. Already applied to production on 2026-12-01. See [docs/analytics.md](docs/analytics.md#retention-12-months).
52. `db/supabase-ai-opt-in.sql` - adds `users.ai_opt_in`, off by default: only a student who turns on "Show AI suggestions" in Settings gets the AI parts of Home (the Week ahead summary and Ask AI), Tasks (priority ranking and study plan), Events (event picks), Dining (What should I eat?) and the campus board (live suggestions, Polish with AI, thread summaries and reply tips), and no page asks the assistant for anything on its own; needs step 1. Adds a column, not a table, so step 50 needs no re-run; idempotent and safe to rerun, and existing accounts read `false`. Until it runs nothing breaks: every account reads as opted out, so those suggestions stay hidden, and turning them on answers 503 `ai_opt_in_schema_missing`. Already applied to production on 2026-10-30.
53. *(optional)* `db/supabase-push-kinds.sql` - adds the notification choices by kind to `push_settings` (issue #550): `class_reminders` and `class_lead_minutes` (the app's Classes), `digest_minute` (the evening list of what is due, 6:00 PM), `deadline_items` (the optional reminder before each item, copied from `deadline_reminders` for existing rows), `quiet_start` and `quiet_end` (11:00 PM to 8:00 AM campus time), `campus_alerts` (on) and `kinds_migrated_at`. The reminder run then sends one evening list a day, holds what falls in quiet hours to their end or drops it once past due, reminds all-day items at 9:00 AM and stops at 6 server pushes a student a day. Needs step 30. Idempotent and safe to rerun. Until it runs nothing breaks: `GET /api/push/settings` answers `kindsAvailable: false`, a `PUT` of a new field answers 503 `push_kinds_schema_missing`, and the reminder run works as before. Already applied to production on 2026-11-03. See [docs/push-notifications.md](docs/push-notifications.md).
54. *(optional)* `db/supabase-push-device-kinds.sql` - adds what each phone reports when it registers at `POST /api/me/push-token` to `push_devices` (issue #550): `kinds` (the server kinds it shows), `channels` (the Android channels its build created), `kinds_version`, `redact` and `activity_start_token`. A phone with `kinds` then gets a server push only for a kind it listed, and an Android channel only when it listed it; a row without them, from an older build, follows step 47 as before. Needs steps 40 and 47. Idempotent and safe to rerun. Until it runs nothing breaks: phones register without these facts, the log names the file once, and every phone is treated as an older build. Already applied to production on 2026-11-03. See [docs/push-notifications.md](docs/push-notifications.md).
55. *(optional)* `db/supabase-push-tickets.sql` - adds `push_tickets`, one row per Expo ticket with its phone, so the reminder run reads Expo's receipts 15 minutes later and deletes a phone whose app was uninstalled (`DeviceNotRegistered`), logging error codes only (issue #550); and an index on `push_deliveries (user_id, sent_at)` for the daily cap. Needs steps 30 and 40. Idempotent and safe to rerun. It adds a table, so re-run step 50 afterwards, and re-run step 51 for the 2-day retention job. Until it runs nothing breaks: tickets are not kept and receipts are not read. Already applied to production on 2026-11-03. See [docs/push-notifications.md](docs/push-notifications.md).
56. *(optional)* `db/supabase-campus-alert-push.sql` - adds `campus_alert_messages`, each IU Indianapolis alert message the fast tick has seen, once, and `campus_alert_incidents`, the incidents they make up, with the claims that keep an incident's alert and its all clear to one push each (issue #550, item 9; issue #34). Needs step 1. Idempotent and safe to rerun. It adds tables, so re-run step 50 afterwards, and re-run step 51 for their 12-month retention. Until it runs nothing breaks: the tick pushes nothing, the log names the file once, and the banners work as before. Already applied to production on 2026-11-03. See [docs/campus-alerts.md](docs/campus-alerts.md#push-notifications).
57. *(optional, production only)* `db/supabase-push-fast-tick.sql` - a commented `pg_cron` block that calls `POST /api/internal/push/fast-tick` every minute with `PUSH_CRON_SECRET`, as step 30's block calls the reminder run (every 30 seconds until 2026-11-03, when production moved the job with the `cron.alter_job` the file shows, which leaves the secret alone); replace the placeholder and run the block in the production project only. Needs the `pg_cron` and `pg_net` extensions from step 29. Creates nothing as committed; idempotent once run (`cron.schedule` updates the job in place). Until it runs nothing breaks: campus alerts are not pushed, Track this bus gets no updates (step 58), and the banners work as before. Already applied to production on 2026-11-03. See [docs/campus-alerts.md](docs/campus-alerts.md#push-notifications).
58. *(optional)* `db/supabase-live-activities.sql` - adds `live_activities`, one row per Track this bus Live Activity the app starts (issue #550; boilerindy-app#173, item 5): its APNs push token, the APNs environment, the stop and route it follows, its 30-minute end, and the claim that keeps each update to one push. `POST /api/live-activities` writes it, signed in or out, and the fast tick sends the updates over APNs once `APNS_KEY_P8`, `APNS_KEY_ID` and `APNS_TEAM_ID` are set. Needs step 1. Idempotent and safe to rerun. It adds a table, so re-run step 50 afterwards, and re-run step 51 for its 1-day retention. Until it runs nothing breaks: `POST /api/live-activities` answers 503 `live_activities_schema_missing`, the tick sends nothing, and the log names the file once. Already applied to production on 2026-11-03. See [docs/push-notifications.md](docs/push-notifications.md#track-this-bus-the-live-activity).
59. `db/supabase-calendar-reminders.sql` - adds `users.calendar_reminders_off`, off by default: while it is off, a student with no calendar connected lands on Setup after signing in and sees Home's Finish Setup card, and the app's sign-in reminder asks too (Antoniodeoliveirasegura/boilerindy-app#150). "Don't ask again" on Setup and the "Remind me to connect calendars" switch in Settings set it on the account, so the choice holds on every device; it used to live only in the browser that saved it (`pih-skip-setup`), and such a browser carries it over to the account once. Needs step 1. Adds a column, not a table, so step 50 needs no re-run; idempotent and safe to rerun, and existing accounts read `false`. Until it runs nothing breaks: every account reads reminders on, a "Don't ask again" still holds in the browser that saved it, and turning reminders off answers 503 `calendar_reminders_schema_missing`. Already applied to production on 2026-11-03.
60. *(optional, advertiser portal)* `db/supabase-advertiser-password-changed-at.sql` - adds `advertisers.password_changed_at`, the advertiser portal's version of step 5: a password reset, an admin re-provision (`POST /api/admin/advertisers` for an existing email) and `scripts/create-advertiser.mjs` stamp it, and the portal refuses any advertiser session signed in before it, so a session from a leaked password or a former staff member's browser ends when the owner recovers the account. Needs step 23. Adds a column, not a table, so step 50 needs no re-run; idempotent and safe to rerun. Until it runs nothing breaks: a reset still changes the password, the server log names this file, and older advertiser sessions keep working as before.
61. *(optional, production only)* `db/supabase-pg-net-vacuum.sql` - schedules a daily plain `VACUUM` of pg_net's response log, `net._http_response`, at 04:50 UTC. pg_net's worker never reports its inserts and deletes to Postgres's statistics, so autovacuum never runs on that table: on 2026-11-29 it held 29 MB for about 230 kB of live rows, 39% of the database. The file's header has the one-time `VACUUM (FULL, ANALYZE)` that gives the space back at once. Needs the `pg_cron` and `pg_net` extensions from step 29; creates no tables, so step 50 needs no re-run; idempotent and safe to rerun. Until it runs nothing breaks; the table only keeps growing until a crash restart empties it. Already applied to production on 2026-11-29, after the one-time `VACUUM (FULL, ANALYZE)` took the table from 29 MB to 344 kB.
62. `db/supabase-app-home-layout.sql` - adds `users.app_dashboard_layout`, the app's own Home layout, so arranging Home in the app no longer rearranges the website's Home, and the reverse (the owner, 2026-12-01): the app's Home edit mode reads and writes it through `GET` and `PUT /api/me/app-dashboard`, and the website's Customize keeps step 9's `users.dashboard_layout`. It copies each account's saved layout into the new column once, so nobody's Home changes on the day the app moves over. Needs step 9. Adds a column, not a table, so step 50 needs no re-run; idempotent and safe to rerun, since the copy only fills an account whose app layout is still empty. Run it before the website release that adds the routes, and release the app after both. Until it runs nothing breaks: `GET /api/me/app-dashboard` answers the default layout, and saving Home in the app answers 503 `app_home_layout_schema_missing`. Already applied to production on 2026-12-01.

All files are safe to re-run (`CREATE TABLE IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS`, `DROP TRIGGER IF EXISTS`).

CI replays this list. The `db` job in `.github/workflows/ci.yml` applies every
file above, top to bottom, on an empty stock Postgres 15, after
`db/ci/prelude.sql` stands in for the roles, `auth` schema and pg_cron/pg_net
objects a Supabase project has out of the box. A file that does not parse,
depends on a later step, or is missing from this list fails the build before
it can reach production. After the files apply, the job runs
`db/ci/postcheck.sql` on the built schema and fails if any `public` table lacks
row level security or is reachable by the `anon` or `authenticated` role.
`test/dbApplyOrder.test.mjs` checks the list against
`db/` without a database, as part of `pnpm test`. To replay it yourself against
a scratch server: `PGHOST=127.0.0.1 PGUSER=postgres PGPASSWORD=... pnpm run check:db`.
It creates and drops a database named `boilerindy_ci_apply`; never point it at
a Supabase project.

> If you add a file to `db/`, add it here too. This list is the only place the
> full run order is written down, and a migration missing from it is a migration
> that goes unrun in production. Since the `db` job it is also a failed build.

---

## Production deployment

- **Frontend** - Vercel, auto-deploys from `main`
- **Backend** - Render, running `node server.mjs`
- **Database** - since 2026-12-01 the tables and database functions are on one AWS EC2 instance in us-west-2, Postgres 17 behind PostgREST and Caddy at `https://data.boilerindy.app`, which Render reaches through `DATA_API_URL` and `DATA_API_SERVICE_KEY`; sign-in (Supabase Auth) and the marketplace photos (Supabase Storage) stay on Supabase's Free plan, which the API's Supabase Auth call every 6 hours keeps from being paused for inactivity ([docs/scheduled-jobs-in-process.md](docs/scheduled-jobs-in-process.md#the-supabase-keep-alive)). Health checks, restarts, snapshots and the rollback: [docs/aws-data-api.md](docs/aws-data-api.md); the API's side: [docs/data-api.md](docs/data-api.md)
- **Routing** - `boilerindy-react/vercel.json` rewrites `/api/*` and `/auth/purdue/*` to the Render backend URL, `/transit`, `/dining` and `/free-food` to the link preview copies the build writes (`transit.html`, `dining.html`, `free-food.html`, see [docs/share-links.md](docs/share-links.md)), and everything else to `index.html`
- **Installs** - both hosts must install from the pnpm lockfiles. Their install and build commands are dashboard settings, not files in this repo. Render's build command should be `pnpm install --frozen-lockfile`, with `node server.mjs` as the start command. On Vercel, leave the Install Command at its default so Vercel picks pnpm from `boilerindy-react/pnpm-lock.yaml`: an override such as `pnpm install` makes Vercel run the oldest pnpm in its build image. Vercel's build log shows which pnpm version ran.
- **Node** - the backend and CI both follow the newest Node 22 release, with nothing to bump in this repo. Render gets the version from `NODE_VERSION=22` in the service's dashboard, which it reads before the root `.nvmrc` or `engines`, and resolves it to the newest 22.x when it builds a deploy (22.23.2 at the 2026-09-17 deploy); without that variable it would read the same `22` from the root `.nvmrc`. Both CI jobs pass the root `.nvmrc` to `actions/setup-node` with `check-latest: true`, which looks up the newest 22.x in GitHub's actions/node-versions list (it has carried each recent Node release within two days) and downloads it when the runner image's cached 22.x is older; without `check-latest`, CI would stay on the 22.x baked into the image until GitHub rebuilds it. So a new Node 22 release reaches CI on the first run after it appears in that list, and the backend on its next deploy. Keep both `.nvmrc` files at the bare major (`test/nodeVersionPins.test.mjs` enforces this): an exact version such as 22.22.3 holds CI and `nvm` on that release while Render moves on, and the price of the bare major is the `nvm use` caveat under Prerequisites. Vercel builds the frontend on Node 24.x, a major CI does not run. It ignores `.nvmrc` and takes the newest major that `engines.node` in `boilerindy-react/package.json` allows, which overrides the Node.js Version project setting (also 24.x), so move the build to another major by editing that range, not the dashboard. Keep an upper bound on every clause: an open range such as `>=22` would switch the production build to each new Node major as Vercel adds it (`test/nodeVersionPins.test.mjs` enforces this).

The Render free tier sleeps after ~15 minutes idle and takes 20 to 50 s to wake, which every first page load used to pay (issue #164). Supabase `pg_cron` jobs used to keep it awake by calling it; since the push ticks, the re-sync and the ingest moved onto the API's own timers, nothing inside Supabase calls it, so the UptimeRobot monitor on `/api/health/db` (every 5 minutes) keeps it awake, the GitHub keep-warm workflow is the backstop, and the app shows a "waking up" notice whenever a request is slow. Setup and verification: [docs/keep-warm.md](docs/keep-warm.md).

`/api/health` never touches the database, so it stays 200 while the database is down; `/api/health/db` reads one row and answers 503 `database_unavailable` when it cannot, which is what an uptime monitor should watch. While the database is unreachable every route that needs it answers 503 `database_unavailable` with a `Retry-After`, the Render log gets one `[database] unavailable` line a minute and Sentry one `database: unavailable` event every 15 minutes, and the scheduled `Database health` workflow fails (GitHub emails the run's owner). What happened on 2026-11-03, how to tell, and how to recover: [docs/database-outage.md](docs/database-outage.md).

Do not merge dev-only env variables into `main`. Production secrets are configured in the Vercel and Render dashboards, not in this repo.

---

## Backend details

- Framework: Express
- Session: `express-session` (cookie-based, `httpOnly`, `sameSite: lax`)
- Cross-site writes: any `POST`, `PUT`, `PATCH` or `DELETE` a browser sends from another site gets 403 `cross_site_request` (`src/crossSiteWrites.mjs`), and request bodies are parsed as JSON only, so another site's form cannot sign a visitor in or out
- Database: Postgres through `@supabase/supabase-js`; in production the tables and RPCs are on the AWS data API (`DATA_API_URL`, [docs/aws-data-api.md](docs/aws-data-api.md)) and sign-in and Storage on Supabase
- Auth: local email/password + optional Purdue CAS
- External integrations: Nutrislice dining API, TransLoc transit API, Groq (AI)
- Errors: the standard JSON error is `{ error: { message, status, code? } }`
  (a few older routes still differ); the envelope, those exceptions and the codes
  clients can branch on (such as `marketplace_schema_missing` while a feature's
  tables are not installed) are listed in [docs/api-error-codes.md](docs/api-error-codes.md)

### Manual tasks (issue #216)

`POST /api/me/tasks/manual` and `PATCH /api/me/tasks/manual/:id` share the
parsers in `src/manualTasks.mjs`. `dueAt` is optional: `null` or `''` means no
deadline, so on PATCH it clears an existing one (the task comes back with
`startTime: null`), while leaving `dueAt` out of a PATCH keeps the current date.
A malformed `dueAt` (a non-string or an unparseable date) is a `400` on both
routes. A title is required on create and, when a PATCH supplies one, follows the
same rule: trimmed, non-empty, at most 500 characters.

### Calendar feed (subscribable .ics)

Each user can mint a private, subscribable calendar feed of their classes
(`calendar_items`, next 6 months) and incomplete tasks (`user_manual_tasks`):

- `POST /api/me/calendar-feed/token` (auth required) creates or regenerates the
  feed token and returns the full URL. Regenerating **immediately invalidates**
  the previous URL.
- `GET /feeds/calendar/<token>.ics` is **unauthenticated** - calendar apps
  cannot log in, so the UUID v4 token is the only credential. It resolves to a
  single user, is rate-limited per IP, is never logged, and returns `404` for an
  unknown or malformed token. Treat the URL like a password.

The token lives in `users.calendar_feed_token` (see `db/supabase-calendar-feed.sql`)
and is minted lazily on first request. ICS is generated by hand in `src/icsFeed.mjs`
(RFC 5545: CRLF endings, comma/semicolon/newline escaping, 75-octet line folding)
because `node-ical` is parse-only.

### Purdue link from the native app (issue #214)

The website links a Purdue identity through `GET /auth/purdue/connect` with the
session cookie. The native app cannot share that cookie with the system browser,
so it calls `POST /api/purdue/link-token` and opens the returned `connectUrl`
(`/auth/purdue/connect?t=<token>`) in an auth session; the callback finishes on
`boilerindyapp://purdue-linked?status=ok|error`. Tokens are signed with
`SESSION_SECRET`, bound to the student, expire after 10 minutes and are single
use; they never create a website session. Details and error reasons:
[docs/purdue-link.md](docs/purdue-link.md).

### Free Food (issue #46)

`src/freeFood.mjs` is a pure keyword matcher (`hasFreeFood(title, description)`).
`listCalendarItems` tags every calendar item with `freeFood: boolean`, which
powers a 🍕 badge + filter on the Events page and a dedicated `/free-food`
page. No schema change. The shared campus events (issue #30, behind
`CAMPUS_EVENTS_FEED`) carry the `free_food` their ingest stored instead; see
[docs/campus-events-feed.md](docs/campus-events-feed.md). Signed-out visitors
can open `/free-food` too (the public preview, issue #366): they get the shared
events with free food, from the session-free `GET /api/campus-events/free-food`.
Anyone can share the list or one campus event from it, and an event's link
opens the list on that event; see [docs/share-links.md](docs/share-links.md).

### Lost & Found (issue #47)

A standalone feature (not a board category): the `/lost-found` page lets students
post lost/found items, search them, and mark their own posts resolved. Backed by
the `lost_found_items` table (`db/supabase-lost-found.sql`) and CRUD endpoints under
`/api/lost-found`, with author-only edit/delete and the shared board profanity
filter applied to all text.

## Frontend details

- Framework: React 19 + Vite
- Styling: Tailwind CSS v4
- Auth: Supabase Auth + session sync with backend
- Maps: Leaflet + React Leaflet
- All API calls use relative paths, proxied to the backend by Vite in dev and by Vercel rewrites in production

## Useful commands

```bash
# From repo root
pnpm install --frozen-lockfile # Install backend dependencies
pnpm run dev                   # Start backend on :3000
pnpm run test:backend          # Run backend unit tests (node:test)
pnpm run test:e2e              # Run Playwright E2E suite (builds + previews the frontend,
                               # mocks the backend - no Supabase creds needed)
pnpm run check:conventions     # Dash scan + AI co-author trailer check, same as CI
pnpm run check:db              # Replay every db/ file on a scratch Postgres (PGHOST etc.), same as CI
pnpm run docs:routes           # Regenerate docs/api-routes.md, the route inventory a test keeps in step

# From boilerindy-react/
pnpm install --frozen-lockfile # Install frontend dependencies
pnpm run dev                   # Start frontend on :5173
pnpm run build                 # Production build
pnpm run preview               # Preview production build locally
pnpm run lint                  # Run ESLint

# Admin / maintenance scripts (from repo root, needs backend .env)
node scripts/grant-admin.mjs --email=you@gmail.com      # grant/revoke platform admin
node scripts/create-advertiser.mjs                       # mint an advertiser-portal account (password from
                                                         # ADVERTISER_PASSWORD or a hidden prompt, not --password)
node scripts/review-campaign.mjs                         # approve a pending ad campaign
node scripts/clear-purdue-link.mjs --email=you@gmail.com # clear a stale Purdue link
node scripts/cleanup-marketplace-photos.mjs              # count orphaned marketplace photos (--apply deletes them)
node scripts/signup-refs.mjs                             # sign-ups per marketing link and per week (counts only)
node scripts/test-marketplace-photo-storage.mjs ./test.jpg --live # live Storage smoke test (JPEG under 100 KB)
```

Every script that writes (`grant-admin`, `create-advertiser`, `review-campaign --status`,
`clear-purdue-link --apply`, `cleanup-marketplace-photos --apply` and
`test-marketplace-photo-storage --live`) prints the target Supabase project host and
asks you to type it back first. Pass `--yes` to skip the prompt; without a terminal
(CI, pipes) `--yes` is required or the script exits without writing.

Production's tables are on the AWS data API, so run these with `DATA_API_URL`
and `DATA_API_SERVICE_KEY` set.
`infra/aws-data-api/data-api.sh env-file ~/.local/share/boilerindy-data-api/data-api.env`
writes both to a file of their own (mode 600; it replaces the file it is given,
so never name `.env`), and
`node --env-file=$HOME/.local/share/boilerindy-data-api/data-api.env scripts/<name>.mjs`
adds them to what `.env` gives the script. Keeping them out of `.env` keeps
`pnpm run dev` off production's tables. A writing script then also prints
`Tables and RPCs go to the data API: data.boilerindy.app (DATA_API_URL)` before
it asks. Without them a script reads and writes Supabase's copy of the tables,
frozen at the 2026-12-01 move, so `cleanup-marketplace-photos` would count the
photos of every listing made since then as orphans.

## Conventions

**No em or en dashes.** Use a plain hyphen (`-`) everywhere - UI copy, code
comments, docs, and commit messages - instead of the em dash (U+2014) or the en
dash (U+2013). They read as machine-generated, so this repo bans them: CI fails
the build if either character appears anywhere in the source (the "No em/en
dashes" step of the `conventions` job in `.github/workflows/ci.yml`). When you
would reach for one, use a spaced hyphen ( - ), a comma, or a colon.

**No AI co-author trailers or footers.** Commit messages and pull request
descriptions must not carry a `Co-Authored-By:` trailer or a "Generated with"
or "Generated by" footer that credits an AI assistant (Claude, Copilot, Codex,
ChatGPT, Gemini, Cursor), nor a Claude Code session link into `claude.ai/code`
(a `Claude-Session:` trailer included). GitHub turns such a trailer into a
contributor badge on the repo. Crediting a person is fine. The `conventions` job
scans every commit in a pull request, every push to `develop` and `main`, and
the PR description; remove the line with `git commit --amend` or a rebase and
push again. For the description, edit it: the job reads it again on the next
push to the branch, since an edit alone starts no CI run. A commit that has
already landed on `develop` is not rewritten; it goes on the short exemption
list in `scripts/lib/conventions.mjs`, by full SHA with the reason.

**pnpm only.** Both `package.json` files refuse `npm install` and `yarn` through
a preinstall script that reads `npm_config_user_agent` (no package is
downloaded to do it), so a foreign lockfile or a differently resolved
`node_modules` cannot happen by accident.

**Committed git hooks.** `pnpm install` at the repo root (the `prepare` script,
`scripts/setup-git-hooks.mjs`) copies the hooks in `.githooks/` into the
clone's own hooks directory, `.git/hooks`, which every worktree shares, with a
copy of the checker they run. From then on `git commit` runs the dash scan on
the staged files and the trailer check on the message before anything reaches
CI. The copies sit outside every working tree, so checking out a branch, an
outside contributor's included, can neither add a hook nor change what one
runs. After `.githooks/` or the checker changes, run
`node scripts/setup-git-hooks.mjs` (a warm `pnpm install` can skip `prepare`);
in a clone set up before this, that also removes the old
`core.hooksPath=.githooks`. `git commit --no-verify` skips the hooks once; CI
still runs the same checks. `pnpm run check:conventions` runs them by hand over the tracked
files and the commits not yet on `origin/develop`. The rules live in
`scripts/lib/conventions.mjs` and are pinned by `test/conventions.test.mjs`, so
they are the same for everyone, whatever editor or AI assistant wrote the change.

**LF line endings everywhere.** `.gitattributes` sets `* text=auto eol=lf`, so git
normalizes text files to LF in the repository and checks them out as LF on every
platform. Without it a Windows checkout rewrites files as CRLF and `git status` shows
hundreds of modified files whose diffs are invisible. If you hit that state on an
existing clone, `git add --renormalize .` followed by `git checkout -- .` clears it.

## License

BoilerIndy is licensed under the Apache License, Version 2.0 (issue #189); the full text is in [LICENSE](LICENSE) and the attribution line in [NOTICE](NOTICE). The license covers the code only: it grants no rights to the BoilerIndy name or logo (section 6), which the trademark review in #112 will settle, and contributions are accepted under the same terms (section 5).
