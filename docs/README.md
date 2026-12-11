# Documentation index

Feature and ops notes for BoilerIndy, one line per document taken from that
document's own opening paragraph. The repository overview, setup steps and
coding conventions live in the root [README.md](../README.md).

## Documents

- [advertiser-portal.md](advertiser-portal.md) - scope and architecture of the advertiser portal, with M1 (auth, leads) and M2 (campaigns dashboard) shipped.
- [analytics.md](analytics.md) - privacy-conscious usage analytics stored in our own Supabase, with no third-party trackers, no pixel and no external script (issue #51), and the sign-up source: which marketing link brought each new account.
- [api-routes.md](api-routes.md) - every route the backend serves, generated from `server.mjs` and `src/routes/` by `pnpm run docs:routes` and kept in step by a test (issue #191).
- [api-error-codes.md](api-error-codes.md) - the standard JSON error envelope, used by new code and by every code in the table it lists (issue #218).
- [aws-data-api.md](aws-data-api.md) - the tables and database functions on PostgreSQL 17 behind a self-hosted PostgREST at `https://data.boilerindy.app/rest/v1/`, both on one EC2 instance, with sign-in and the marketplace photos left on Supabase: what runs where and what it costs, the setup, the cutover and its rollback, and running it day to day.
- [brand.md](brand.md) - the nominative fair use posture that names Purdue only to describe who the app is for and uses none of the university's identity assets (issue #112).
- [campus-alerts.md](campus-alerts.md) - IU's emergency alert for the Indianapolis campus in a banner on the website and the app, behind `CAMPUS_ALERTS` (off by default, and the kill switch): the source, the rule that ends an alert, timing, failure handling and what is not done yet (issue #34).
- [campus-events-feed.md](campus-events-feed.md) - the shared campus events on `/events` and `/free-food`, for every student including one with no linked calendar, behind `CAMPUS_EVENTS_FEED` (off by default): which reads get them, what is listed and what a student sees (issue #30), and the free food a signed-out visitor sees (issue #366).
- [campus-events-ingest.md](campus-events-ingest.md) - the cron route that reads Purdue's and IU's public events calendars into the shared `campus_events` table every 6 hours, with a dry run that writes nothing, Jev's classification of new listings behind `CAMPUS_EVENTS_CLASSIFY`, and the first downtown source, White River State Park, behind `CAMPUS_EVENTS_DOWNTOWN` (issue #30).
- [campus-news.md](campus-news.md) - the latest headlines from The Circuit, Purdue Indy's student newspaper, behind the "Campus news" dashboard widget and `GET /api/campus-news`: headlines, excerpts and links only (issue #470).
- [client-cache.md](client-cache.md) - the TanStack Query layer in the React app: the public reads persisted to localStorage so the dashboard paints from the last visit, with their keys, stale times, polling and retry rules (issue #251).
- [clubs.md](clubs.md) - the searchable directory of Purdue student organizations behind the `/clubs` page and `GET /api/clubs` (issue #16), and following a club: the follow routes, and the "Clubs I follow" pill its events get on `/events` and `/free-food`.
- [data-api.md](data-api.md) - two variables, `DATA_API_URL` and `DATA_API_SERVICE_KEY`, that send the API's tables and database functions to a PostgREST other than Supabase's while sign-in and the marketplace photos stay on Supabase, so moving only the data is a configuration change: what goes where, the settings, and how to check and undo it. Unset in production, which changes nothing.
- [database-outage.md](database-outage.md) - when the Supabase database cannot be reached: the 2026-11-03 outage on the Nano instance, how to tell (`GET /api/health/db`, the log line, the Sentry issue, the `Database health` workflow), how to restart and what to watch, the 503 `database_unavailable` the API answers meanwhile, and the scheduled jobs trimmed to lighten the load.
- [demo-calendars.md](demo-calendars.md) - the made-up Purdue timetable and Brightspace calendar for the account Apple's reviewers sign in with: two links on BoilerIndy's own origin that the server builds itself and never fetches, behind `DEMO_CALENDARS` (on by default), and how to add them (issue #521).
- [dining.md](dining.md) - menus, hours and open/closed status for the two shared dining halls, behind `GET /api/dining` and the `/dining` page (issue #119).
- [email-code-sign-in.md](email-code-sign-in.md) - signing in or up on `/login` with a code Supabase emails to any address (6 to 10 digits, as its Email OTP Length says), with no password, as in the iOS app (issue #638): how the code step checks it and makes the backend session, and the Supabase templates and SMTP it needs.
- [error-tracking.md](error-tracking.md) - Sentry reporting from the Express API and the React app, fully off when no DSN is configured (issue #50).
- [keep-warm.md](keep-warm.md) - why Render's free tier spins the backend down after about 15 minutes without a request, and what the app does about the cold start (issue #164).
- [marketplace-photos.md](marketplace-photos.md) - how the app and the website authorize a direct Supabase Storage upload with the student session, up to six ordered photos per listing.
- [moderation.md](moderation.md) - how students report what other students post and block each other, how an admin works the one report queue at `/admin/reports` (issue #192) and the email each new report sends to the abuse inbox so the queue gets its 24 hour look, what the Privacy page promises about reports and blocks and which tests pin it, and the photo queue at `/admin/photos` that holds new marketplace photos for an admin behind `MARKETPLACE_PHOTO_REVIEW` (issue #504).
- [motion.md](motion.md) - how things move on boilerindy.app: the duration and easing tokens, what animates and when, Reduce Motion, and how to add an animation that fits.
- [parking-status.md](parking-status.md) - live garage availability for Purdue Indianapolis students, behind the `/parking` page, the campus map layer and `GET /api/parking/garages` (issue #14).
- [purdue-email-verification.md](purdue-email-verification.md) - how a student links a `@purdue.edu` address to their BoilerIndy account by typing a six-digit code mailed to it, with no Purdue CAS round trip and no admin or database step (issue #181).
- [purdue-link.md](purdue-link.md) - the short-lived, single-use token that lets the native app link a Purdue identity without the `pih.sid` session cookie (issue #214).
- [passkeys.md](passkeys.md) - passkey sign-in on the website (issue #446) and in the iOS app, which share the relying party ID `boilerindy.app`: the two switches it ships behind (`VITE_PASSKEYS`, `PASSKEY_SIGN_IN`, both on in production since 2026-12-06), the Supabase settings (with the apex origin the app needs) and the order to turn it on, and the association file the apex serves for the app with the Vercel domain setting it depends on.
- [push-notifications.md](push-notifications.md) - Web Push deadline reminders: the `/settings` card, the `/api/push/` routes behind it, and the reminder runner the Supabase scheduler triggers every 5 minutes (issue #9); the native app's Expo push tokens and their delivery (issue #194); the fast tick (every minute) and Track this bus, the app's Live Activity, sent over APNs (issue #550).
- [RATE_LIMITS.md](RATE_LIMITS.md) - the configurable, in-memory rate limiting that protects the backend, keyed by the signed-in user id when a session exists and otherwise by client IP.
- [schedule-import.md](schedule-import.md) - how a student gets their classes and due dates into BoilerIndy, and why the production path is a pasted link (issue #120).
- [scheduled-jobs-in-process.md](scheduled-jobs-in-process.md) - the hourly calendar re-sync and the 6-hourly campus events ingest on the API server's own timers instead of pg_cron's calls through pg_net, behind `SCHEDULED_JOBS_IN_PROCESS` (off by default): the slots, the switch-over that pauses the two jobs, and how to check it; and the Supabase Auth call every 6 hours, on the same switch, that keeps the Supabase Free project from being paused for inactivity.
- [share-links.md](share-links.md) - the Share buttons on `/transit`, `/dining` and `/free-food` (the list, or one campus event), the link each one sends, and the link preview cards a chat app shows for it.
- [shared-campus-events.md](shared-campus-events.md) - the design for campus events that are shared rather than owned by one student's feed, and the public sources chosen for it; the table, the ingest and the read path are built, the read path behind a switch (issue #30).
- [sign-in-with-apple.md](sign-in-with-apple.md) - how deleting the account of a student who signs in with Apple revokes their Sign in with Apple token through Apple's REST API, which Apple asks of every app that offers it, with the token the native app sends, the four Apple settings and how to check them.
- [source-resync.md](source-resync.md) - the cron job that re-imports every connected calendar feed on a schedule, instead of only when the student presses Sync (issue #12).
- [supabase-email-templates/](supabase-email-templates/README.md) - the Magic Link, Confirm signup and Reset Password templates Supabase Auth mails from its dashboard, generated in the design of every email the API sends, and how to paste them.
- [third-party-content.md](third-party-content.md) - where the maps, pictures, listings and data that BoilerIndy shows come from, how each reaches the student, and the terms it is used under, with the open questions the owner still has to settle (issue #530).
- [widget-reads.md](widget-reads.md) - the small public reads the app's Home Screen widgets and Siri call: the next buses at a stop with the stop list behind the widget's picker, and one dining hall's day (issue #549, for the app's #173).

## History

Kept for the record, not maintained:

- [security/security-audit-2026-07-16.md](security/security-audit-2026-07-16.md) - the read-only, multi-agent security review of 2026-07-16. Its findings (#123-#142) were closed by #143 and #144, and the file is kept unedited as history.

## See also

- [../README.md](../README.md) - repository overview, setup and conventions.
- [../SECURITY.md](../SECURITY.md) - the security posture, the dependency audit and the accepted operational risks.
- [../INCIDENT-RESPONSE.md](../INCIDENT-RESPONSE.md) - the runbook for a suspected or confirmed security incident.
