# Error tracking (Sentry)

Issue #50. Both halves of the app report to Sentry's free tier: the Express API
to a Node project, the React app to a React project. With no DSN configured
both are fully off and zero events leave the machine, which is the local
default.

## Setup

| Where | Variable | Purpose |
| --- | --- | --- |
| Render (API) | `SENTRY_DSN` | Node project DSN. Blank disables the backend integration. |
| Vercel (web) | `VITE_SENTRY_DSN` | React project DSN, baked in at build time. Blank disables the client integration. |
| Vercel (build) | `SENTRY_AUTH_TOKEN`, `SENTRY_ORG`, `SENTRY_PROJECT` | Optional. Lets `@sentry/vite-plugin` upload hidden sourcemaps so production stack traces are readable. Skipped when the token is absent. |

Both `.env.example` files carry the blank entries.

## What is captured

**Backend** (`server.mjs`, top of file): `@sentry/node` with
`captureConsoleIntegration({ levels: ['error'] })`, so every `console.error`
at the roughly eighty catch-and-log sites becomes an event, plus uncaught
exceptions and unhandled rejections. `Sentry.setupExpressErrorHandler(app)`
captures anything that escapes a route handler with a 5xx status (or none),
ahead of the final stack-trace-free handler in `src/finalErrorHandler.mjs`.
That handler logs the `[unhandled]` line with `console.warn` when the Express
handler already captured the error (`res.sentry`) or when a body parser
rejected the request (a malformed or oversized body answers its own 400 or
413), so one escaped error is one event. Anything else stays a
`console.error`, such as an escaped error carrying an upstream's 4xx `status`,
which the Express handler skips.

