import express from 'express'
import {
  applyDowntownSwitch,
  planPublicFreeFoodItems,
  planSharedCalendarItems,
  readPublicCampusEventRows,
  readPublicFreeFoodRows,
} from '../campusEventsFeed.mjs'
import { campusYmd, nextCampusClockTime, runCampusEventsIngest } from '../campusEventsIngest.mjs'
import { isTransientFailure } from '../cronTick.mjs'
import { DB_FEATURES, isSchemaMissingError, respondDbError, respondSchemaMissing } from '../dbErrors.mjs'
import { CAMPUS_BORD_READ_AT, enabledEngageSources } from '../sharedEvents.mjs'

// Shared campus events (issue #30): the ingest cron route, the public
// free-food read behind a signed-out visitor's /free-food (issue #366), and
// the public read of every campus event behind the native app's Events for a
// guest (boilerindy-app #202). The
// Supabase pg_cron job in db/supabase-campus-events-ingest.sql calls the
// ingest every 6 hours with the same bearer token as the source re-sync, or
// this process runs it on its own timer with SCHEDULED_JOBS_IN_PROCESS on
// (docs/scheduled-jobs-in-process.md), and
// src/campusEventsIngest.mjs does the work: fetch the public campus
// calendars, plan the rows (src/sharedEvents.mjs), upsert them into
// campus_events and sweep what each source no longer lists. `?dryRun=1` (or
// `{ "dryRun": true }`) answers the rows a run would write and writes nothing.
// With CAMPUS_EVENTS_CLASSIFY on, a real run also asks Jev about new and
// edited listings (src/campusEventsClassify.mjs), and with
// CAMPUS_EVENTS_DOWNTOWN on it reads White River State Park's calendar too
// (and with CAMPUS_EVENTS_LIBRARY on the Central Library's), which the
// free-food read then lists, and with CAMPUS_EVENTS_CAMPUS_BORD on Campus
// Bord's events, read once a day: by the in-process timer at 11:15, or by an
// admin's hand (GET and POST /api/admin/campus-bord), or with
// CAMPUS_BORD_RELAY_SECRET set by a GitHub workflow that relays the board's
// answer (GET and POST /api/internal/campus-events/campus-bord), since
// Cloudflare challenges this server's request to the board. See
// docs/campus-events-ingest.md and, for the read, docs/campus-events-feed.md.

const ROUTE = 'POST /api/internal/campus-events/ingest'
const ADMIN_READ_ROUTE = 'POST /api/admin/campus-bord/read'
const RELAY_ROUTE = 'POST /api/internal/campus-events/campus-bord'
const RELAYED = 'Campus Bord is read from GitHub, as Cloudflare blocks this server: run the "Campus Bord read" workflow in GitHub Actions instead.'
const READ_AT_TEXT = `${CAMPUS_BORD_READ_AT.hour}:${String(CAMPUS_BORD_READ_AT.minute).padStart(2, '0')}`
const CAMPUS_BORD_DB_ERROR = { ...DB_FEATURES.campus_events, fallback: "Could not check Campus Bord's read. Please try again." }

// One read of the free-food rows serves this process for a minute. The ingest
// writes them every 6 hours, so that costs nothing in freshness, and it holds
// the database to a read a minute however many visitors, or query strings
// that miss the edge cache, arrive.
const PUBLIC_FREE_FOOD_CACHE_KEY = 'campus-events:free-food'
const PUBLIC_FREE_FOOD_CACHE_MS = 60 * 1000
const PUBLIC_FREE_FOOD_DB_ERROR = { ...DB_FEATURES.campus_events, fallback: 'Could not load free food events. Please try again.' }
// The read of every campus event keeps its own copy for the same minute.
const PUBLIC_EVENTS_CACHE_KEY = 'campus-events:all'
const PUBLIC_EVENTS_DB_ERROR = { ...DB_FEATURES.campus_events, fallback: 'Could not load campus events. Please try again.' }

