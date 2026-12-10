import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { AuthApiError, AuthRetryableFetchError } from '@supabase/supabase-js'
import { createServerClient, dataApiFromEnv } from '../src/dataApi.mjs'
import {
  CAMPUS_BORD_LABEL,
  INGEST_LABEL,
  INGEST_SLOT,
  KEEP_ALIVE_LABEL,
  KEEP_ALIVE_SLOT,
  RESYNC_LABEL,
  RESYNC_SLOT,
  nextSlotAfter,
  pingSupabaseAuth,
  startScheduledJobs,
} from '../src/scheduledJobs.mjs'

// The in-process re-sync, ingest and Supabase keep-alive
// (SCHEDULED_JOBS_IN_PROCESS): a fake clock and a fake schedule record each
// timer, so a test moves the clock and fires a slot by hand; nothing waits on a
// real clock, and the keep-alive's Supabase Auth is a fake too, except in the
// one test that sends it through the real supabase-js client.

const at = (iso) => Date.parse(iso)
const MINUTE = 60_000
const HOUR = 60 * MINUTE

// The one user Auth hands back: nothing of it may reach a log line.
const STUDENT = { id: '11111111-1111-4111-8111-111111111111', email: 'student@purdue.edu', aud: 'authenticated' }
const oneUser = async () => ({ data: { users: [STUDENT], aud: 'authenticated', nextPage: 2, lastPage: 412, total: 412 }, error: null })

function fakeClock(iso) {
  let nowMs = at(iso)
  return {
    now: () => nowMs,
    set: (next) => {
      nowMs = at(next)
    },
    advance: (ms) => {
      nowMs += ms
    },
  }
}

