import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  INGEST_LABEL,
  INGEST_SLOT,
  RESYNC_LABEL,
  RESYNC_SLOT,
  nextSlotAfter,
  startScheduledJobs,
} from '../src/scheduledJobs.mjs'

// The in-process re-sync and ingest (SCHEDULED_JOBS_IN_PROCESS): a fake clock
// and a fake schedule record each timer, so a test moves the clock and fires a
// slot by hand; nothing waits on a real clock.

const at = (iso) => Date.parse(iso)
const MINUTE = 60_000
const HOUR = 60 * MINUTE

function fakeClock(iso) {
  let nowMs = at(iso)
  return {
    now: () => nowMs,
    set: (next) => {
      nowMs = at(next)
    },
  }
}

// Each job re-arms its timer with the same function, so a timer's `fn` says
// which job it belongs to: `armed(fn)` is that job's live timer.
function fakeTimers() {
  const timers = []
  const schedule = (fn, ms) => {
    const timer = { fn, ms, unrefed: false, cancelled: false, fired: false, unref() { this.unrefed = true } }
    timers.push(timer)
    return timer
  }
  const cancel = (timer) => {
    timer.cancelled = true
  }
  const armed = (fn) => timers.filter((t) => t.fn === fn && !t.fired && !t.cancelled)
  const fire = (timer) => {
    timer.fired = true
    timer.fn()
  }
  return { timers, schedule, cancel, armed, fire }
}

function fakeLog() {
  const lines = { log: [], error: [] }
  return { lines, log: { log: (...args) => lines.log.push(args.join(' ')), error: (...args) => lines.error.push(args.join(' ')) } }
}

// A run is started, not awaited, when its slot fires; this lets it finish.
const settle = () => new Promise((resolve) => setImmediate(resolve))

const quietHour = async () => ({ status: 200, body: { ok: true, scanned: 3, due: 0, durationMs: 12 } })
const ingested = async () => ({ status: 200, body: { ok: true } })

// Starts both jobs at `iso` and hands back what a test needs to drive them.
function started(iso, { runResync = quietHour, runIngest = ingested } = {}) {
  const clock = fakeClock(iso)
  const { timers, schedule, cancel, armed, fire } = fakeTimers()
  const { lines, log } = fakeLog()
  const stop = startScheduledJobs({ runResync, runIngest, log, now: clock.now, schedule, cancel })
  const [resyncTimer, ingestTimer] = timers
  return {
    clock,
    timers,
    lines,
    stop,
    resync: { fn: resyncTimer.fn, armed: () => armed(resyncTimer.fn), fire: () => fire(armed(resyncTimer.fn)[0]) },
    ingest: { fn: ingestTimer.fn, armed: () => armed(ingestTimer.fn), fire: () => fire(armed(ingestTimer.fn)[0]) },
  }
}

test('the slots are the pg_cron ones, in UTC: minute 17 of every hour, and 00:41, 06:41, 12:41 and 18:41', () => {
  assert.deepEqual(RESYNC_SLOT, { everyMs: HOUR, atMs: 17 * MINUTE })
  assert.deepEqual(INGEST_SLOT, { everyMs: 6 * HOUR, atMs: 41 * MINUTE })
  for (const [now, next] of [
    ['2026-11-30T10:20:00.000Z', '2026-11-30T11:17:00.000Z'],
    ['2026-11-30T10:16:59.999Z', '2026-11-30T10:17:00.000Z'],
    // On the slot itself the next one is an hour out, never now.
    ['2026-11-30T10:17:00.000Z', '2026-11-30T11:17:00.000Z'],
    ['2026-11-30T23:30:00.000Z', '2026-12-01T00:17:00.000Z'],
  ]) {
    assert.equal(new Date(nextSlotAfter(at(now), RESYNC_SLOT)).toISOString(), next, now)
  }
  const ingestSlots = []
  let cursor = at('2026-11-30T00:00:00.000Z')
  while (ingestSlots.length < 5) {
    cursor = nextSlotAfter(cursor, INGEST_SLOT)
    ingestSlots.push(new Date(cursor).toISOString())
  }
  assert.deepEqual(ingestSlots, [
    '2026-11-30T00:41:00.000Z',
    '2026-11-30T06:41:00.000Z',
    '2026-11-30T12:41:00.000Z',
    '2026-11-30T18:41:00.000Z',
    '2026-12-01T00:41:00.000Z',
  ])
})

