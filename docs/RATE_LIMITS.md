# API Rate Limiting

BoilerIndy protects its backend with configurable, in-memory rate limiting
(implemented in [`rateLimiter.mjs`](../src/rateLimiter.mjs)). Buckets are keyed by
the signed-in user id when a session exists, otherwise by client IP.

When a limit is hit the API responds `429` with a user-friendly message,
standard `RateLimit-*` headers, and a `Retry-After` header. The first blocked
request per window is logged to the server console with the offending key,
method, and route pattern for abuse review. It names the pattern
(`/feeds/calendar/:file`) rather than the concrete path, because a path can carry
a credential such as the calendar feed token (#422).

## Endpoint coverage

Every bucket below is a `createRateLimiter` call in `server.mjs` except three:
`login-code-mail` and `ai-board-tags` are `createRateWindow` counters, not
middleware, as their rows say, and `purdue-link-flow` is a `createRateLimiter`
built in [`purdueLinkThrottle.mjs`](../src/purdueLinkThrottle.mjs). The AI
limits `ai-assistant` and `ai-board` are ordinary buckets since issue #191.
[`rateLimitDocs.test.mjs`](../test/rateLimitDocs.test.mjs) fails the build when a
limiter or one of its routes is missing from this table, or when the table names
a route the server does not serve, so it cannot drift from the code again (#201).

| Limiter | Endpoints | Default limit | Window | Keyed by |
|---|---|---|---|---|
| `sign-in` | `POST /api/auth/sign-in`, `PATCH /api/me/profile`, `POST /api/me/provider-confirm`, `POST /api/me/delete-account`, `POST /api/advertiser/sign-in` | 20 | 15 min | IP |
| `account-create` | `POST /api/auth/register-supabase`, `POST /api/advertiser/request-access` | 10 | 1 hour | IP |
| `password-reset` | `POST /api/advertiser/forgot-password`, `POST /api/advertiser/reset-password` | 10 | 1 hour | IP |
| `session-sync` | `POST /api/auth/supabase-sync` (the inner per-user cap) | 120 | 15 min | Supabase user (`sub` of the request's token, or `supabaseUserId`), falls back to IP (#217) |
| `session-sync-ip` | `POST /api/auth/supabase-sync` (outer cap so one address cannot mint unlimited user buckets), `POST /api/auth/password-reset-complete` | 600 | 15 min | IP |
| `purdue-link-token` | `POST /api/purdue/link-token` (native app Purdue link handoff, issue #214) | 20 | 15 min | user, falls back to IP |
| `login-code` | `POST /api/auth/sign-in/verify` (two-step sign-in code checks, the outer cap; each code also allows only five guesses, counted in `sign_in_challenges` so parallel requests cannot share one count; a request with no pending sign-in skips it, so stray requests cannot spend a shared address's bucket) | 30 | 15 min | IP |
| `login-code-account` | `POST /api/auth/sign-in/verify` (the inner per-account cap, across addresses and restarted sign-ins; skipped without a pending sign-in) | 10 | 1 hour | the pending sign-in's user (only a correct password sets it) |
| `login-code-send` | `POST /api/auth/sign-in/resend` (each mails a new sign-in code; skipped without a pending sign-in) | 10 | 1 hour | IP |
| `login-code-mail` (a `createRateWindow`, not a middleware: the account is known only after the password checks out, so the route answers the 429 itself) | `POST /api/auth/sign-in`, `POST /api/auth/register-supabase`, `POST /api/auth/sign-in/resend` (every sign-in code mailed to one account) | 10 | 1 hour | user |
| `purdue-verify` | `POST /api/me/purdue-email/request`, `POST /api/me/purdue-email/verify` (Purdue email-code verification, issue #181: bounds the codes mailed to any one address and the guesses at a code; see [purdue-email-verification.md](purdue-email-verification.md)) | 10 | 1 hour | user, falls back to IP |
| `purdue-link-flow` | `GET /auth/purdue/connect`, `POST /auth/purdue/dev/link`, `GET /auth/purdue/callback` (the steps that spend a link attempt, checked before the student is loaded; a blocked caller is redirected, to the app with `reason=rate-limited` or to `/settings?error=purdue-link-throttled`, rather than answered with a JSON 429; issue #293) | 30 | 15 min | handoff token (only a validly signed, unexpired, unspent one), then user, then IP |
| `board-write` | `POST /api/board/posts`, `POST /api/board/posts/:id/reply`, `POST /api/board/posts/:id/upvote`, `PATCH /api/board/posts/:id`, `POST /api/guide`, `POST /api/guide/:id/upvote`, `POST /api/study-groups`, `POST /api/study-groups/:id/join`, `POST /api/study-groups/:id/leave`, `POST /api/marketplace`, `PATCH /api/marketplace/:id`, `POST /api/marketplace/:id/report`, `PUT /api/me/profile-card`, `POST /api/connections` | 30 | 10 min | user, falls back to IP |
| `lost-found-write` | `POST /api/lost-found`, `PATCH /api/lost-found/:id` | 30 | 10 min | user, falls back to IP |
| `user-write` | `POST /api/purdue/mock-link`, `DELETE /api/sources/:sourceId`, `POST /api/me/tasks/calendar/complete`, `POST /api/me/tasks/manual`, `PATCH /api/me/tasks/manual/:id`, `DELETE /api/me/tasks/manual/:id`, `POST /api/me/grades`, `PATCH /api/me/grades/:id`, `DELETE /api/me/grades/:id`, `PUT /api/me/degree`, `PUT /api/me/schedule-overrides`, `POST /api/me/calendar-feed/token`, `DELETE /api/lost-found/:id`, `PUT /api/me/dashboard`, `PUT /api/me/app-dashboard`, `PUT /api/me/services`, `POST /api/me/dining/favorites`, `DELETE /api/me/dining/favorites`, `DELETE /api/board/posts/:id`, `PATCH /api/guide/:id/pin`, `DELETE /api/guide/:id`, `PATCH /api/me/study-groups/opt-in`, `DELETE /api/study-groups/:id`, `POST /api/deals`, `PATCH /api/deals/:id`, `DELETE /api/deals/:id`, `DELETE /api/marketplace/:id`, `PATCH /api/connections/:requesterId`, `DELETE /api/connections/:otherId`, `POST /api/me/blocks/:userId`, `POST /api/me/blocks/content/:targetType/:targetId`, `DELETE /api/me/blocks/:userId`, `PUT /api/me/club-follows/:organizationKey`, `DELETE /api/me/club-follows/:organizationKey` | 120 | 15 min | user, falls back to IP |
| `report` | `POST /api/reports` (every report on student content, see [moderation.md](moderation.md); the marketplace's own report route keeps `board-write`) | 20 | 1 hour | user, falls back to IP |
| `advertiser-write` | `POST /api/advertiser/campaigns`, `PATCH /api/advertiser/campaigns/:id` | 60 | 15 min | advertiser portal session (`req.session.advertiserId`), falls back to IP |
| `source-sync` | `POST /api/sources/purdue/schedule`, `POST /api/sources/brightspace/schedule`, `POST /api/sync/:sourceId` | 30 | 15 min | user, falls back to IP |
| `public-read` | `GET /api/transit/stops`, `GET /api/transit/routes`, `GET /api/transit/places`, `GET /api/parking/garages`, `GET /api/push/config`, `GET /api/dining`, `GET /api/dining/foods/:id`, `GET /api/dining/upcoming`, `GET /api/dining/today`, `GET /api/campus-news`, `GET /api/campus-alert`, `GET /api/campus-events/free-food`, `GET /api/campus-events`, `GET /api/demo/calendars/:file` (session-free upstream proxies, #215; the dish details and look-ahead reads, #468 and #469; the widgets' stop list and one hall's day, #549; campus news, #470; IU's campus alert for the banners, polled every 30 s by the website through the edge and every 60 s by the app, #34; the signed-out Free Food page's read of the shared campus events, #366, and the read of every one for the native app's guests, boilerindy-app #202; the demo calendars for the App Review account, built in-process, #521; registered before the session middleware so their responses never set a cookie and the Vercel edge can store them, #250) | 120 | 15 min | hash of the session cookie when the request carries one, falls back to IP (#250) |
| `public-read-ip` | `GET /api/transit/stops`, `GET /api/transit/routes`, `GET /api/transit/places`, `GET /api/parking/garages`, `GET /api/push/config`, `GET /api/dining`, `GET /api/dining/foods/:id`, `GET /api/dining/upcoming`, `GET /api/dining/today`, `GET /api/campus-news`, `GET /api/campus-alert`, `GET /api/campus-events/free-food`, `GET /api/campus-events`, `GET /api/demo/calendars/:file` (outer cap so one address cannot mint unlimited cookie buckets) | 1200 | 15 min | IP |
| `transit-vehicles` | `GET /api/transit/vehicles` (polled every 5 s per open Transit screen on the website and in the app, 180 per 15 min; also served with `Cache-Control: public, max-age=4, s-maxage=4, stale-while-revalidate=8` so browsers and the Vercel edge absorb repeats) | 240 | 15 min | hash of the session cookie when the request carries one, falls back to IP (#250) |
| `transit-vehicles-ip` | `GET /api/transit/vehicles` (outer cap so one address cannot mint unlimited cookie buckets) | 2400 | 15 min | IP |
| `widget-read` | `GET /api/transit/arrivals` (the next buses at a stop for the app's Home Screen widgets and Siri, #549, see [widget-reads.md](widget-reads.md); answered from a 15 s cache per stop. A widget sends no cookie, so every phone behind one address shares that address's bucket, hence the roomy limit), `POST /api/live-activities`, `PATCH /api/live-activities/:activityId`, `DELETE /api/live-activities/:activityId` (Track this bus, the app's Live Activity, signed in or out, #550, see [push-notifications.md](push-notifications.md#track-this-bus-the-live-activity): a start, a new push token, an end, a few writes per bus tracked, each activity alive 30 minutes at most) | 600 | 15 min | hash of the session cookie when the request carries one, falls back to IP (#250) |
| `widget-read-ip` | `GET /api/transit/arrivals`, `POST /api/live-activities`, `PATCH /api/live-activities/:activityId`, `DELETE /api/live-activities/:activityId` (outer cap so one address cannot mint unlimited cookie buckets) | 2400 | 15 min | IP |
| `clubs-read` | `GET /api/clubs` (served from an hours-long cache, but search-as-you-type sends several requests per query) | 300 | 15 min | IP |
| `marketplace-read` | `GET /api/marketplace/:id` (reveals the seller's email, so enumeration-sensitive, #114) | 100 | 15 min | user, falls back to IP |
| `marketplace-photo` | `POST /api/marketplace/photos/authorize` (see [photo setup and lifecycle](marketplace-photos.md)) | 20 | 1 hour | user, falls back to IP |
| `calendar-feed` | `GET /feeds/calendar/:file` (the signed feed URL a calendar app polls; no session, so the token is the only credential) | 60 | 15 min | IP |
| `push-write` | `PUT /api/push/settings`, `POST /api/push/subscriptions`, `DELETE /api/push/subscriptions`, `POST /api/me/push-token`, `DELETE /api/me/push-token` (the native app's Expo push token, issue #194) | 30 | 15 min | user, falls back to IP |
| `push-test` | `POST /api/push/test` (sends a real notification to every registered browser and phone) | 10 | 1 hour | user, falls back to IP |
| `ad-event` | `POST /api/spotlight/:campaignId/event` (impression and click beacons from the spotlight rails, one per ad shown) | 200 | 5 min | user, falls back to IP |
| `analytics` | `POST /api/usage/events` (the first-party usage beacon, batched by the client, #51) | 60 | 5 min | user, falls back to IP |
| `admin-write` | `PATCH /api/admin/leads/:id`, `PATCH /api/admin/campaigns/:id`, `POST /api/admin/advertisers`, `POST /api/admin/purdue-links/clear`, `POST /api/admin/deleted/:type/:id/restore`, `DELETE /api/admin/deleted/:type/:id`, `POST /api/admin/hidden/marketplace/:id/unhide`, `POST /api/admin/hidden/marketplace/:id/takedown`, `PATCH /api/admin/reports/:id`, `POST /api/admin/photo-review/:id/approve`, `POST /api/admin/photo-review/:id/reject` (the marketplace photo queue, see [moderation.md](moderation.md#photo-review)), `POST /api/admin/campus-bord/read` (Campus Bord's Read now, see [campus-events-ingest.md](campus-events-ingest.md#campus-bord)) | 60 | 15 min | user, falls back to IP |
| `ai-assistant` | `POST /api/assistant` (metered only while a Groq key is configured; the offline router's answers are free. Keeps its pre-envelope 429 body, a string `error`, which the assistant panel renders) | 40 | 1 hour | user, falls back to IP |
| `ai-board` | `POST /api/board/ai-suggestions` | 30 | 1 hour | user, falls back to IP |
| `ai-board-tags` (a `createRateWindow`, not a middleware: the auto-tagger inside `POST /api/board/posts` skips its inference call over the limit, and the post is saved untagged) | `POST /api/board/posts` | 30 | 1 hour | user |

The new-report alert email (`src/reportAlerts.mjs`) is not a bucket and has no
`RATE_LIMIT_*` setting. It spaces itself out in process, because Resend's free
daily quota is shared with the sign-in codes: the first report is mailed at once,
then the gap starts at 5 minutes and doubles to an hour while reports keep
arriving, so a flood sends about 27 emails a day. See
[moderation.md](moderation.md#new-report-alerts).

Read-only endpoints (`GET /api/...`) are generally not limited: they are
session-gated, cheap, and limiting them would hurt normal navigation. Two
exceptions: the session-free upstream proxies (dining, transit, parking), the
signed-out campus events reads and the demo calendars (#521) use the `public-read`
bucket (vehicles and the widgets' arrivals have their own) so an anonymous
client cannot burn the upstream quota, the database or the server's time
building feeds, and
`GET /api/marketplace/:id`, which returns the seller's contact
email and is therefore enumeration-sensitive; `marketplace-read` throttles the
bulk id-sweeps that would harvest every seller's address (#114).

### Row caps

A rate limit slows a script down; a row cap bounds what it can store. These
create routes count the caller's rows right before the insert and answer `409`
with the standard error shape, `{ error: { message, status: 409 } }`, once the
cap is reached (#202). The caps are constants in
[`userWriteCaps.mjs`](../src/userWriteCaps.mjs), not environment variables.

The count is not atomic with the insert. Parallel requests that all count
before any of them inserts each get through, so one burst can overshoot a cap
by nearly the write limiter's whole remaining budget (`user-write` allows 120
requests per 15 minutes and `advertiser-write` 60, counted per server
instance); the first request after the burst is refused. That race is
accepted. A count query that fails does not block the write either: the route
logs the failure with its HTTP status and goes on to the insert.

| Route | Cap | Counted per |
|---|---|---|
| `POST /api/me/tasks/manual` | 500 manual tasks | user |
| `POST /api/me/grades` | 500 courses | user |
| `POST /api/me/dining/favorites` | 300 favorites (re-saving one the user already has still succeeds at the cap) | user |
| `PUT /api/me/club-follows/:organizationKey` | 100 clubs followed (following one already followed still succeeds at the cap). Its `409` carries the code `club_follows_limit`, and it reads the follows instead of counting them, so a failed read answers its error rather than letting the write through (issue #16, see [clubs.md](clubs.md#following-a-club)) | user |
| `POST /api/sources/purdue/schedule`, `POST /api/sources/brightspace/schedule` | 20 linked calendars, of either provider, demo links included. The hourly re-sync fetches every one, so the cap also bounds what one account can queue there ([source-resync.md](source-resync.md)) | user |
| `POST /api/advertiser/campaigns` | 20 campaigns in `draft` (campaigns pending review, active, paused or ended do not count) | advertiser |

The draft cap does not bound the admin review queue. An advertiser who submits
or ends each draft frees its slot, so a create-then-submit loop can keep adding
`pending_review` campaigns, slowed only by `advertiser-write` (about 30 pairs
per 15 minutes). `GET /api/admin/campaigns` returns the newest 200 rows, so a
long loop can push genuine submissions out of that view. Capping pending or
total campaigns per advertiser is an open owner decision.

### How the web app handles a refusal

The React client treats any `4xx` from a write as the server refusing that one
request, not as being offline
([`writeFailure.ts`](../boilerindy-react/src/lib/writeFailure.ts), #202). The
page stays online, undoes what it showed optimistically and shows the
response's `error.message`, so a `409` cap or a `429` limit reads the same as
the server wrote it. Only a request that got no response, or a `5xx`, keeps a
page's offline behaviour: the dashboard and Services layouts and the selected
major stay in the local cache until the next successful save. A refused layout
or major save puts back the value the server last accepted. The Tasks page and
the grade tracker keep no device-only copy of a write: one that gets no response
or a `5xx` is undone and reported with a way to try again, because a copy kept
only on the device looked saved and was lost on the next visit. The Tasks page
uses device-only tasks only when the server answers that its task tables are
missing.

## Configuration

Every limiter can be tuned through environment variables - no code changes:

```bash
RATE_LIMIT_ENABLED=false              # master switch (default: true)
RATE_LIMIT_<NAME>_MAX=<n>             # request budget per window
RATE_LIMIT_<NAME>_WINDOW_MS=<ms>      # window length in milliseconds
```

`<NAME>` is the limiter name upper-cased with non-alphanumerics replaced by
`_`, e.g. `board-write` → `RATE_LIMIT_BOARD_WRITE_MAX`.

## Notes / limitations

- Counters live in process memory: restarting the server resets all windows,
  and multi-instance deployments count per instance. Move the store to Redis
  (or similar) before scaling horizontally.
- When deploying behind a reverse proxy or CDN, configure Express
  `trust proxy` so `req.ip` reflects the real client address; otherwise all
  anonymous traffic shares one bucket.
- The public reads (`public-read`, `public-read-ip`, `transit-vehicles`,
  `transit-vehicles-ip`, `widget-read`, `widget-read-ip`) answer with
  `Cache-Control: public` and run before the session middleware, so the
  Vercel edge can serve signed-in polls too. An edge hit never reaches this
  process and does not count against any bucket (#250). The app's widgets
  call Render directly, so for them only the phone's own HTTP cache applies.
