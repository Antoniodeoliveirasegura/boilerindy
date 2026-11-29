// The push ticks inside the API process (PUSH_TICKS_IN_PROCESS), in place of
// the pg_cron jobs that POST them (db/supabase-push.sql, README step 30, and
// db/supabase-push-fast-tick.sql, step 57).
//
// The read-only Disk IO check of 2026-11-29 found the production database
// doing almost nothing but run those two jobs: 1,728 of its 1,764 pg_cron runs
// a day, each a fresh Postgres backend, five writes to cron.job_run_details,
// an HTTP request queued through pg_net and its answer stored in
// net._http_response, together about 85% of all statement time. Worse, the
// run log means the database is never idle for two minutes, so Supabase's
// archive_timeout (120 s) forces a new 16 MB WAL file every two minutes, around
// the clock: nearly all of the data disk's traffic. Run here, the ticks read
// and write only what the routes always did, through PostgREST, and the
// database can go quiet between real requests.
//
// The routes stay (the same runners answer them), so pg_cron can call them
// again at any time, and a tick from both at once is safe: the fast tick holds
// one lock per process for its route and its timer alike, and every send is
// claimed in the database first (push_deliveries, the campus alert incident
// claims, the Live Activity state). With the timers on, nothing inside
// Supabase calls the API any more, so the Render instance stays awake only
// while something else calls it: the UptimeRobot monitor on /api/health/db
// every 5 minutes (docs/database-outage.md), and students. See
// docs/push-notifications.md#running-the-ticks-in-the-api-process.

export const FAST_TICK_MS = 60_000
export const REMINDER_TICK_MS = 5 * 60_000

/**
 * Starts both push ticks on timers. Each tick is called with `{ source }`, the
 * label its warnings and errors carry; a tick still running when its next turn
 * comes is skipped, not stacked, and one that throws is logged and runs again
 * on its next turn. The timers are unref'd, so they never hold the process
 * open on shutdown.
 *
 * @param {object}   options
 * @param {{ runFastTick: Function, runReminderTick: Function }} options.ticks
 *   the runners createPushRouter exposes as `router.pushTicks`
 * @param {number}   [options.fastMs]     the fast tick's interval
 * @param {number}   [options.reminderMs] the reminder run's interval
 * @param {object}   [options.log]        console by default
 * @param {Function} [options.schedule]   setInterval by default; the tests hand in a fake
 * @param {Function} [options.cancel]     clearInterval by default
 * @returns {() => void} stops both timers
 */
export function startPushTicks({
  ticks,
  fastMs = FAST_TICK_MS,
  reminderMs = REMINDER_TICK_MS,
  log = console,
  schedule = setInterval,
  cancel = clearInterval,
}) {
  const turn = (source, tick) => {
    let running = false
    return async () => {
      if (running) return
      running = true
      try {
        await tick({ source })
      } catch (error) {
        log.error(`${source}:`, error?.message || error)
      } finally {
        running = false
      }
    }
  }
  const timers = [
    schedule(turn('[push] in-process fast tick', ticks.runFastTick), fastMs),
    schedule(turn('[push] in-process reminder run', ticks.runReminderTick), reminderMs),
  ]
  for (const timer of timers) timer?.unref?.()
  log.log(`[push] in-process ticks on: the fast tick every ${fastMs / 1000} s, the reminder run every ${reminderMs / 1000} s`)
  return () => {
    for (const timer of timers) cancel(timer)
  }
}