**Cron ticks** (`POST /api/internal/push/run-reminders`,
`POST /api/internal/sources/resync`): a Supabase 5xx, timeout or dropped
connection is retried once after 1.5 s (`src/cronTick.mjs`, issue #242). One
that survives the retry is a `console.warn` in the Render log plus a
warning-level `captureMessage` fingerprinted by route and failure kind, so
Sentry keeps a single issue such as
`POST /api/internal/push/run-reminders: transient upstream failure (Supabase 504)`
whose event count is the trend to watch. If it climbs, look at the Supabase
project's compute and pooler settings rather than the app. Anything else that
fails inside a tick stays a `console.error`, one event per tick.

Inside the re-sync tick, each linked source's feed fetch gets the same single
retry (`retryOnceIfTransient`). A feed host still down after it is a
`console.warn` plus a warning-level
`runScheduleSync: transient calendar feed failure (<kind>)` message
fingerprinted by failure kind, such as `TypeError UND_ERR_CONNECT_TIMEOUT` or
`HTTP 503`, so one issue per kind counts how often feeds are down. A feed that
is gone or locked (401, 403, 404), a refused redirect or a feed that will not
parse stays a `console.error`.

**Assistant busy** (`POST /api/assistant`, issue #253): when Groq answers 429
on both the main model and the one retry on `GROQ_FALLBACK_MODEL`, the student
gets the friendly busy reply, the Render log gets a `console.warn` with
`retry-after` and the remaining token count, and Sentry gets a warning-level
`assistant: Groq rate limited` message fingerprinted by the Indianapolis
calendar date. That makes one issue per day whose event count is how many
questions met the cap; a steady climb is the cue to move off Groq's free tier.

**Groq fallback used** (every Groq call: the assistant and the board AI): when
the main model answers 429 and the client retries on `GROQ_FALLBACK_MODEL`, the
student still gets a reply, so the retry itself is the only sign the main model
is at its cap. Each one logs a `console.warn` with the two model ids and Sentry
gets a warning-level `ai: Groq primary model rate limited, used the fallback
model` message fingerprinted by the Indianapolis calendar date. If the fallback
fails for any reason other than its own 429, the main model's 429 is what the
route sees, so the student still gets the busy reply rather than an error.

A 5xx from the main model gets the same one retry (issue #447), with its own
`console.warn` (status, model ids and the start of Groq's body) and a
warning-level `ai: Groq primary model failed, used the fallback model` message
fingerprinted `groq-fallback-5xx` plus the date, so a Groq outage never counts
toward the rate-limit issue. When the fallback fails too, in any way, the main
model's 5xx is what the route sees: the assistant answers 502 with a friendly
"having trouble" line in the bubble and logs `console.error('Groq error:', ...)`,
which reaches Sentry as an error, since both models failing is worth a look.
Any other 4xx (a bad request, a bad key, a retired model id) is never retried;
a second model would fail the same way.

**Frontend** (`boilerindy-react/src/main.tsx`): `@sentry/react` is imported
lazily after first paint (`requestIdleCallback`) so it never sits in the
initial bundle. Until it is up, `src/lib/errorReporting.ts` covers the gap:

- `AppErrorBoundary` reports caught render errors through `reportError()`;
- `captureEarlyWindowErrors()` listens for window `error` and
  `unhandledrejection` events from before React renders;
- reports are buffered (at most 20, with a summary event for anything past
  that) and drained in order the moment `attachErrorSink()` runs after
  `Sentry.init`. The window listeners are removed at the same time, because
  Sentry installs its own and nothing should be reported twice.

So a crash during the first render, previously dropped because
`captureException` was still a no-op, now arrives a second or two later.

**Scrubbing**: `src/sentryScrub.mjs` is the shared `beforeSend` on both sides.
It drops user, cookies, auth headers and request bodies, and redacts emails,
JWTs, bearer tokens and hex secrets. Sentry's own identifiers (`event_id`,
`trace_id`, `release`, `debug_meta` and a few more, see `PASSTHROUGH_KEYS`)
are left alone: they have the same hex shape as a secret, and a redacted
`event_id` makes Sentry reject the whole envelope with a 400, which is what
silently dropped every event until 2026-09-14. Tracing is off
(`tracesSampleRate: 0`). Unit tests in `test/sentryScrub.test.mjs`.

**Dropped before sending** (frontend only): ahead of the scrubber,
`boilerindy-react/src/lib/sentryNoise.ts` drops an unhandled promise rejection
whose only exception is a bare network `TypeError` (`Load failed`,
`Failed to fetch`, or Firefox's `NetworkError when attempting to fetch
resource.`) with no stack. Sentry's fetch wrapper appends the host to those
messages and gives the error the stack of the fetch call, so a failed request
of the site's own still arrives in full. The bare form comes from a request
the site never made, such as a script the browser puts into the page
(BOILERINDY-REACT-7, 2026-11-29: Opera GX on an iPhone), and says nothing about
where. The SDK still counts each drop as a `before_send` client report, on the
project's Stats page. Unit tests in `boilerindy-react/src/lib/sentryNoise.test.ts`.

**Data collection**: `SENTRY_DATA_COLLECTION`, in the same file, is the
`dataCollection` option both `Sentry.init` calls pass. Sentry 11 replaced
`sendDefaultPii` with `dataCollection` and made an unset one collect the user
and their IP address, cookies, every header and request bodies. The constant
keeps the Sentry 10 `sendDefaultPii: false` baseline (no user or IP, no cookies
or bodies, forwarding and IP headers such as `x-forwarded-for` denied), and a
test fails if either side stops passing it. Without it, a backend error event
carries the student's IP in `x-forwarded-for`.

## Smoke test

Run this once after a deploy that touches the wiring, and whenever a DSN is
rotated. Each side needs a deliberate error; production produces none
organically.

**Backend**: in a browser signed in to https://www.boilerindy.app/ as an admin,
open

```
https://www.boilerindy.app/api/admin/sentry-test?confirm=1
```

It has to be the site's own address. The session cookie belongs to
`www.boilerindy.app`, which forwards `/api` to Render, so the Render address
(`boilerindy-api.onrender.com`) carries no session and answers 401 "You must
sign in to access this resource." The route is admin-only and answers 400
without `confirm=1`.

The response is the generic `{"error":{"message":"Internal server error.","status":500}}`.
Within a minute the Node project shows one new issue, the error itself from
the Express error handler (`Error`, marked unhandled), carrying "Sentry smoke
test raised via GET /api/admin/sentry-test at <time>". The Render log also has
the final handler's `[unhandled]` line for it, as a warning, which Sentry does
not forward. A second issue titled `consoleHandler` with the same message
means that line went out as a `console.error` again.

Resolve it once it arrives.

**Frontend**: open https://www.boilerindy.app/, wait a couple of seconds for
Sentry to initialise, then in the DevTools console run

```js
setTimeout(() => { throw new Error('Sentry smoke test') })
```

Sentry's global handler catches the uncaught error and one event should appear
in the React project, tagged with the deployed release (the full `main` commit).
Run it from a signed-out tab if you would rather not attach a session to the
event; the scrubber drops user data either way. Resolve it once it arrives.

## Verifying the early buffer locally

With `VITE_SENTRY_DSN` unset nothing attaches, so the behaviour is covered by
unit tests instead: `boilerindy-react/src/lib/errorReporting.test.ts` and
`boilerindy-react/src/components/AppErrorBoundary.test.tsx`.