// The server's Supabase client, cut down to the one Auth call the keep-alive
// makes: each call is recorded, moves the clock on by `authMs`, as Auth's
// answer would take that long, and resolves with `answer`'s result.
function fakeSupabase({ clock, answer = oneUser, authMs = 0 } = {}) {
  const calls = []
  const listUsers = async (params) => {
    calls.push(params)
    clock?.advance(authMs)
    return answer(params)
  }
  return { calls, client: { auth: { admin: { listUsers } } } }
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

// Starts the jobs at `iso` and hands back what a test needs to drive them;
// Campus Bord's read only when `readCampusBord` is handed in.
function started(iso, { runResync = quietHour, runIngest = ingested, readCampusBord, answer = oneUser, authMs = 0 } = {}) {
  const clock = fakeClock(iso)
  const { timers, schedule, cancel, armed, fire } = fakeTimers()
  const { lines, log } = fakeLog()
  const auth = fakeSupabase({ clock, answer, authMs })
  const stop = startScheduledJobs({ runResync, runIngest, readCampusBord, supabase: auth.client, log, now: clock.now, schedule, cancel })
  const [resyncTimer, ingestTimer, keepAliveTimer, campusBordTimer] = timers
  const drive = (timer) => ({ fn: timer.fn, armed: () => armed(timer.fn), fire: () => fire(armed(timer.fn)[0]) })
  return {
    clock,
    timers,
    lines,
    stop,
    authCalls: auth.calls,
    resync: drive(resyncTimer),
    ingest: drive(ingestTimer),
    keepAlive: drive(keepAliveTimer),
    campusBord: campusBordTimer && drive(campusBordTimer),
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

test('the keep-alive slots are 05:23, 11:23, 17:23 and 23:23 UTC, four on every day of the winter break', () => {
  assert.deepEqual(KEEP_ALIVE_SLOT, { everyMs: 6 * HOUR, atMs: 5 * HOUR + 23 * MINUTE })
  for (const [now, next] of [
    ['2026-12-01T05:22:59.999Z', '2026-12-01T05:23:00.000Z'],
    // On the slot itself the next one is 6 hours out, never now.
    ['2026-12-01T05:23:00.000Z', '2026-12-01T11:23:00.000Z'],
    ['2026-12-01T20:00:00.000Z', '2026-12-01T23:23:00.000Z'],
    ['2026-12-31T23:59:00.000Z', '2027-01-01T05:23:00.000Z'],
  ]) {
    assert.equal(new Date(nextSlotAfter(at(now), KEEP_ALIVE_SLOT)).toISOString(), next, now)
  }
  // Dec 18 to Jan 10, the winter break and the day before it.
  const slots = []
  for (let ms = nextSlotAfter(at('2026-12-18T00:00:00.000Z'), KEEP_ALIVE_SLOT); ms < at('2027-01-11T00:00:00.000Z'); ms = nextSlotAfter(ms, KEEP_ALIVE_SLOT)) {
    slots.push(new Date(ms).toISOString())
  }
  assert.equal(slots.length, 24 * 4)
  assert.equal(slots[0], '2026-12-18T05:23:00.000Z')
  assert.equal(slots.at(-1), '2027-01-10T23:23:00.000Z')
  assert.deepEqual([...new Set(slots.map((iso) => iso.slice(11)))], ['05:23:00.000Z', '11:23:00.000Z', '17:23:00.000Z', '23:23:00.000Z'])
})

test('the timers wait for the next slot, never hold the process open, and one line says what runs when', () => {
  const { timers, lines, authCalls } = started('2026-11-30T10:20:00.000Z')
  assert.deepEqual(timers.map((t) => t.ms), [57 * MINUTE, 2 * HOUR + 21 * MINUTE, HOUR + 3 * MINUTE])
  assert.ok(timers.every((t) => t.unrefed), 'the timers never hold the process open')
  assert.deepEqual(lines.log, [
    '[scheduled-jobs] in-process re-sync, ingest and keep-alive on: the source re-sync at minute 17 of every hour, next 11:17 UTC; ' +
      'the campus events ingest at 00:41, 06:41, 12:41 and 18:41 UTC, next 12:41 UTC; ' +
      'the Supabase Auth keep-alive at 05:23, 11:23, 17:23 and 23:23 UTC, next 11:23 UTC',
  ])
  assert.deepEqual(lines.error, [])
  assert.deepEqual(authCalls, [], 'starting calls nothing; the first keep-alive waits for its slot')
})

test('each slot runs its job with the label its warnings carry and the slot it is for, then waits for the same slot again', async () => {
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
    ['resync', { source: '[resync] in-process run', at: at('2026-11-30T11:17:00.000Z') }],
    ['ingest', { source: '[campus-events] in-process run', at: at('2026-11-30T12:41:00.000Z') }],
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

test('at its slot the keep-alive reads one user through Supabase Auth, logs how long Auth took and nothing of the user, then waits 6 hours', async () => {
  const jobs = started('2026-12-01T10:20:00.000Z', { authMs: 182 })
  jobs.clock.set('2026-12-01T11:23:00.000Z')
  jobs.keepAlive.fire()
  await settle()
  assert.deepEqual(jobs.authCalls, [{ page: 1, perPage: 1 }])
  assert.deepEqual(jobs.lines.log.slice(1), ['[keep-alive] Supabase Auth answered in 182 ms'])
  assert.deepEqual(jobs.lines.error, [])
  assert.deepEqual(jobs.keepAlive.armed().map((t) => t.ms), [6 * HOUR], 'the next one at 17:23')
  const logged = JSON.stringify(jobs.lines)
  for (const value of [STUDENT.id, STUDENT.email]) assert.ok(!logged.includes(value), `no log line carries ${value}`)
  // The re-sync and the ingest keep their own slots.
  assert.equal(jobs.resync.armed().length, 1)
  assert.equal(jobs.ingest.armed().length, 1)
  assert.equal(KEEP_ALIVE_LABEL, '[keep-alive] Supabase Auth')
})

test('a keep-alive that Supabase Auth refuses, or that never reaches it, logs the reason as an error, and the next slot runs as usual', async () => {
  const answers = [
    async () => ({ data: { users: [] }, error: new AuthApiError('Invalid API key', 401, undefined) }),
    async () => ({ data: { users: [] }, error: new AuthRetryableFetchError('fetch failed', 0) }),
    async () => ({ data: { users: [] }, error: new AuthRetryableFetchError('Service Unavailable', 503) }),
    // supabase-js throws only what it cannot turn into an Auth error.
    async () => {
      throw new SyntaxError('Unexpected end of JSON input')
    },
    oneUser,
  ]
  const jobs = started('2026-12-01T10:20:00.000Z', { answer: () => answers.shift()(), authMs: 40 })
  for (const slot of ['2026-12-01T11:23', '2026-12-01T17:23', '2026-12-01T23:23', '2026-12-02T05:23', '2026-12-02T11:23']) {
    jobs.clock.set(`${slot}:00.000Z`)
    jobs.keepAlive.fire()
    await settle()
  }
  assert.equal(jobs.authCalls.length, 5, 'every slot has its turn, after a failure too')
  assert.deepEqual(jobs.lines.error, [
    '[keep-alive] Supabase Auth failed: Invalid API key (HTTP 401)',
    '[keep-alive] Supabase Auth failed: fetch failed',
    '[keep-alive] Supabase Auth failed: Service Unavailable (HTTP 503)',
    '[keep-alive] Supabase Auth failed: Unexpected end of JSON input',
  ])
  assert.deepEqual(jobs.lines.log.slice(1), ['[keep-alive] Supabase Auth answered in 40 ms'])
  assert.deepEqual(jobs.keepAlive.armed().map((t) => t.ms), [6 * HOUR])
})

test('the keep-alive goes to Supabase Auth with the service role key, never to the data API, which has only the tables', async () => {
  const requests = []
  const fetchImpl = async (input, init = {}) => {
    const headers = new Headers(init.headers)
    requests.push({ method: init.method ?? 'GET', url: String(input), apikey: headers.get('apikey'), authorization: headers.get('authorization') })
    return new Response(JSON.stringify({ users: [STUDENT], aud: 'authenticated' }), {
      status: 200,
      headers: { 'content-type': 'application/json', 'x-total-count': '412' },
    })
  }
  // The real client the server builds, with the data API set as in production.
  const dataApi = dataApiFromEnv({ DATA_API_URL: 'https://data.example.com', DATA_API_SERVICE_KEY: 'data-api-service-key-for-tests' })
  const supabase = createServerClient({ supabaseUrl: 'https://abcdefghijkl.supabase.co', serviceKey: 'supabase-service-role-key-for-tests', dataApi, fetchImpl })
  const { lines, log } = fakeLog()
  const result = await pingSupabaseAuth({ supabase, log })
  assert.equal(result.ok, true)
  assert.deepEqual(
    requests.map((r) => [r.method, r.url]),
    [['GET', 'https://abcdefghijkl.supabase.co/auth/v1/admin/users?page=1&per_page=1']],
  )
  assert.deepEqual(
    [requests[0].apikey, requests[0].authorization],
    ['supabase-service-role-key-for-tests', 'Bearer supabase-service-role-key-for-tests'],
  )
  assert.equal(lines.log.length, 1)
  assert.match(lines.log[0], /^\[keep-alive\] Supabase Auth answered in \d+ ms$/)
  assert.deepEqual(lines.error, [])
})

test('the stop function cancels every timer, a re-armed one too', async () => {
  const jobs = started('2026-11-30T10:20:00.000Z', { readCampusBord: async () => ({ status: 200, body: {} }) })
  jobs.clock.set('2026-11-30T11:17:00.000Z')
  jobs.resync.fire()
  await settle()
  jobs.clock.set('2026-12-01T05:23:00.000Z')
  jobs.keepAlive.fire()
  await settle()
  jobs.stop()
  assert.deepEqual(jobs.resync.armed(), [])
  assert.deepEqual(jobs.ingest.armed(), [])
  assert.deepEqual(jobs.keepAlive.armed(), [])
  assert.deepEqual(jobs.campusBord.armed(), [])
  assert.ok(jobs.timers.filter((t) => !t.fired).every((t) => t.cancelled))
})

test("with Campus Bord's read handed in, it runs at 11:15 in Indianapolis every day, across the clock change, and the start line says so", async () => {
  const reads = []
  const answers = [
    { status: 200, body: { ok: true } },
    { status: 409, body: { error: { message: 'Campus Bord was already read today. It is read once a day.', status: 409 } } },
  ]
  const jobs = started('2026-10-31T10:20:00.000Z', {
    readCampusBord: async (o) => {
      reads.push(o)
      return answers.shift() ?? { status: 200, body: {} }
    },
  })
  assert.equal(jobs.timers.length, 4)
  assert.ok(jobs.timers.every((t) => t.unrefed))
  // 11:15 EDT on October 31 is 15:15 UTC.
  assert.deepEqual(jobs.campusBord.armed().map((t) => t.ms), [4 * HOUR + 55 * MINUTE])
  assert.match(jobs.lines.log[0], /; Campus Bord's daily read at 11:15 in Indianapolis, next 15:15 UTC$/)

  // The slot fires a moment early: the read is told the slot, and runs once.
  jobs.clock.set('2026-10-31T15:14:59.990Z')
  jobs.campusBord.fire()
  await settle()
  assert.deepEqual(reads, [{ source: CAMPUS_BORD_LABEL, at: at('2026-10-31T15:15:00.000Z') }])
  // The clocks go back on November 1: 11:15 EST is 16:15 UTC, 25 hours on.
  assert.deepEqual(jobs.campusBord.armed().map((t) => t.ms), [25 * HOUR + 10])

  jobs.clock.set('2026-11-01T16:15:00.000Z')
  jobs.campusBord.fire()
  await settle()
  assert.deepEqual(jobs.lines.log.slice(1), ["[campus-events] Campus Bord's daily read: skipped. Campus Bord was already read today. It is read once a day."])
  assert.deepEqual(jobs.campusBord.armed().map((t) => t.ms), [24 * HOUR])
  assert.equal(CAMPUS_BORD_LABEL, "[campus-events] Campus Bord's daily read")
})

test('it refuses to start without both runners and the Supabase client', () => {
  const { client: supabase } = fakeSupabase()
  const run = async () => {}
  for (const missing of [{ runIngest: run, supabase }, { runResync: run, supabase }, { runResync: run, runIngest: run }, { runResync: run, runIngest: run, supabase: {} }]) {
    assert.throws(() => startScheduledJobs(missing), /needs runResync, runIngest and the Supabase client/)
  }
})

test("the switch is off unless set: server.mjs starts the jobs only behind SCHEDULED_JOBS_IN_PROCESS, Campus Bord's read only with CAMPUS_EVENTS_CAMPUS_BORD on too and no GitHub relay, and .env.example ships it off", () => {
  const server = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8')
  const calls = server.split('\n').filter((line) => line.includes('startScheduledJobs(') && !line.startsWith('import '))
  assert.deepEqual(calls, [
    "  if (envSwitch('SCHEDULED_JOBS_IN_PROCESS')) startScheduledJobs({ runResync: sourcesRouter.runResync, runIngest: campusEventsRouter.runIngest, readCampusBord: envSwitch('CAMPUS_EVENTS_CAMPUS_BORD') && !CAMPUS_BORD_RELAY_SECRET ? campusEventsRouter.readCampusBord : null, supabase })",
  ])
  // The keep-alive's client is the server's one client, whose Auth calls go to
  // Supabase whatever DATA_API_URL says.
  assert.ok(server.includes('const supabase = createServerClient({ supabaseUrl, serviceKey: supabaseServiceKey, dataApi })'))
  // Only on, 1 or true turn a switch on: unset, a typo or `off` leave it off.
  assert.ok(server.includes("const envSwitch = (name) => ['on', '1', 'true'].includes(String(process.env[name] || '').trim().toLowerCase())"))
  const example = readFileSync(new URL('../.env.example', import.meta.url), 'utf8')
  assert.match(example, /^SCHEDULED_JOBS_IN_PROCESS=off$/m)
})