test('the timers wait for the next slot, never hold the process open, and one line says what runs when', () => {
  const { timers, lines } = started('2026-11-30T10:20:00.000Z')
  assert.deepEqual(timers.map((t) => t.ms), [57 * MINUTE, 2 * HOUR + 21 * MINUTE])
  assert.ok(timers.every((t) => t.unrefed), 'the timers never hold the process open')
  assert.deepEqual(lines.log, [
    '[scheduled-jobs] in-process re-sync and ingest on: the source re-sync at minute 17 of every hour, next 11:17 UTC; ' +
      'the campus events ingest at 00:41, 06:41, 12:41 and 18:41 UTC, next 12:41 UTC',
  ])
  assert.deepEqual(lines.error, [])
})

test('each slot runs its job with the label its warnings carry, then waits for the same slot again', async () => {
  const calls = []
  const jobs = started('2026-11-30T10:20:00.000Z', {
    runResync: async (o) => {
      calls.push(['resync', o])
      return { status: 200, body: { due: 1 } }
    },
    runIngest: async (o) => {
      calls.push(['ingest', o])
      return { status: 200, body: {} }
    },
  })
  jobs.clock.set('2026-11-30T11:17:00.000Z')
  jobs.resync.fire()
  await settle()
  assert.deepEqual(jobs.resync.armed().map((t) => t.ms), [HOUR], 'the next re-sync at 12:17')
  jobs.clock.set('2026-11-30T12:41:00.000Z')
  jobs.ingest.fire()
  await settle()
  assert.deepEqual(jobs.ingest.armed().map((t) => t.ms), [6 * HOUR], 'the next ingest at 18:41')
  assert.deepEqual(calls, [
    ['resync', { source: '[resync] in-process run' }],
    ['ingest', { source: '[campus-events] in-process run' }],
  ])
  assert.equal(RESYNC_LABEL, '[resync] in-process run')
  assert.equal(INGEST_LABEL, '[campus-events] in-process run')
})

test('a timer that fires a moment early runs the job once, and slots missed while the process slept are not made up', async () => {
  let runs = 0
  const jobs = started('2026-11-30T10:20:00.000Z', {
    runResync: async () => {
      runs += 1
      return { status: 200, body: { due: 1 } }
    },
  })
  jobs.clock.set('2026-11-30T11:16:59.999Z')
  jobs.resync.fire()
  await settle()
  assert.equal(runs, 1)
  assert.deepEqual(jobs.resync.armed().map((t) => t.ms), [HOUR + 1], 'the next run is 12:17, not 11:17 again')
  // Asleep from before 12:17 until 15:40: one run on waking, then 16:17.
  jobs.clock.set('2026-11-30T15:40:00.000Z')
  jobs.resync.fire()
  await settle()
  assert.equal(runs, 2)
  assert.deepEqual(jobs.resync.armed().map((t) => t.ms), [37 * MINUTE])
})

test('a run still going when its next slot comes is skipped, not stacked, and the other job is not held up', async () => {
  let release
  let ingestRuns = 0
  let resyncRuns = 0
  const jobs = started('2026-11-30T10:20:00.000Z', {
    runResync: async () => {
      resyncRuns += 1
      return { status: 200, body: { due: 1 } }
    },
    // Only the first run is held open; later runs end at once.
    runIngest: () => {
      ingestRuns += 1
      if (ingestRuns > 1) return Promise.resolve({ status: 200, body: {} })
      return new Promise((resolve) => {
        release = () => resolve({ status: 200, body: {} })
      })
    },
  })
  jobs.clock.set('2026-11-30T12:41:00.000Z')
  jobs.ingest.fire()
  await settle()
  jobs.clock.set('2026-11-30T18:41:00.000Z')
  jobs.ingest.fire()
  await settle()
  assert.equal(ingestRuns, 1, 'the second slot found the first run still going')
  assert.deepEqual(jobs.lines.log.slice(1), ['[campus-events] in-process run: skipped, the last run is still going'])
  jobs.clock.set('2026-11-30T19:17:00.000Z')
  jobs.resync.fire()
  await settle()
  assert.equal(resyncRuns, 1, 'the re-sync has its own turn')
  release()
  await settle()
  jobs.clock.set('2026-12-01T00:41:00.000Z')
  jobs.ingest.fire()
  await settle()
  assert.equal(ingestRuns, 2, 'once the first run ends, the next slot runs')
})

