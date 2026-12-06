# Client data cache

The React app reads its public data through one TanStack Query client, with the
answers persisted to localStorage, so the dashboard paints the last known
shuttles, menus and garages before the backend answers, and Home and Transit
share one entry per dataset instead of each fetching their own (issue #251).
The server half of the same idea, the Vercel edge cache on `/api`, is in
[RATE_LIMITS.md](RATE_LIMITS.md) and issue #250; the two are complementary.

## Where it lives

- `boilerindy-react/src/lib/queryClient.ts`: the client, its retry policy, the
  localStorage persister and the rule for what may be persisted.
- `boilerindy-react/src/lib/queries/publicData.ts`: the keys, stale times,
  polling and hooks for the public reads, and `fetchJson`, which every
  query uses.
- `boilerindy-react/src/main.tsx`: the provider, above `AuthProvider`, so a
  later sign-out can clear the client.

## Keys and stale times

A cached answer is served without a network request for its stale time; after
that the next mount or window focus refetches in the background while the old
answer stays on screen.

| Key | Route | Stale | Polling |
|---|---|---|---|
| `['transit', 'routes']` | `GET /api/transit/routes` | 10 min | none |
| `['transit', 'stops']` | `GET /api/transit/stops` | 10 min | none |
| `['transit', 'vehicles']` | `GET /api/transit/vehicles` | 4 s | every 5 s while a Transit screen or the dashboard is open and the tab is visible |
| `['transit', 'places']` | `GET /api/transit/places` (#549) | 10 min | none; Home reads it only once it has the student's location |
| `['transit', 'arrivals', key]` | `GET /api/transit/arrivals?stop=` (#549) | 15 s | every 15 s, the server's per-place fill, while Home shows a bus whose route stops near the student and the tab is visible; kept in memory only (see below) |
| `['dining']` | `GET /api/dining` | 5 min | none; the Dining page's Refresh button fetches `?refresh=1` and writes the answer into this entry |
| `['dining', 'food', id, date]` | `GET /api/dining/foods/:id?date=` (#468) | 10 min | none; fetched when a dish is opened, kept in memory only (see below) |
| `['dining', 'upcoming']` | `GET /api/dining/upcoming` (#469) | 30 min | none; the Dining page's headliners and favorites coming up, and Home's favorite alert |
| `['parking']` | `GET /api/parking/garages` | 60 s | every 60 s while the parking page or the map's garage layer is open and the tab is visible |
| `['clubs', filters]` | `GET /api/clubs?...` | 30 min | none; one entry per set of filters holds every page fetched so far, and "Show more" appends the next |
| `['news', 'circuit']` | `GET /api/campus-news` | 30 min, or none for an answer with `ok: false` | none; read by the Campus news widget and the Clubs page (issue #470, [campus-news.md](campus-news.md)) |
| `['events', 'free-food']` | `GET /api/campus-events/free-food` | 60 s | none; the signed-out Free Food page's list, read only once auth has settled with no user (issue #366, [campus-events-feed.md](campus-events-feed.md#signed-out)). A signed-in student's page reads the calendar window below instead |
| `['alerts', 'campus']` | `GET /api/campus-alert` (#34) | 10 s | every 30 s on every page AppLayout renders while the tab is visible, for the campus alert banner; kept in memory only (see below), and a failed poll keeps the last answer so a banner that is up stays up ([campus-alerts.md](campus-alerts.md)) |

`refetchIntervalInBackground` is off for the polls, so a hidden tab stops
them (and stops spending the `transit-vehicles` budget); TanStack resumes them
when the tab is visible again. Public entries stay in memory for 24 hours
rather than TanStack's five-minute default, because the point is that a
dashboard opened tomorrow still paints from them.

Pages keep their own loading and error states, driven by the query: `isPending`
is the first load, `isError` is a notice beside whatever data is on screen (a
failed refetch never blanks a widget), and `dataUpdatedAt` feeds the "Updated
12:04" stamps.

## Per-user reads

The signed-in reads that several pages repeat go through the same client
(`boilerindy-react/src/lib/queries/userData.ts`, issue #327), fetched with
`authRequest` so a 401 still sends the browser to sign in. Every key starts
with `['me', userId]`, so two accounts on one browser never see each other's
rows, and the 30 s default stale time applies.

| Key | Route | Read by |
|---|---|---|
| `['me', userId, 'calendar', { categories, limit, from, shared }]` | `GET /api/me/calendar?...` | Home (its own window), Tasks (`from` rounded to local midnight 14 days back, so the key is stable within a day), Events and Free Food (one shared window, the only one with `shared`, which adds the shared campus events while the server's feed is on: [campus-events-feed.md](campus-events-feed.md)) |
| `['me', userId, 'classes', { limit, mode }]` | `GET /api/me/classes?...` | Home (display mode), Schedule (chronological) |
| `['me', userId, 'calendar-categories']` | `GET /api/me/calendar/categories` | Tasks |
| `['me', userId, 'tasks', 'meta']` | `GET /api/me/tasks/meta` | Tasks |
| `['me', userId, 'blocks']` | `GET /api/me/blocks` | Settings, Blocked users (issue #192) |
| `['me', userId, 'passkeys']` | Supabase Auth `GET /auth/v1/passkeys`, with this browser's Supabase session | Settings, Passkeys (issue #446), only while `VITE_PASSKEYS` is on; no retries |
| `['me', userId, 'purdue-email']` | `GET /api/me/purdue-email/status` | The Purdue email card on Settings and setup (issue #181); no retries |
| `['me', userId, 'dining-favorites']` | `GET /api/me/dining/favorites` | Home's favorite dish alert (issue #469); no retries. The Dining page reads the same route itself for its stars |
| `['me', userId, 'club-follows']` | `GET /api/me/club-follows` | Clubs, for its Follow toggles and Following view (issue #16); never retried on `club_follows_schema_missing`. A follow or unfollow (`useToggleClubFollow`) flips it at once, undoes only that club on a failure, then refetches it and every `['me', userId, 'calendar']` window, whose shared rows say which clubs are followed |

Ticking a task is an optimistic mutation (`useToggleTaskCompletion`): the tick
lands in the cached metadata at once, after cancelling any metadata fetch in
flight, then the server call runs. A refusal (the user-write limiter's 429, a
404 for an item a sync removed) restores the snapshot and the page shows why;
no response or a 5xx keeps the tick and the page mirrors it to the device
store, as before. The metadata is invalidated afterwards either way, so the
cache ends on the server's truth. The layout boards, grades, degree and study
groups keep their own local-first hooks. Dining favorites have no hook and no
device copy: the page reads and writes `/api/me/dining/favorites` directly,
signed in only.

Nothing under `['me', ...]` is ever persisted (`shouldDehydrateQuery` rejects
it), and both sign-out paths in `AuthContext` (the button, and Supabase's
SIGNED_OUT event from another tab or a revoked token) call `dropUserQueries`,
which aborts and removes the `['me', ...]` rows next to `clearAiCaches()`, so a
shared computer keeps nothing of the last student in memory either. Only those
rows: clearing the whole client would also empty the public snapshot in
localStorage that the next launch paints from. Writes that change these rows
elsewhere (linking a feed, a sync, deleting a source on the Connect page) call
`invalidateUserQueries`, so the dashboard does not serve pre-sync classes for
the rest of the stale window. Blocking and unblocking (issue #192) invalidate
them too, which is what refreshes the Blocked users list in Settings.

The task metadata query does not retry: the Tasks page has its own fallback
(the device store) and showed it after one failed read before the cache.

## Retries

`fetchJson` throws an `ApiError` with the HTTP status for any non-2xx answer
and, on a 429, the limiter's `Retry-After` in milliseconds. The client retries
network failures, 5xx answers and 429s up to three times; a 429 waits exactly
what the limiter asked, everything else backs off 1 s, 2 s, 4 s (capped at
30 s). Other 4xx answers never retry. A 429 whose `Retry-After` is longer
than 30 s is not retried at all: the limiters' windows are 15 minutes, and a
first load must show the limiter's message rather than a spinner for that
long. Retries only ever delay the first paint; once an entry holds data, a
failing refetch leaves it on screen.

Queries and mutations run with `networkMode: 'always'`: while the browser
reports itself offline a request fails at once instead of pausing until the
connection returns, which is what the pages' notices and the Tasks page's
device-store fallback wait on. A paused query would sit on a spinner and a
paused mutation would never reach that fallback.

## What is persisted, and why per-user data is not

Only successful queries whose key starts with `transit`, `dining`, `parking`,
`clubs` or `news` are written to localStorage (`shouldDehydrateQuery` in
`queryClient.ts`), under the key `boilerindy-query-cache`. This is public data,
identical for every student, so a device can hold it without knowing who is
signed in. Four public entries are left out on purpose. `['alerts', 'campus']`
(issue #34): a campus alert must come from a fresh read, since a stored one
could show an emergency that ended hours ago. `['transit', 'vehicles']`:
live positions are stale after 4 s, so persisting them would only paint
yesterday's buses on the map for a moment, and re-serialising the whole cache
on every 5 s poll is work nobody benefits from. `['transit', 'arrivals', ...]`
(issue #549) is the same: arrival times are stale within seconds. `['dining', 'food', ...]`
(issue #468): a dish's details are opened a few at a time, and keeping each
would only pile them up in storage. The per-user reads above carry the user id in their keys, are excluded from
persistence, and go with the rest of the client on sign-out, the same rule the
per-user localStorage stores already follow.

Two guards on the persisted rows:

- `maxAge` is 24 hours: older rows are dropped on restore.
- `buster` is a build id minted by `vite.config.js` (`define`, `__BUILD_ID__`)
  on every build, so a deploy discards the previous build's rows. That is what
  protects the UI from a persisted response shape it no longer expects.
- Restored rows are rebuilt with a 24 h `gcTime` (`hydrateOptions`). A
  row's own options only apply once a page observes it, so without this a
  restored entry no page opened within five minutes of launch would be
  collected and dropped from storage on the next save.
- Mutations are never written (`shouldDehydrateMutation` is always false). A
  mutation paused by the offline flag would otherwise be stored with its
  variables and rollback snapshot, which for a task tick is the user's task
  metadata, and sign-out removes queries only.

Where localStorage is missing or throws at startup (private mode), the app
runs the same client without a persister and nothing else changes. When the
serialised cache later outgrows the quota, the persister drops the oldest
queries and saves again (`removeOldestQuery`) rather than failing silently on
every save from then on.
