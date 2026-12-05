// The source re-sync and the campus events ingest inside the API process
// (SCHEDULED_JOBS_IN_PROCESS), in place of the pg_cron jobs that POST them
// through pg_net: boilerindy-source-resync (db/supabase-source-resync.sql,
// README step 32) and boilerindy-campus-events-ingest
// (db/supabase-campus-events-ingest.sql, step 44).
//
// Since the push ticks moved into the API (src/pushTicks.mjs), these two are
// the only active pg_cron jobs that call out of the database. Run here, they
// no longer keep PUSH_CRON_SECRET in a job command (with cron.log_statement
// on, each run most likely writes its command, secret included, to the
// Postgres log), no longer cost the Nano instance a fresh backend and a pg_net
// request every run, and no longer need pg_net, which a database host other
// than Supabase may not offer.
//
// Each job keeps its pg_cron slot, in UTC as pg_cron reads a schedule: the
// re-sync at minute 17 of every hour, the ingest at 00:41, 06:41, 12:41 and
// 18:41. So the Render log keeps its times, and a deploy cannot push the
// ingest back by up to 6 hours, as an interval counted from boot would. A
// slot the process misses (asleep, restarting) is not made up; the next one
// runs. The routes stay, and the same runners answer them, so pg_cron can call
// them again at any time. A call from both at once is safe: each job holds one
// lock per process, shared by its route and its timer, and the second caller
// is answered 409. See docs/scheduled-jobs-in-process.md.
//
// A third job keeps Supabase awake. Since 2026-12-01 the tables live on the
// AWS data API (DATA_API_URL, docs/aws-data-api.md), so only sign-ins
// (Supabase Auth) and photo uploads (Supabase Storage) still reach Supabase's
// database, and Supabase pauses a Free plan project that shows too little
// database activity over a week. A quiet week, such as the winter break, would
// leave sign-in down until someone restored the project. So every 6 hours, at
// 05:23, 11:23, 17:23 and 23:23 UTC, the server asks Supabase Auth for the
// first page of users, one user long: GoTrue reads it from auth.users. Four a
// day rather than one, as Supabase's page on pausing speaks of a handful of
// requests each day. It goes through Auth because supabase-js sends Auth to
// SUPABASE_URL whatever DATA_API_URL says (src/dataApi.mjs), while Supabase's
// own Data API (/rest/v1/) is to be switched off.
//
// With CAMPUS_EVENTS_CAMPUS_BORD on, a fourth job reads Campus Bord once a day,
// at 11:15 on the campus clock (CAMPUS_BORD_READ_AT): its moderators approve the
// day's new events by 11:00. The other runs never read it.

import { nextCampusClockTime } from './campusEventsIngest.mjs'
import { CAMPUS_BORD_READ_AT } from './sharedEvents.mjs'

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS

// A slot comes every `everyMs` from the Unix epoch, `atMs` past it.
export const RESYNC_SLOT = Object.freeze({ everyMs: HOUR_MS, atMs: 17 * MINUTE_MS }) // '17 * * * *'
export const INGEST_SLOT = Object.freeze({ everyMs: 6 * HOUR_MS, atMs: 41 * MINUTE_MS }) // '41 */6 * * *'
export const KEEP_ALIVE_SLOT = Object.freeze({ everyMs: 6 * HOUR_MS, atMs: 5 * HOUR_MS + 23 * MINUTE_MS }) // '23 5,11,17,23 * * *'

export const RESYNC_LABEL = '[resync] in-process run'
export const INGEST_LABEL = '[campus-events] in-process run'
export const KEEP_ALIVE_LABEL = '[keep-alive] Supabase Auth'
export const CAMPUS_BORD_LABEL = "[campus-events] Campus Bord's daily read"

/**
 * The first slot strictly after `nowMs`, in epoch milliseconds.
 *
 * @param {number} nowMs
 * @param {{ everyMs: number, atMs: number }} slot
 */
export function nextSlotAfter(nowMs, { everyMs, atMs }) {
  const sinceLast = (((nowMs - atMs) % everyMs) + everyMs) % everyMs
  return nowMs - sinceLast + everyMs
}

const clockUtc = (ms) => new Date(ms).toISOString().slice(11, 16)

// The ingest logs a line for every run it finishes, but the re-sync only when
// sources were due (src/routes/sources.mjs), so a quiet hour would leave no
// trace of its timer: this line fills that gap. Either job answers 409 when a
// call from its route holds the lock.
function resyncLine({ status, body } = {}) {
  if (status === 409) return 'skipped, a run from the route was still going'
  if (status === 200 && !body?.due) return `nothing due, ${body?.scanned ?? 0} sources checked in ${body?.durationMs ?? 0} ms`
  return null
}
function ingestLine({ status } = {}) {
  return status === 409 ? 'skipped, a run from the route was still going' : null
}
// The read logs its run line; one the router would not start says why (switched
// off, already read that day, or another run still going).
function campusBordLine({ status, body } = {}) {
  return status === 409 ? `skipped. ${body?.error?.message ?? 'Another run was still going.'}` : null
}

/**
 * The keep-alive's one read: the first page of Supabase Auth's users, one
 * user long, which GoTrue reads from auth.users in Supabase's database. Logs
 * one line, how long Auth took to answer or the error's message, and nothing
 * from the user it read. Resolves either way; it never throws.
 *
 * @param {object}   options
 * @param {object}   options.supabase  the server's client (createServerClient in src/dataApi.mjs)
 * @param {object}   [options.log]     console by default
 * @param {Function} [options.now]     Date.now by default
 * @returns {Promise<{ ok: boolean, ms: number }>}
 */