test('a run that throws is logged with its label, and the next slot runs as usual', async () => {
  let runs = 0
  const jobs = started('2026-11-30T10:20:00.000Z', {
    runResync: async () => {
      runs += 1
      if (runs === 1) throw new Error('fetch failed')
      return { status: 200, body: { due: 1 } }
    },
  })
  jobs.clock.set('2026-11-30T11:17:00.000Z')
  jobs.resync.fire()
  await settle()
  jobs.clock.set('2026-11-30T12:17:00.000Z')
  jobs.resync.fire()
  await settle()
  assert.equal(runs, 2)
  assert.deepEqual(jobs.lines.error, ['[resync] in-process run: fetch failed'])
})

test('every re-sync from the timer leaves a line: a quiet hour and a run the route held say so; the ingest logs its own runs', async () => {
  const answers = [
    { status: 200, body: { ok: true, scanned: 3, due: 0, durationMs: 12 } },
    // Due sources: the runner logs its own [resync] summary line.
    { status: 200, body: { ok: true, scanned: 3, due: 2, durationMs: 900 } },
    { status: 409, body: { ok: false, error: 'resync_in_progress' } },
    // A failure: the runner warned or logged the error itself.
    { status: 503, body: { ok: false } },
  ]
  const ingestAnswers = [
    { status: 200, body: { ok: true } },
    { status: 409, body: { error: { message: 'A campus events ingest is already running.', status: 409 } } },
  ]
  const jobs = started('2026-11-30T10:20:00.000Z', { runResync: async () => answers.shift(), runIngest: async () => ingestAnswers.shift() })
  for (const hour of ['11', '12', '13', '14']) {
    jobs.clock.set(`2026-11-30T${hour}:17:00.000Z`)
    jobs.resync.fire()
    await settle()
  }
  for (const slot of ['2026-11-30T12:41:00.000Z', '2026-11-30T18:41:00.000Z']) {
    jobs.clock.set(slot)
    jobs.ingest.fire()
    await settle()
  }
  assert.deepEqual(jobs.lines.log.slice(1), [
    '[resync] in-process run: nothing due, 3 sources checked in 12 ms',
    '[resync] in-process run: skipped, a run from the route was still going',
    '[campus-events] in-process run: skipped, a run from the route was still going',
  ])
  assert.deepEqual(jobs.lines.error, [])
})

test('the stop function cancels both timers, a re-armed one too', async () => {
  const jobs = started('2026-11-30T10:20:00.000Z')
  jobs.clock.set('2026-11-30T11:17:00.000Z')
  jobs.resync.fire()
  await settle()
  jobs.stop()
  assert.deepEqual(jobs.resync.armed(), [])
  assert.deepEqual(jobs.ingest.armed(), [])
  assert.ok(jobs.timers.filter((t) => !t.fired).every((t) => t.cancelled))
})

test('it refuses to start without both runners', () => {
  assert.throws(() => startScheduledJobs({ runResync: async () => {} }), /needs runResync and runIngest/)
  assert.throws(() => startScheduledJobs({ runIngest: async () => {} }), /needs runResync and runIngest/)
})

test('the switch is off unless set: server.mjs starts the jobs only behind SCHEDULED_JOBS_IN_PROCESS, and .env.example ships it off', () => {
  const server = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8')
  const calls = server.split('\n').filter((line) => line.includes('startScheduledJobs(') && !line.startsWith('import '))
  assert.deepEqual(calls, [
    "  if (envSwitch('SCHEDULED_JOBS_IN_PROCESS')) startScheduledJobs({ runResync: sourcesRouter.runResync, runIngest: campusEventsRouter.runIngest })",
  ])
  // Only on, 1 or true turn a switch on: unset, a typo or `off` leave it off.
  assert.ok(server.includes("const envSwitch = (name) => ['on', '1', 'true'].includes(String(process.env[name] || '').trim().toLowerCase())"))
  const example = readFileSync(new URL('../.env.example', import.meta.url), 'utf8')
  assert.match(example, /^SCHEDULED_JOBS_IN_PROCESS=off$/m)
})