/**
 * The signed-out free-food read (issue #366), mounted by server.mjs in its
 * public reads block, before the session middleware, so it never sees a
 * session: GET /api/campus-events/free-food answers the shared campus events
 * with free food to anyone, from campus_events alone (src/campusEventsFeed.mjs),
 * and never a student's own calendar rows. GET /api/campus-events answers every
 * shared campus event the same way. The answer is the same for every caller,
 * so the edge may cache it; a failed read is never cached anywhere.
 *
 * @param {object}   deps
 * @param {object}   deps.supabase               the Supabase client
 * @param {Function} deps.publicReadIpRateLimit  the per-address cap across the public reads
 * @param {Function} deps.publicReadRateLimit    the shared public-read bucket
 * @param {Function} deps.getCached              server.mjs's shared TTL cache (createStaleCache in
 *   src/upstreamFetch.mjs): never caches a failure, and serves the last good rows while a refresh fails
 * @param {boolean}  [deps.sharedEventsFeed]     CAMPUS_EVENTS_FEED: off answers no events and reads nothing,
 *   as the signed-in pages then list no shared rows either
 * @param {boolean}  [deps.downtownEnabled]      CAMPUS_EVENTS_DOWNTOWN: off leaves the downtown rows out
 *   (applyDowntownSwitch), as the signed-in pages do
 */
export function createCampusEventsPublicRouter({
  supabase,
  publicReadIpRateLimit,
  publicReadRateLimit,
  getCached,
  sharedEventsFeed = false,
  downtownEnabled = false,
}) {
  const router = express.Router()

  async function handlePublicFreeFood(_req, res) {
    try {
      const rows = sharedEventsFeed
        ? await getCached(PUBLIC_FREE_FOOD_CACHE_KEY, PUBLIC_FREE_FOOD_CACHE_MS, () => readPublicFreeFoodRows(supabase))
        : []
      // Planned per request, so a cached read still drops a listing once it is
      // over. A minute in the browser and five at the edge, which may serve the
      // expired copy while it refreshes, so a Render cold start does not stall
      // a visitor arriving from a shared link.
      res.set('Cache-Control', 'public, max-age=60, s-maxage=300, stale-while-revalidate=600')
      res.json({ ok: true, items: applyDowntownSwitch(planPublicFreeFoodItems(rows), downtownEnabled) })
    } catch (error) {
      // An empty list here would read as "no free food" to every visitor.
      res.set('Cache-Control', 'no-store')
      respondDbError(res, error, PUBLIC_FREE_FOOD_DB_ERROR)
    }
  }

  // The same answer for every campus event, free food or not: the native app's
  // Events for a guest (boilerindy-app #202), planned by the signed-in read's
  // rules (planSharedCalendarItems) with both categories.
  async function handlePublicCampusEvents(_req, res) {
    try {
      const rows = sharedEventsFeed
        ? await getCached(PUBLIC_EVENTS_CACHE_KEY, PUBLIC_FREE_FOOD_CACHE_MS, () => readPublicCampusEventRows(supabase))
        : []
      res.set('Cache-Control', 'public, max-age=60, s-maxage=300, stale-while-revalidate=600')
      res.json({ ok: true, items: applyDowntownSwitch(planSharedCalendarItems(rows), downtownEnabled) })
    } catch (error) {
      // An empty list here would read as "no events" to every guest.
      res.set('Cache-Control', 'no-store')
      respondDbError(res, error, PUBLIC_EVENTS_DB_ERROR)
    }
  }

  router.get('/api/campus-events/free-food', publicReadIpRateLimit, publicReadRateLimit, handlePublicFreeFood)
  router.get('/api/campus-events', publicReadIpRateLimit, publicReadRateLimit, handlePublicCampusEvents)

  return router
}