export async function pingSupabaseAuth({ supabase, log = console, now = Date.now }) {
  const started = now()
  let error = null
  try {
    // supabase-js answers an Auth failure with `error` and throws only
    // anything else, such as a body it cannot read.
    const answer = await supabase.auth.admin.listUsers({ page: 1, perPage: 1 })
    error = answer.error
  } catch (thrown) {
    error = thrown ?? new Error('no reason given')
  }
  const ms = now() - started
  if (!error) {
    log.log(`${KEEP_ALIVE_LABEL} answered in ${ms} ms`)
    return { ok: true, ms }
  }
  // A status of 0 is supabase-js's mark for a request that never got an answer.
  const status = Number.isInteger(error.status) && error.status > 0 ? ` (HTTP ${error.status})` : ''
  log.error(`${KEEP_ALIVE_LABEL} failed: ${error.message || error}${status}`)
  return { ok: false, ms }
}

/**
 * Starts the jobs on timers that fire at their slots. The runners are called
 * with `{ source, at }`, the label their warnings and errors carry and the
 * slot's time in epoch milliseconds, and resolve to the route's
 * `{ status, body }`; the keep-alive logs its own line (pingSupabaseAuth). A
 * run still going when its next slot comes is skipped, not stacked; one that
 * throws is logged with its label, and the next slot runs as usual. The timers
 * are unref'd, so they never hold the process open on shutdown.
 *
 * @param {object}   options
 * @param {Function} options.runResync  the runner createSourcesRouter exposes as `router.runResync`
 * @param {Function} options.runIngest  the runner createCampusEventsRouter exposes as `router.runIngest`
 * @param {Function} [options.readCampusBord] the read createCampusEventsRouter exposes as
 *   `router.readCampusBord`, handed in only with CAMPUS_EVENTS_CAMPUS_BORD on
 * @param {object}   options.supabase   the server's client, for the keep-alive
 * @param {object}   [options.log]      console by default
 * @param {Function} [options.now]      Date.now by default
 * @param {Function} [options.schedule] setTimeout by default; the tests hand in a fake
 * @param {Function} [options.cancel]   clearTimeout by default
 * @returns {() => void} stops the timers
 */
export function startScheduledJobs({ runResync, runIngest, readCampusBord, supabase, log = console, now = Date.now, schedule = setTimeout, cancel = clearTimeout }) {
  if (typeof runResync !== 'function' || typeof runIngest !== 'function' || typeof supabase?.auth?.admin?.listUsers !== 'function') {
    throw new Error('startScheduledJobs needs runResync, runIngest and the Supabase client')
  }
  const turn = ({ label, run, line }) => {
    let running = false
    return async (at) => {
      if (running) {
        log.log(`${label}: skipped, the last run is still going`)
        return
      }
      running = true
      try {
        const text = line(await run({ source: label, at }))
        if (text) log.log(`${label}: ${text}`)
      } catch (error) {
        log.error(`${label}:`, error?.message || error)
      } finally {
        running = false
      }
    }
  }
  // `next(ms)` is the job's first slot strictly after `ms`.
  const onSlots = (job) => {
    const fire = turn(job)
    let target = job.next(now())
    let timer = null
    const arm = () => {
      timer = schedule(due, Math.max(0, target - now()))
      timer?.unref?.()
    }
    // The next slot counts from the one just due, not from the clock, so a
    // timer that fires a moment early cannot run the job twice, and slots
    // missed while the process was paused are skipped, not made up. Armed
    // before the run starts, so a long run never delays the next slot.
    const due = () => {
      const slot = target
      target = job.next(Math.max(now(), slot))
      arm()
      void fire(slot)
    }
    const first = target
    arm()
    return { first, stop: () => cancel(timer) }
  }
  const every = (slot) => (ms) => nextSlotAfter(ms, slot)
  const jobs = [
    onSlots({ label: RESYNC_LABEL, next: every(RESYNC_SLOT), run: runResync, line: resyncLine }),
    onSlots({ label: INGEST_LABEL, next: every(INGEST_SLOT), run: runIngest, line: ingestLine }),
    onSlots({ label: KEEP_ALIVE_LABEL, next: every(KEEP_ALIVE_SLOT), run: () => pingSupabaseAuth({ supabase, log, now }), line: () => null }),
  ]
  if (typeof readCampusBord === 'function') {
    jobs.push(onSlots({ label: CAMPUS_BORD_LABEL, next: (ms) => nextCampusClockTime(ms, CAMPUS_BORD_READ_AT), run: readCampusBord, line: campusBordLine }))
  }
  const [resync, ingest, keepAlive, campusBord] = jobs
  const readAt = `${CAMPUS_BORD_READ_AT.hour}:${String(CAMPUS_BORD_READ_AT.minute).padStart(2, '0')}`
  log.log(
    `[scheduled-jobs] in-process re-sync, ingest and keep-alive on: the source re-sync at minute 17 of every hour, next ${clockUtc(resync.first)} UTC; ` +
      `the campus events ingest at 00:41, 06:41, 12:41 and 18:41 UTC, next ${clockUtc(ingest.first)} UTC; ` +
      `the Supabase Auth keep-alive at 05:23, 11:23, 17:23 and 23:23 UTC, next ${clockUtc(keepAlive.first)} UTC` +
      (campusBord ? `; Campus Bord's daily read at ${readAt} in Indianapolis, next ${clockUtc(campusBord.first)} UTC` : ''),
  )
  return () => {
    for (const job of jobs) job.stop()
  }
}