// Why a source failed, for the run line: its error without the source key it
// starts with, on one line and cut short, since a refusal carries the start
// of the site's page ("iu_events responded 500: ..." reads as
// "iu_events=failed (responded 500: ...)").
const FAILURE_REASON_MAX = 160
function failureReason({ key, error }) {
  let reason = String(error || 'no reason given').replace(/\s+/g, ' ').trim()
  if (reason.startsWith(`${key} `)) reason = reason.slice(key.length + 1)
  return reason.length > FAILURE_REASON_MAX ? `${reason.slice(0, FAILURE_REASON_MAX - 3)}...` : reason
}

function wantsDryRun(req) {
  const flag = String(req.query?.dryRun ?? '').trim().toLowerCase()
  return ['1', 'true', 'yes', 'on'].includes(flag) || req.body?.dryRun === true
}

// What a responder from src/dbErrors.mjs would send, as { status, body }, so
// the runner answers its route and its timer alike.
function captureAnswer(respond) {
  const answer = { status: 200, body: null }
  respond({
    status(code) {
      answer.status = code
      return this
    },
    json(body) {
      answer.body = body
      return this
    },
  })
  return answer
}

/**
 * The ingest cron route, and the admin's Campus Bord routes. The router also
 * carries the ingest's runner as `router.runIngest` and Campus Bord's daily read
 * as `router.readCampusBord` (each resolving to { status, body }), for the
 * in-process timers SCHEDULED_JOBS_IN_PROCESS turns on (src/scheduledJobs.mjs).
 *
 * @param {object}   deps
 * @param {object}   deps.supabase               the Supabase client
 * @param {string}   deps.PUSH_CRON_SECRET       the cron bearer token; empty leaves the route to the 404
 * @param {Function} deps.pushCronSecretMatches  checks an Authorization header against it
 * @param {Function} deps.warnCronTransient      server.mjs's warning for a transient database
 *   failure that survived its retry
 * @param {object}   deps.clubDirectoryCache     server.mjs's club directory (src/boilerlinkClubs.mjs),
 *   which says which BoilerLink organizations are Indianapolis ones; read only with BoilerLink on
 * @param {boolean|string[]} deps.engageEnabled  CAMPUS_EVENTS_ENGAGE through engageSourcesFromSetting:
 *   the Engage event searches to read as well (`boilerlink`, `thespot`), or `true` for both;
 *   both sites' robots.txt disallows /api/, and only Purdue has agreed (off by default)
 * @param {boolean} [deps.downtownEnabled]       CAMPUS_EVENTS_DOWNTOWN: White River State Park's calendar too
 *   (off by default); a run before README step 49 leaves it out
 * @param {boolean} [deps.libraryEnabled]        CAMPUS_EVENTS_LIBRARY: with the downtown switch on, the
 *   Central Library's calendar too (off by default, held for a permission email)
 * @param {boolean} [deps.campusBordEnabled]     CAMPUS_EVENTS_CAMPUS_BORD: Campus Bord's events too, read
 *   once a day, by `router.readCampusBord` alone (off by default)
 * @param {boolean} [deps.campusBordTimer]       SCHEDULED_JOBS_IN_PROCESS: the in-process timer reads
 *   Campus Bord daily; without it only an admin's hand does
 * @param {string}   [deps.CAMPUS_BORD_RELAY_SECRET] the bearer token of .github/workflows/campus-bord-read.yml,
 *   which reads the board and relays its answer; set, it mounts the relay routes, the card counts the
 *   workflow as the daily read, and Read now points to it. Empty leaves the routes to the 404
 * @param {Function} [deps.campusBordRelaySecretMatches] checks an Authorization header against it
 * @param {Function} [deps.requireAuth]          with requireAdmin and adminWriteRateLimit, mounts the admin's
 *   Campus Bord routes: GET /api/admin/campus-bord and POST /api/admin/campus-bord/read
 * @param {Function} [deps.requireAdmin]
 * @param {Function} [deps.adminWriteRateLimit]
 * @param {Function|null} [deps.classify]        the Jev hook from createCampusEventsClassifier
 *   (CAMPUS_EVENTS_CLASSIFY with TYPESAFE_API_KEY), null when classification is off
 * @param {object}  [deps.ingestOptions]         passed to runCampusEventsIngest (tests hand in
 *   fetchImpl, sleep and now)
 */
export function createCampusEventsRouter({
  supabase,
  PUSH_CRON_SECRET,
  pushCronSecretMatches,
  warnCronTransient,
  clubDirectoryCache,
  engageEnabled = false,
  downtownEnabled = false,
  libraryEnabled = false,
  campusBordEnabled = false,
  campusBordTimer = false,
  CAMPUS_BORD_RELAY_SECRET = '',
  campusBordRelaySecretMatches = () => false,
  classify = null,
  ingestOptions = {},
  requireAuth,
  requireAdmin,
  adminWriteRateLimit,
}) {
  const router = express.Router()
  // The tests hand in the ingest's clock; the once-a-day check reads the same one.
  const clock = () => ingestOptions.now ?? new Date()

  // One run at a time: the sweep of one run must not delete what an
  // overlapping run just wrote. The lock is per process and shared by the
  // route and the in-process timer (SCHEDULED_JOBS_IN_PROCESS,
  // src/scheduledJobs.mjs), whichever calls first. `source` is what a warning
  // or an error names; the timer always asks for a real run. Only
  // readCampusBord asks for Campus Bord.
  let ingestInFlight = false
  // This process's last read of Campus Bord: { at, ok, listings, merged, rows, error }.
  let lastCampusBordRead = null
  async function runIngest({ source = ROUTE, dryRun = false, campusBord = false, campusBordBody } = {}) {
    if (ingestInFlight) {
      return { status: 409, body: { error: { message: 'A campus events ingest is already running.', status: 409 } } }
    }
    ingestInFlight = true
    try {
      let clubs = []
      // Only BoilerLink needs the directory: on TheSpot every organization is an Indianapolis one.
      if (enabledEngageSources(engageEnabled).has('boilerlink') && clubDirectoryCache) {
        const { directory } = await clubDirectoryCache.get()
        if (directory?.ok) clubs = directory.clubs
      }
      const summary = await runCampusEventsIngest({ ...ingestOptions, client: supabase, dryRun, engageEnabled, downtownEnabled, libraryEnabled, campusBordEnabled: campusBordEnabled && campusBord, campusBordBody, clubs, classify })
      // A downtown source left out before README step 49 reads as skipped
      // (its own warning says why), and one that failed says why.
      const brief = summary.sources
        .filter((s) => s.enabled)
        .map((s) => `${s.key}=${s.ok ? s.rows : s.schemaMissing ? 'skipped' : `failed (${failureReason(s)})`}`)
        .join(' ')
      const jev = summary.classify?.mode
        ? `, jev ${summary.classify.mode}: ${summary.classify.reused} reused, ${summary.classify.asked} asked, ${summary.classify.failed} failed, ${summary.classify.deferred} left for the next run`
        : ''
      console.log(`[campus-events] ${dryRun ? 'dry run' : 'run'}: ${brief}, ${summary.totals.rows} rows${dryRun ? '' : `, ${summary.upserted} upserted`}${jev} in ${summary.durationMs} ms`)
      const board = campusBord && !dryRun ? summary.sources.find((s) => s.key === 'campus_bord' && s.enabled) : null
      if (board) {
        lastCampusBordRead = { at: summary.startedAt, ok: board.ok, listings: board.listings ?? 0, merged: board.merged ?? 0, rows: board.rows ?? 0, error: board.ok ? null : failureReason(board) }
      }
      return { status: 200, body: summary }
    } catch (error) {
      if (isSchemaMissingError(error)) return captureAnswer((res) => respondSchemaMissing(res, DB_FEATURES.campus_events, error))
      if (isTransientFailure(error)) {
        warnCronTransient(source, error)
        return { status: 503, body: { error: { message: 'Campus events ingest skipped: the database is unavailable, the next run will retry.', status: 503 } } }
      }
      console.error(`${source}:`, error?.message || error)
      return { status: 500, body: { error: { message: 'Campus events ingest failed.', status: 500 } } }
    } finally {
      ingestInFlight = false
    }
  }
  router.post('/api/internal/campus-events/ingest', async (req, res, next) => {
    if (!PUSH_CRON_SECRET) return next()
    if (!pushCronSecretMatches(req.get('authorization'))) {
      return res.status(401).json({ error: { message: 'Invalid cron secret.', status: 401 } })
    }
    const { status, body } = await runIngest({ dryRun: wantsDryRun(req) })
    res.status(status).json(body)
  })

  // Campus Bord's one read a day, as its owner asked: the in-process timer
  // reads it at CAMPUS_BORD_READ_AT on the campus clock, and an admin may by
  // hand once that has passed while no read has succeeded that day. A read that
  // failed does not count, so it can be tried again. The GitHub workflow's run
  // by hand forces a read past both rules (readCampusBord's `force`).

  // A read holds the day once it ran at today's read time, give or take the
  // minute a timer may fire early, so one forced before then leaves the day's
  // own read, of the events approved by 11:00, still to come.
  const holdsDay = (at, today) =>
    campusYmd(new Date(at)) === today && campusYmd(new Date(nextCampusClockTime(new Date(at).getTime() + 60_000, CAMPUS_BORD_READ_AT))) !== today

  // When today's read succeeded: this process's own read, or after a restart the
  // newest row a read of Campus Bord wrote.
  // shortcut: a read whose every listing collapsed into another source's row
  // writes no row of its own, so a restart after it reads the day as unread;
  // store each read in a table if Campus Bord's own rows ever run that thin.
  async function campusBordReadOn(today) {
    if (lastCampusBordRead?.ok && holdsDay(lastCampusBordRead.at, today)) return lastCampusBordRead.at
    const { data, error } = await supabase
      .from('campus_events')
      .select('last_seen_at')
      .eq('source_key', 'campus_bord')
      .order('last_seen_at', { ascending: false })
      .limit(1)
    if (error) throw error
    const at = data?.[0]?.last_seen_at
    return at && holdsDay(at, today) ? new Date(at).toISOString() : null
  }

  // What the admin's card shows, and what a read checks first.
  async function campusBordStatus(nowMs = clock().getTime()) {
    const today = campusYmd(new Date(nowMs))
    const nextAt = nextCampusClockTime(nowMs, CAMPUS_BORD_READ_AT)
    // Until today's read time has passed, the next one is today's.
    const opened = campusYmd(new Date(nextAt)) !== today
    const readTodayAt = campusBordEnabled && opened ? await campusBordReadOn(today) : null
    let blocked = null
    if (!campusBordEnabled) blocked = 'Campus Bord is switched off on the server (CAMPUS_EVENTS_CAMPUS_BORD).'
    else if (!opened) blocked = `Campus Bord approves the day's events by 11:00, so its read opens at ${READ_AT_TEXT} in Indianapolis.`
    else if (readTodayAt) blocked = 'Campus Bord was already read today. It is read once a day.'
    const scheduled = campusBordEnabled && (campusBordTimer || Boolean(CAMPUS_BORD_RELAY_SECRET))
    return {
      enabled: campusBordEnabled,
      scheduled,
      readAt: READ_AT_TEXT,
      nextReadAt: scheduled ? new Date(nextAt).toISOString() : null,
      readTodayAt,
      lastRead: lastCampusBordRead,
      canRead: !blocked,
      blocked,
    }
  }

  // Checked and read under one flag, so two calls at once cannot both find the
  // day unread. `at` is the timer's slot, as a timer may fire a moment early.
  // `body` is the board's answer as the GitHub workflow relayed it; `force`, its
  // run by hand, skips the read time and the once a day, never the switch.
  let campusBordReading = false
  async function readCampusBord({ source = ADMIN_READ_ROUTE, at = 0, body, force = false } = {}) {
    if (campusBordReading) return { status: 409, body: { error: { message: 'Campus Bord is being read right now.', status: 409 } } }
    campusBordReading = true
    try {
      const { enabled, blocked } = await campusBordStatus(Math.max(clock().getTime(), at))
      if (blocked && !(force && enabled)) return { status: 409, body: { error: { message: blocked, status: 409 } } }
      return await runIngest({ source, campusBord: true, campusBordBody: body })
    } finally {
      campusBordReading = false
    }
  }

  // With the relay on, this server's own read gets Cloudflare's challenge, so
  // the card's Read now points to the workflow instead.
  const forAdmin = (status) => (CAMPUS_BORD_RELAY_SECRET && !status.blocked ? { ...status, canRead: false, blocked: RELAYED } : status)

  if (requireAuth) {
    router.get('/api/admin/campus-bord', requireAuth, requireAdmin, async (_req, res) => {
      try {
        res.json({ campusBord: forAdmin(await campusBordStatus()) })
      } catch (error) {
        respondDbError(res, error, CAMPUS_BORD_DB_ERROR)
      }
    })
    router.post('/api/admin/campus-bord/read', adminWriteRateLimit, requireAuth, requireAdmin, async (_req, res) => {
      try {
        if (CAMPUS_BORD_RELAY_SECRET) {
          const { blocked } = forAdmin(await campusBordStatus())
          return res.status(409).json({ error: { message: blocked, status: 409 } })
        }
        const { status, body } = await readCampusBord()
        if (status !== 200) return res.status(status).json(body)
        res.json({ campusBord: await campusBordStatus() })
      } catch (error) {
        respondDbError(res, error, CAMPUS_BORD_DB_ERROR)
      }
    })
  }

  // The GitHub workflow's relay (.github/workflows/campus-bord-read.yml): GET
  // answers the card's status, so the workflow reads the board only while
  // today's read is open, and POST hands in the board's answer, which takes
  // the same once-a-day check and run as any other read; with ?force=1, the
  // workflow's run by hand, it reads whatever the hour or the day's reads.
  function relayAllowed(req, res, next) {
    if (!CAMPUS_BORD_RELAY_SECRET) return next('route')
    if (!campusBordRelaySecretMatches(req.get('authorization'))) {
      return res.status(401).json({ error: { message: 'Invalid relay secret.', status: 401 } })
    }
    next()
  }
  router.get('/api/internal/campus-events/campus-bord', relayAllowed, async (_req, res) => {
    try {
      res.json({ campusBord: await campusBordStatus() })
    } catch (error) {
      respondDbError(res, error, CAMPUS_BORD_DB_ERROR)
    }
  })
  router.post('/api/internal/campus-events/campus-bord', relayAllowed, async (req, res) => {
    try {
      // Never undefined: that would have this server fetch the board itself.
      const { status, body } = await readCampusBord({ source: RELAY_ROUTE, body: req.body ?? null, force: req.query.force === '1' })
      res.status(status).json(body)
    } catch (error) {
      respondDbError(res, error, CAMPUS_BORD_DB_ERROR)
    }
  })

  // The runners, for server.mjs to put on timers with SCHEDULED_JOBS_IN_PROCESS
  // on (startScheduledJobs in src/scheduledJobs.mjs) instead of waiting for
  // pg_cron to POST the ingest. They need no PUSH_CRON_SECRET: that guards only the route.
  router.runIngest = runIngest
  router.readCampusBord = readCampusBord
  return router
}
