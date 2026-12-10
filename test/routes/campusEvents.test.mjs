import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import express from 'express'
import { createCampusEventsPublicRouter, createCampusEventsRouter } from '../../src/routes/campusEvents.mjs'
import { createStaleCache } from '../../src/upstreamFetch.mjs'
import { fakeSupabase, hasCall, operation } from './fakeSupabase.mjs'

// Issue #30: the shared campus events ingest cron route, booted on a small app
// with a recording database and fakes of what server.mjs hands in (the cron
// token check, the transient-failure warning, the club directory cache).
// Nothing leaves the machine: the ingest's fetch is a fake answering each
// source's host with the 2026-10-17 fixtures (test/sharedEvents.test.mjs), and
// only the test's own calls to the app go over the loopback.

const CRON_SECRET = 'cron-secret-for-tests'
const AUTH = { authorization: `Bearer ${CRON_SECRET}` }
const NOT_FOUND = { error: { message: 'Not found.', status: 404 } }
const NOW = new Date('2026-10-17T12:00:00.000Z')

const fixture = (name) => readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8')
const BODIES = {
  'events.purdue.edu': fixture('campus-events-localist.json'),
  'events.iu.edu': fixture('campus-events-livewhale.json'),
  'boilerlink.purdue.edu': fixture('campus-events-boilerlink.json'),
  'thespot.indianapolis.iu.edu': fixture('campus-events-thespot.json'),
  // IU Indy athletics' calendar file, fetched on 2026-10-26: three home games in
  // a run's window from either NOW.
  'iuindyjags.com': fixture('campus-events-iuindyjags.ics'),
  // PurdueME's "indianapolis" category, fetched on 2026-10-26: 13 rows planned,
  // its all-day Halloween Crawl collapsing into Purdue's "CoE Halloween Crawl".
  'purdueme.com': fixture('campus-events-purdueme.json'),
  // Fetched at 17:30 in Indianapolis on 2026-10-24 (WRSP_NOW).
  'whiteriverstatepark.org': fixture('campus-events-wrsp.json'),
  // Eight teen and adult events of the Central Library's file, fetched on
  // 2026-10-26: downtown rows, read only with CAMPUS_EVENTS_DOWNTOWN on.
  'attend.indypl.org': fixture('campus-events-indypl.ics'),
  // A made-up answer in Campus Bord's shape: 5 rows planned, read only with
  // CAMPUS_EVENTS_CAMPUS_BORD on, by its daily read (readCampusBord).
  'campusbord.com': fixture('campus-events-campusbord.json'),
}
const CALENDAR_FILE_HOSTS = ['iuindyjags.com', 'attend.indypl.org']
const WRSP_NOW = new Date('2026-10-24T21:30:00.000Z')
// What the sources that are always on besides the two calendars add to a run:
// three home games, and PurdueME's 13 rows less the one that collapses.
const ALWAYS_ON_ROWS = 3 + 12

// Only Campus Bord's read checks the table first (`select`): any other read of
// it throws, as a query the test did not expect.
function campusEventsTable({ upsert = () => ({ error: null }), select } = {}) {
  return (chain) => {
    const op = operation(chain)
    if (op === 'upsert') return upsert(chain)
    if (op === 'delete') return { count: 0, error: null }
    if (op === 'select' && select) return select(chain)
    throw new Error(`unexpected ${op} on campus_events`)
  }
}

const ADMIN = { id: 'admin-1', is_admin: true }

async function withApp(
  { cronSecret = CRON_SECRET, engageEnabled = false, downtownEnabled = false, libraryEnabled = false, campusBordEnabled = false, campusBordTimer = false, relaySecret = '', classify = null, table = campusEventsTable(), directory = { ok: true, clubs: [] }, gate, now = NOW, answers = {}, user = ADMIN } = {},
  run,
) {
  const supabase = fakeSupabase({ campus_events: table })
  const fetched = []
  const fetchedUrls = []
  const cronWarnings = []
  let directoryReads = 0
  const fetchImpl = async (url) => {
    const { hostname } = new URL(String(url))
    fetched.push(hostname)
    fetchedUrls.push(String(url))
    if (gate) await gate(hostname)
    // A host's own answer for this test, in place of its fixture.
    if (answers[hostname]) return answers[hostname]()
    if (!BODIES[hostname]) throw new Error(`unexpected fetch of ${url}`)
    const type = CALENDAR_FILE_HOSTS.includes(hostname) ? 'text/calendar' : 'application/json'
    return new Response(BODIES[hostname], { status: 200, headers: { 'content-type': type } })
  }
  const limiterHits = []
  const app = express()
  app.use(express.json())
  const router = createCampusEventsRouter({
    supabase,
    PUSH_CRON_SECRET: cronSecret,
    pushCronSecretMatches: (header) => Boolean(cronSecret) && header === `Bearer ${cronSecret}`,
    warnCronTransient: (route, error) => cronWarnings.push({ route, error }),
    clubDirectoryCache: {
      get: async () => {
        directoryReads += 1
        return { directory, stale: false }
      },
    },
    engageEnabled,
    downtownEnabled,
    libraryEnabled,
    campusBordEnabled,
    campusBordTimer,
    CAMPUS_BORD_RELAY_SECRET: relaySecret,
    campusBordRelaySecretMatches: (header) => Boolean(relaySecret) && header === `Bearer ${relaySecret}`,
    classify,
    ingestOptions: { fetchImpl, now, sleep: async () => {}, log: { log() {}, error() {}, warn() {} } },
    requireAuth: (req, res, next) => {
      if (!user) return res.status(401).json({ error: { message: 'You must sign in to access this resource.', status: 401 } })
      req.currentUser = user
      next()
    },
    // Same gate as server.mjs requireAdmin.
    requireAdmin: (req, res, next) => {
      if (req.currentUser?.is_admin !== true) return res.status(403).json({ error: { message: 'Admin access required.', status: 403 } })
      next()
    },
    adminWriteRateLimit: (req, _res, next) => {
      limiterHits.push(`${req.method} ${req.path}`)
      next()
    },
  })
  app.use(router)
  // Stands in for apiNotFound: where the route falls through to.
  app.use((_req, res) => res.status(404).json(NOT_FOUND))

  const server = app.listen(0)
  await new Promise((resolve) => server.once('listening', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  const call = async (path, { body, headers = AUTH, method = 'POST' } = {}) => {
    const response = await fetch(base + path, {
      method,
      headers: body === undefined ? headers : { 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await response.text()
    return { status: response.status, body: text ? JSON.parse(text) : null }
  }
  try {
    await run({ call, supabase, fetched, fetchedUrls, cronWarnings, limiterHits, directoryReads: () => directoryReads, runIngest: router.runIngest, readCampusBord: router.readCampusBord })
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

const PATH = '/api/internal/campus-events/ingest'

test('the ingest falls through to the 404 without a cron token and refuses a wrong one', async (t) => {
  t.mock.method(console, 'log', () => {})
  await withApp({ cronSecret: '' }, async ({ call, supabase, fetched }) => {
    const res = await call(PATH, { headers: { authorization: 'Bearer anything' } })
    assert.equal(res.status, 404)
    assert.deepEqual(res.body, NOT_FOUND)
    assert.equal(supabase.queries.length, 0)
    assert.deepEqual(fetched, [])
  })
  await withApp({}, async ({ call, supabase, fetched }) => {
    for (const headers of [{ authorization: 'Bearer wrong' }, {}]) {
      const res = await call(PATH, { headers })
      assert.equal(res.status, 401)
      assert.deepEqual(res.body, { error: { message: 'Invalid cron secret.', status: 401 } })
    }
    assert.equal(supabase.queries.length, 0)
    assert.deepEqual(fetched, [])
  })
})

test('a dry run, asked for in the query or the body, answers the rows and writes nothing', async (t) => {
  t.mock.method(console, 'log', () => {})
  await withApp({}, async ({ call, supabase, fetched, directoryReads }) => {
    for (const request of [{ path: `${PATH}?dryRun=1` }, { path: PATH, body: { dryRun: true } }]) {
      const res = await call(request.path, { body: request.body })
      assert.equal(res.status, 200)
      assert.equal(res.body.ok, true)
      assert.equal(res.body.dryRun, true)
      assert.equal(res.body.rows.length, 17 + ALWAYS_ON_ROWS)
      assert.deepEqual(res.body.sources.map((s) => [s.key, s.enabled]), [
        ['purdue_events', true], ['iu_events', true], ['boilerlink', false], ['purdueme', true], ['thespot', false], ['iu_athletics', true],
      ])
    }
    assert.equal(supabase.queries.length, 0)
    assert.deepEqual([...new Set(fetched)], ['events.purdue.edu', 'events.iu.edu', 'purdueme.com', 'iuindyjags.com'])
    assert.equal(directoryReads(), 0, 'the club directory is read only with Engage on')
  })
})

test('a run upserts, sweeps and answers its summary; the cron body {} is a run, not a dry run', async (t) => {
  const lines = []
  t.mock.method(console, 'log', (line) => lines.push(line))
  await withApp({}, async ({ call, supabase }) => {
    const res = await call(PATH, { body: {} })
    assert.equal(res.status, 200)
    assert.equal(res.body.dryRun, false)
    assert.equal(res.body.upserted, 17 + ALWAYS_ON_ROWS)
    assert.equal(res.body.rows, undefined)
    const ops = supabase.queriesOf('campus_events').map((q) => operation(q.chain))
    assert.deepEqual(ops, ['upsert', 'delete', 'delete', 'delete', 'delete'])
  })
  assert.equal(lines.length, 1)
  assert.match(lines[0], /^\[campus-events\] run: purdue_events=9 iu_events=8 purdueme=13 iu_athletics=3, 32 rows, 32 upserted in \d+ ms$/)
})

test('with Engage on, the club directory is read and BoilerLink and TheSpot are fetched', async (t) => {
  t.mock.method(console, 'log', () => {})
  const directory = { ok: true, clubs: [{ id: '398688', indianapolis: true }] }
  await withApp({ engageEnabled: true, directory }, async ({ call, fetched, directoryReads }) => {
    const res = await call(`${PATH}?dryRun=true`)
    assert.equal(res.status, 200)
    assert.deepEqual([...new Set(fetched)], ['events.purdue.edu', 'events.iu.edu', 'boilerlink.purdue.edu', 'purdueme.com', 'thespot.indianapolis.iu.edu', 'iuindyjags.com'])
    assert.equal(directoryReads(), 1)
    // The badminton cross-post, and PurdueME's Halloween Crawl.
    assert.equal(res.body.collapsed.length, 2)
    // Club Volleyball's away game is kept on the directory's word.
    assert.ok(res.body.rows.some((row) => row.dedupe_key === 'boilerlink:12891899'))
  })
  // A degraded directory falls back to the organization names.
  await withApp({ engageEnabled: true, directory: { ok: false, clubs: [] } }, async ({ call }) => {
    const res = await call(`${PATH}?dryRun=1`)
    assert.equal(res.status, 200)
    assert.ok(res.body.rows.some((row) => row.dedupe_key === 'boilerlink:12891899'))
  })
})

test('CAMPUS_EVENTS_ENGAGE=boilerlink reads BoilerLink and the directory only; thespot alone skips the directory', async (t) => {
  t.mock.method(console, 'log', () => {})
  await withApp({ engageEnabled: ['boilerlink'] }, async ({ call, fetched, directoryReads }) => {
    const res = await call(`${PATH}?dryRun=1`)
    assert.equal(res.status, 200)
    assert.deepEqual([...new Set(fetched)], ['events.purdue.edu', 'events.iu.edu', 'boilerlink.purdue.edu', 'purdueme.com', 'iuindyjags.com'])
    assert.equal(directoryReads(), 1)
    assert.deepEqual(res.body.sources.map((s) => s.enabled), [true, true, true, true, false, true])
  })
  await withApp({ engageEnabled: ['thespot'] }, async ({ call, fetched, directoryReads }) => {
    const res = await call(`${PATH}?dryRun=1`)
    assert.equal(res.status, 200)
    assert.deepEqual([...new Set(fetched)], ['events.purdue.edu', 'events.iu.edu', 'purdueme.com', 'thespot.indianapolis.iu.edu', 'iuindyjags.com'])
    assert.equal(directoryReads(), 0, 'TheSpot needs no club directory')
  })
})

test('with a classifier, a run hands it the rows and answers its summary; a dry run leaves it alone', async (t) => {
  const lines = []
  t.mock.method(console, 'log', (line) => lines.push(line))
  const calls = []
  const classify = async (rows, context) => {
    calls.push({ rows: rows.length, client: Boolean(context.client) })
    return { rows, summary: { mode: 'shadow', reused: 3, asked: 14, answered: 14, failed: 0, deferred: 0 } }
  }
  await withApp({ classify }, async ({ call }) => {
    const dry = await call(`${PATH}?dryRun=1`)
    assert.deepEqual(dry.body.classify, { skipped: 'dry run' })
    assert.equal(calls.length, 0)

    const res = await call(PATH)
    assert.equal(res.status, 200)
    assert.deepEqual(calls, [{ rows: 17 + ALWAYS_ON_ROWS, client: true }])
    assert.equal(res.body.classify.mode, 'shadow')
    assert.match(lines.at(-1), /, jev shadow: 3 reused, 14 asked, 0 failed, 0 left for the next run in \d+ ms$/)
  })
})

test('a run already in flight answers 409, and the next one runs once it is done', async (t) => {
  t.mock.method(console, 'log', () => {})
  let release
  const held = new Promise((resolve) => {
    release = resolve
  })
  let reached
  const firstFetch = new Promise((resolve) => {
    reached = resolve
  })
  let gated = true
  const gate = async () => {
    if (!gated) return
    gated = false
    reached()
    await held
  }
  await withApp({ gate }, async ({ call }) => {
    const first = call(`${PATH}?dryRun=1`)
    try {
      await firstFetch
      const second = await call(`${PATH}?dryRun=1`)
      assert.equal(second.status, 409)
      assert.deepEqual(second.body, { error: { message: 'A campus events ingest is already running.', status: 409 } })
    } finally {
      release()
    }
    assert.equal((await first).status, 200)
    assert.equal((await call(`${PATH}?dryRun=1`)).status, 200)
  })
})

test('a missing table answers campus_events_schema_missing; a transient failure warns and answers 503; anything else is a 500', async (t) => {
  t.mock.method(console, 'log', () => {})
  const errors = []
  t.mock.method(console, 'error', (...args) => errors.push(args.join(' ')))
  const missing = campusEventsTable({
    upsert: () => ({ data: null, error: { code: 'PGRST205', message: "Could not find the table 'public.campus_events' in the schema cache" }, status: 404 }),
  })
  await withApp({ table: missing }, async ({ call, cronWarnings }) => {
    const res = await call(PATH)
    assert.equal(res.status, 503)
    assert.deepEqual(res.body, {
      error: { message: 'The shared campus events feed is not set up yet. Please try again later.', code: 'campus_events_schema_missing', status: 503 },
    })
    assert.deepEqual(cronWarnings, [])
    // The dry run still works without the table.
    assert.equal((await call(`${PATH}?dryRun=1`)).status, 200)
  })
  assert.ok(errors.some((line) => line.includes('db/supabase-campus-events.sql')))

  const gateway = campusEventsTable({ upsert: () => ({ data: null, error: { message: 'Gateway Timeout' }, status: 504 }) })
  await withApp({ table: gateway }, async ({ call, supabase, cronWarnings }) => {
    const res = await call(PATH)
    assert.equal(res.status, 503)
    assert.deepEqual(res.body, { error: { message: 'Campus events ingest skipped: the database is unavailable, the next run will retry.', status: 503 } })
    assert.equal(supabase.queriesOf('campus_events').length, 2, 'the upsert was retried once')
    assert.equal(cronWarnings.length, 1)
    assert.equal(cronWarnings[0].route, 'POST /api/internal/campus-events/ingest')
    assert.equal(cronWarnings[0].error.status, 504)
  })

  const denied = campusEventsTable({ upsert: () => ({ data: null, error: { code: '42501', message: 'permission denied for table campus_events' }, status: 401 }) })
  await withApp({ table: denied }, async ({ call, supabase, cronWarnings }) => {
    const res = await call(PATH)
    assert.equal(res.status, 500)
    assert.deepEqual(res.body, { error: { message: 'Campus events ingest failed.', status: 500 } })
    assert.equal(supabase.queriesOf('campus_events').length, 1)
    assert.deepEqual(cronWarnings, [])
  })
})

// ── The in-process timer (SCHEDULED_JOBS_IN_PROCESS, src/scheduledJobs.mjs) ──

const TIMER = '[campus-events] in-process run'

test('the in-process runner needs no cron token, always writes, and answers what the route answers', async (t) => {
  const lines = []
  t.mock.method(console, 'log', (line) => lines.push(line))
  await withApp({ cronSecret: '' }, async ({ call, supabase, cronWarnings, runIngest }) => {
    // With PUSH_CRON_SECRET unset the route does not exist; the timer still runs.
    assert.equal((await call(PATH, { headers: { authorization: 'Bearer anything' } })).status, 404)
    assert.equal(supabase.queries.length, 0)
    const res = await runIngest({ source: TIMER })
    assert.equal(res.status, 200)
    assert.equal(res.body.dryRun, false)
    assert.equal(res.body.upserted, 17 + ALWAYS_ON_ROWS)
    const ops = supabase.queriesOf('campus_events').map((q) => operation(q.chain))
    assert.deepEqual(ops, ['upsert', 'delete', 'delete', 'delete', 'delete'])
    assert.deepEqual(cronWarnings, [])
  })
  // The same line a run from the route logs, which is what to look for on Render.
  assert.equal(lines.length, 1)
  assert.match(lines[0], /^\[campus-events\] run: purdue_events=9 iu_events=8 purdueme=13 iu_athletics=3, 32 rows, 32 upserted in \d+ ms$/)
})

test("an in-process run's warnings and errors name the timer, not the route, and a missing table answers as the route does", async (t) => {
  t.mock.method(console, 'log', () => {})
  const errors = []
  t.mock.method(console, 'error', (...args) => errors.push(args.map(String)))
  const missing = campusEventsTable({
    upsert: () => ({ data: null, error: { code: 'PGRST205', message: "Could not find the table 'public.campus_events' in the schema cache" }, status: 404 }),
  })
  await withApp({ table: missing }, async ({ runIngest }) => {
    assert.deepEqual(await runIngest({ source: TIMER }), {
      status: 503,
      body: { error: { message: 'The shared campus events feed is not set up yet. Please try again later.', code: 'campus_events_schema_missing', status: 503 } },
    })
  })
  const gateway = campusEventsTable({ upsert: () => ({ data: null, error: { message: 'Gateway Timeout' }, status: 504 }) })
  await withApp({ table: gateway }, async ({ cronWarnings, runIngest }) => {
    const res = await runIngest({ source: TIMER })
    assert.deepEqual(res, { status: 503, body: { error: { message: 'Campus events ingest skipped: the database is unavailable, the next run will retry.', status: 503 } } })
    assert.deepEqual(cronWarnings.map((w) => [w.route, w.error.status]), [[TIMER, 504]])
  })
  const denied = campusEventsTable({ upsert: () => ({ data: null, error: { code: '42501', message: 'permission denied for table campus_events' }, status: 401 }) })
  await withApp({ table: denied }, async ({ cronWarnings, runIngest }) => {
    const res = await runIngest({ source: TIMER })
    assert.deepEqual(res, { status: 500, body: { error: { message: 'Campus events ingest failed.', status: 500 } } })
    assert.deepEqual(cronWarnings, [])
  })
  assert.ok(errors.some((args) => args[0] === `${TIMER}:`))
})

test('the ingest route and its timer share one lock: whichever comes second is answered 409', async (t) => {
  t.mock.method(console, 'log', () => {})
  let release
  let reached
  let gated = true
  const gate = async () => {
    if (!gated) return
    gated = false
    reached()
    await new Promise((resolve) => {
      release = resolve
    })
  }
  const busy = { error: { message: 'A campus events ingest is already running.', status: 409 } }
  await withApp({ gate }, async ({ call, runIngest }) => {
    // The timer first: pg_cron's call meanwhile is refused.
    let firstFetch = new Promise((resolve) => {
      reached = resolve
    })
    const timer = runIngest({ source: TIMER })
    await firstFetch
    const route = await call(PATH)
    assert.deepEqual([route.status, route.body], [409, busy])
    release()
    assert.equal((await timer).status, 200)
    // The route first: the timer's turn is refused the same way.
    gated = true
    firstFetch = new Promise((resolve) => {
      reached = resolve
    })
    const routeCall = call(`${PATH}?dryRun=1`)
    await firstFetch
    assert.deepEqual(await runIngest({ source: TIMER }), { status: 409, body: busy })
    release()
    assert.equal((await routeCall).status, 200)
  })
})

// ── Downtown: White River State Park, behind CAMPUS_EVENTS_DOWNTOWN (#30) ────

test('POST ?dryRun=1 with CAMPUS_EVENTS_DOWNTOWN on reads the park once, answers its downtown rows and writes nothing', async (t) => {
  const lines = []
  t.mock.method(console, 'log', (line) => lines.push(line))
  await withApp({ downtownEnabled: true, libraryEnabled: true, now: WRSP_NOW }, async ({ call, supabase, fetched, fetchedUrls }) => {
    const res = await call(`${PATH}?dryRun=1`)
    assert.equal(res.status, 200)
    assert.equal(res.body.dryRun, true)
    assert.deepEqual(res.body.sources.map((s) => [s.key, s.enabled]), [
      ['purdue_events', true], ['iu_events', true], ['boilerlink', false], ['purdueme', true], ['thespot', false], ['iu_athletics', true], ['wrsp_events', true], ['indypl_central', true],
    ])
    const park = res.body.sources.find((s) => s.key === 'wrsp_events')
    assert.deepEqual([park.ok, park.complete, park.pages, park.listings, park.rows], [true, true, 1, 19, 19])
    const downtown = res.body.rows.filter((row) => row.source_key === 'wrsp_events')
    assert.equal(downtown.length, 19)
    assert.ok(downtown.every((row) => row.venue_kind === 'downtown' && row.free_food === false))
    assert.equal(res.body.rows.filter((row) => row.source_key === 'indypl_central' && row.venue_kind === 'downtown').length, 8)
    assert.equal(res.body.totals.venueKinds.downtown, 19 + 8)
    assert.equal(supabase.queries.length, 0)
    // One request to the park, with no query string (robots.txt disallows /*?).
    assert.deepEqual(fetchedUrls.filter((url) => new URL(url).hostname === 'whiteriverstatepark.org'), ['https://whiteriverstatepark.org/wp-json/tribe/events/v1/events'])
    assert.deepEqual([...new Set(fetched)], ['events.purdue.edu', 'events.iu.edu', 'purdueme.com', 'iuindyjags.com', 'whiteriverstatepark.org', 'attend.indypl.org'])
  })
  assert.match(lines.at(-1), /^\[campus-events\] dry run: purdue_events=9 iu_events=8 purdueme=13 iu_athletics=3 wrsp_events=19 indypl_central=8, 59 rows in \d+ ms$/)

  // Off, the default, the park is neither read nor in the answer.
  await withApp({ now: WRSP_NOW }, async ({ call, fetched }) => {
    const res = await call(`${PATH}?dryRun=1`)
    assert.deepEqual(res.body.sources.map((s) => s.key), ['purdue_events', 'iu_events', 'boilerlink', 'purdueme', 'thespot', 'iu_athletics'])
    assert.deepEqual([...new Set(fetched)], ['events.purdue.edu', 'events.iu.edu', 'purdueme.com', 'iuindyjags.com'])
  })
})

// ── Campus Bord's one read a day, behind CAMPUS_EVENTS_CAMPUS_BORD ──────────

const BORD_TIMER = "[campus-events] Campus Bord's daily read"
const BORD_PAGE = 'https://campusbord.com/api/event/get/0/100/0'
const TOO_EARLY = "Campus Bord approves the day's events by 11:00, so its read opens at 11:15 in Indianapolis."
const READ_TODAY = 'Campus Bord was already read today. It is read once a day.'
const SWITCHED_OFF = 'Campus Bord is switched off on the server (CAMPUS_EVENTS_CAMPUS_BORD).'
const refused = (message) => ({ status: 409, body: { error: { message, status: 409 } } })
const bordFetches = (fetchedUrls) => fetchedUrls.filter((url) => new URL(url).hostname === 'campusbord.com')
const selectsOf = (supabase) => supabase.queriesOf('campus_events').filter((q) => operation(q.chain) === 'select')
// The database before any read of Campus Bord, or after one at `iso`.
const bordRowsSeen = (iso) => campusEventsTable({ select: () => ({ data: iso ? [{ last_seen_at: iso }] : [], error: null }) })

test('with CAMPUS_EVENTS_CAMPUS_BORD on, the cron route and the 6-hourly runs never read Campus Bord, at any hour', async (t) => {
  t.mock.method(console, 'log', () => {})
  // 11:15 and 13:41 in Indianapolis.
  for (const iso of ['2026-12-04T16:15:00.000Z', '2026-12-04T18:41:00.000Z']) {
    await withApp({ campusBordEnabled: true, now: new Date(iso) }, async ({ call, fetchedUrls, runIngest }) => {
      const res = await call(`${PATH}?dryRun=1`)
      assert.equal(res.status, 200)
      assert.ok(res.body.sources.every((s) => s.key !== 'campus_bord'))
      assert.equal((await runIngest({ source: TIMER })).status, 200)
      assert.deepEqual(bordFetches(fetchedUrls), [], iso)
    })
  }
})

test("Campus Bord's read: not before 11:15 in Indianapolis, though a timer a moment early is on time; a failed read may be tried again; then once a day", async (t) => {
  const lines = []
  t.mock.method(console, 'log', (line) => lines.push(line))
  // 10:14 in Indianapolis; the test moves this clock.
  const now = new Date('2026-12-04T15:14:00.000Z')
  let down = true
  const answers = {
    'campusbord.com': () =>
      down ? new Response('Bad Gateway', { status: 502 }) : new Response(BODIES['campusbord.com'], { status: 200, headers: { 'content-type': 'application/json' } }),
  }
  await withApp({ campusBordEnabled: true, now, answers, table: bordRowsSeen(null) }, async ({ supabase, fetchedUrls, readCampusBord }) => {
    assert.deepEqual(await readCampusBord(), refused(TOO_EARLY))
    assert.deepEqual(fetchedUrls, [], 'nothing is fetched before the read time')

    // The timer's 11:15 slot, fired 10 ms early, while Campus Bord is down.
    now.setTime(Date.parse('2026-12-04T16:14:59.990Z'))
    const failed = await readCampusBord({ source: BORD_TIMER, at: Date.parse('2026-12-04T16:15:00.000Z') })
    assert.equal(failed.status, 200)
    assert.equal(failed.body.sources.find((s) => s.key === 'campus_bord').ok, false)
    assert.match(lines.at(-1), / campus_bord=failed \(/)

    // A failed read does not count: an admin tries again at noon.
    down = false
    now.setTime(Date.parse('2026-12-04T17:00:00.000Z'))
    const before = bordFetches(fetchedUrls).length
    const read = await readCampusBord()
    assert.equal(read.status, 200)
    assert.equal(read.body.sources.find((s) => s.key === 'campus_bord').rows, 5)
    assert.deepEqual(bordFetches(fetchedUrls).slice(before), [BORD_PAGE])
    assert.match(lines.at(-1), / campus_bord=5, \d+ rows, \d+ upserted in \d+ ms$/)

    // Then no more that day, up to 23:59 in Indianapolis, already the 5th in
    // UTC, and the process's own record answers without the database.
    const selects = selectsOf(supabase).length
    for (const iso of ['2026-12-04T17:00:01.000Z', '2026-12-05T04:59:00.000Z']) {
      now.setTime(Date.parse(iso))
      assert.deepEqual(await readCampusBord(), refused(READ_TODAY), iso)
    }
    assert.equal(selectsOf(supabase).length, selects)
    assert.equal(bordFetches(fetchedUrls).length, before + 1)

    // The next day, from 11:15.
    now.setTime(Date.parse('2026-12-05T16:15:00.000Z'))
    assert.equal((await readCampusBord()).status, 200)
    assert.equal(bordFetches(fetchedUrls).length, before + 2)
  })
})

test("after a restart, the newest row a read of Campus Bord wrote says whether the day's read is done", async (t) => {
  t.mock.method(console, 'log', () => {})
  // 23:00 in Indianapolis, already the 5th in UTC: a read at 11:15 that day holds it.
  const lateEvening = () => new Date('2026-12-05T04:00:00.000Z')
  await withApp({ campusBordEnabled: true, now: lateEvening(), table: bordRowsSeen('2026-12-04T16:15:00.123+00:00') }, async ({ supabase, fetchedUrls, readCampusBord }) => {
    assert.deepEqual(await readCampusBord(), refused(READ_TODAY))
    assert.deepEqual(fetchedUrls, [])
    const [query] = selectsOf(supabase)
    assert.ok(hasCall(query.chain, 'select', 'last_seen_at'))
    assert.ok(hasCall(query.chain, 'eq', 'source_key', 'campus_bord'))
    assert.ok(hasCall(query.chain, 'order', 'last_seen_at', { ascending: false }))
    assert.ok(hasCall(query.chain, 'limit', 1))
  })
  // A read the day before leaves the day open.
  await withApp({ campusBordEnabled: true, now: lateEvening(), table: bordRowsSeen('2026-12-03T16:15:00+00:00') }, async ({ fetchedUrls, readCampusBord }) => {
    assert.equal((await readCampusBord()).status, 200)
    assert.deepEqual(bordFetches(fetchedUrls), [BORD_PAGE])
  })
  // A check that fails reads nothing and is the caller's to answer.
  const down = campusEventsTable({ select: () => ({ data: null, error: { message: 'Gateway Timeout' }, status: 504 }) })
  await withApp({ campusBordEnabled: true, now: lateEvening(), table: down }, async ({ fetchedUrls, readCampusBord }) => {
    await assert.rejects(readCampusBord(), { message: 'Gateway Timeout' })
    assert.deepEqual(fetchedUrls, [])
  })
})

test('two reads at once: one reads Campus Bord, the other is told it is being read', async (t) => {
  t.mock.method(console, 'log', () => {})
  let release
  let reached
  const firstFetch = new Promise((resolve) => {
    reached = resolve
  })
  const gate = async (hostname) => {
    if (hostname !== 'campusbord.com') return
    reached()
    await new Promise((resolve) => {
      release = resolve
    })
  }
  await withApp({ campusBordEnabled: true, now: new Date('2026-12-04T16:30:00.000Z'), gate, table: bordRowsSeen(null) }, async ({ fetchedUrls, readCampusBord }) => {
    const first = readCampusBord()
    await firstFetch
    assert.deepEqual(await readCampusBord({ source: BORD_TIMER }), refused('Campus Bord is being read right now.'))
    release()
    assert.equal((await first).status, 200)
    assert.deepEqual(bordFetches(fetchedUrls), [BORD_PAGE])
  })
})

test("the admin's Campus Bord routes: admins only, the card's status, and Read now, which reads once and says why it will not again", async (t) => {
  t.mock.method(console, 'log', () => {})
  const STATUS = '/api/admin/campus-bord'
  const READ = '/api/admin/campus-bord/read'
  for (const [user, status] of [[null, 401], [{ id: 'student-1', is_admin: false }, 403]]) {
    await withApp({ campusBordEnabled: true, user, table: bordRowsSeen(null) }, async ({ call, fetchedUrls }) => {
      assert.equal((await call(STATUS, { method: 'GET', headers: {} })).status, status)
      assert.equal((await call(READ, { headers: {} })).status, status)
      assert.deepEqual(fetchedUrls, [])
    })
  }

  // 10:00 in Indianapolis, with the in-process timer on.
  const now = new Date('2026-12-04T15:00:00.000Z')
  await withApp({ campusBordEnabled: true, campusBordTimer: true, now, table: bordRowsSeen(null) }, async ({ call, limiterHits }) => {
    const early = await call(STATUS, { method: 'GET', headers: {} })
    assert.deepEqual(early, {
      status: 200,
      body: {
        campusBord: {
          enabled: true, scheduled: true, readAt: '11:15', nextReadAt: '2026-12-04T16:15:00.000Z',
          readTodayAt: null, lastRead: null, canRead: false, blocked: TOO_EARLY,
        },
      },
    })
    assert.deepEqual(await call(READ, { headers: {} }), refused(TOO_EARLY))

    // 11:30: Read now reads, and the answer is the card's next status.
    now.setTime(Date.parse('2026-12-04T16:30:00.000Z'))
    const read = await call(READ, { headers: {} })
    assert.deepEqual(read, {
      status: 200,
      body: {
        campusBord: {
          enabled: true, scheduled: true, readAt: '11:15', nextReadAt: '2026-12-05T16:15:00.000Z',
          readTodayAt: '2026-12-04T16:30:00.000Z',
          lastRead: { at: '2026-12-04T16:30:00.000Z', ok: true, listings: 7, merged: 0, rows: 5, error: null },
          canRead: false, blocked: READ_TODAY,
        },
      },
    })
    assert.deepEqual(await call(READ, { headers: {} }), refused(READ_TODAY))
    assert.deepEqual(limiterHits, [`POST ${READ}`, `POST ${READ}`, `POST ${READ}`])
  })

  // Switched off: the card says so, Read now is refused, and the table is never read.
  await withApp({ campusBordTimer: true, now: new Date('2026-12-04T16:30:00.000Z') }, async ({ call, fetchedUrls }) => {
    const off = await call(STATUS, { method: 'GET', headers: {} })
    assert.deepEqual(off.body.campusBord, {
      enabled: false, scheduled: false, readAt: '11:15', nextReadAt: null,
      readTodayAt: null, lastRead: null, canRead: false, blocked: SWITCHED_OFF,
    })
    assert.deepEqual(await call(READ, { headers: {} }), refused(SWITCHED_OFF))
    assert.deepEqual(fetchedUrls, [])
  })

  // A check the database fails answers 500 with the card's message, never a read.
  const down = campusEventsTable({ select: () => ({ data: null, error: { code: 'XX000', message: 'boom' } }) })
  t.mock.method(console, 'error', () => {})
  await withApp({ campusBordEnabled: true, now: new Date('2026-12-04T16:30:00.000Z'), table: down }, async ({ call, fetchedUrls }) => {
    const failed = { status: 500, body: { error: { message: "Could not check Campus Bord's read. Please try again.", status: 500 } } }
    assert.deepEqual(await call(STATUS, { method: 'GET', headers: {} }), failed)
    assert.deepEqual(await call(READ, { headers: {} }), failed)
    assert.deepEqual(fetchedUrls, [])
  })
})

const RELAY = '/api/internal/campus-events/campus-bord'
const RELAY_SECRET = 'relay-secret-for-tests'
const RELAY_AUTH = { authorization: `Bearer ${RELAY_SECRET}` }
const RELAYED = 'Campus Bord is read from GitHub, as Cloudflare blocks this server: run the "Campus Bord read" workflow in GitHub Actions instead.'

test("the GitHub relay: its own secret or the 404, the day's status, and a read of the relayed answer that never fetches the board, once a day", async (t) => {
  const lines = []
  t.mock.method(console, 'log', (line) => lines.push(line))
  const board = JSON.parse(BODIES['campusbord.com'])
  await withApp({ campusBordEnabled: true }, async ({ call }) => {
    assert.deepEqual(await call(RELAY, { method: 'GET', headers: RELAY_AUTH }), { status: 404, body: NOT_FOUND })
    assert.deepEqual(await call(RELAY, { body: board, headers: RELAY_AUTH }), { status: 404, body: NOT_FOUND })
  })

  // 10:00 in Indianapolis; the test moves this clock.
  const now = new Date('2026-12-04T15:00:00.000Z')
  await withApp({ campusBordEnabled: true, relaySecret: RELAY_SECRET, now, table: bordRowsSeen(null) }, async ({ call, fetchedUrls }) => {
    // No token, the cron one or a wrong one.
    for (const headers of [{}, AUTH, { authorization: 'Bearer nope' }]) {
      assert.equal((await call(RELAY, { method: 'GET', headers })).status, 401)
      assert.equal((await call(RELAY, { body: board, headers })).status, 401)
    }
    const early = (await call(RELAY, { method: 'GET', headers: RELAY_AUTH })).body.campusBord
    assert.deepEqual([early.canRead, early.blocked, early.scheduled], [false, TOO_EARLY, true])
    assert.deepEqual(await call(RELAY, { body: board, headers: RELAY_AUTH }), refused(TOO_EARLY))

    // 11:20: open, and the relayed answer is planned and written like a fetched one.
    now.setTime(Date.parse('2026-12-04T16:20:00.000Z'))
    assert.equal((await call(RELAY, { method: 'GET', headers: RELAY_AUTH })).body.campusBord.canRead, true)
    const read = await call(RELAY, { body: board, headers: RELAY_AUTH })
    assert.equal(read.status, 200)
    assert.equal(read.body.sources.find((s) => s.key === 'campus_bord').rows, 5)
    assert.match(lines.at(-1), / campus_bord=5, \d+ rows, \d+ upserted in \d+ ms$/)
    assert.deepEqual(await call(RELAY, { body: board, headers: RELAY_AUTH }), refused(READ_TODAY))
    assert.deepEqual(bordFetches(fetchedUrls), [])
  })

  // A POST without the board's JSON fails the source: the server never fetches the board itself.
  await withApp({ campusBordEnabled: true, relaySecret: RELAY_SECRET, now: new Date('2026-12-04T16:20:00.000Z'), table: bordRowsSeen(null) }, async ({ call, fetchedUrls }) => {
    const empty = await call(RELAY, { headers: RELAY_AUTH })
    assert.equal(empty.status, 200)
    assert.equal(empty.body.sources.find((s) => s.key === 'campus_bord').ok, false)
    assert.deepEqual(bordFetches(fetchedUrls), [])
  })
})

test("a forced relay read (Run workflow by hand) reads at any hour and after the day's read, never with Campus Bord off, and one before 11:15 leaves the day's read to come", async (t) => {
  t.mock.method(console, 'log', () => {})
  const board = JSON.parse(BODIES['campusbord.com'])
  const FORCED = `${RELAY}?force=1`
  const bordRows = (res) => res.body.sources.find((s) => s.key === 'campus_bord').rows
  // 02:10 in Indianapolis; the test moves this clock.
  const now = new Date('2026-12-04T07:10:00.000Z')
  await withApp({ campusBordEnabled: true, relaySecret: RELAY_SECRET, now, table: bordRowsSeen(null) }, async ({ call, fetchedUrls }) => {
    assert.deepEqual(await call(RELAY, { body: board, headers: RELAY_AUTH }), refused(TOO_EARLY))
    const forced = await call(FORCED, { body: board, headers: RELAY_AUTH })
    assert.equal(forced.status, 200)
    assert.equal(bordRows(forced), 5)

    // 11:20: the day's own read still comes, and holds the day.
    now.setTime(Date.parse('2026-12-04T16:20:00.000Z'))
    const status = (await call(RELAY, { method: 'GET', headers: RELAY_AUTH })).body.campusBord
    assert.deepEqual([status.canRead, status.readTodayAt], [true, null])
    assert.equal((await call(RELAY, { body: board, headers: RELAY_AUTH })).status, 200)
    assert.deepEqual(await call(RELAY, { body: board, headers: RELAY_AUTH }), refused(READ_TODAY))
    assert.equal(bordRows(await call(FORCED, { body: board, headers: RELAY_AUTH })), 5)
    assert.deepEqual(bordFetches(fetchedUrls), [])
  })
  // After a restart, the rows of a read forced before 11:15 do not hold the day either.
  await withApp({ campusBordEnabled: true, relaySecret: RELAY_SECRET, now: new Date('2026-12-04T16:20:00.000Z'), table: bordRowsSeen('2026-12-04T07:10:00.000+00:00') }, async ({ call }) => {
    assert.equal((await call(RELAY, { method: 'GET', headers: RELAY_AUTH })).body.campusBord.canRead, true)
  })
  await withApp({ campusBordEnabled: false, relaySecret: RELAY_SECRET, now: new Date('2026-12-04T07:10:00.000Z'), table: bordRowsSeen(null) }, async ({ call }) => {
    assert.deepEqual(await call(FORCED, { body: board, headers: RELAY_AUTH }), refused(SWITCHED_OFF))
  })
  // The timer's read a moment before 11:15 still holds the day.
  const early = new Date('2026-12-04T16:14:59.990Z')
  await withApp({ campusBordEnabled: true, now: early, table: bordRowsSeen(null) }, async ({ readCampusBord }) => {
    assert.equal((await readCampusBord({ source: BORD_TIMER, at: Date.parse('2026-12-04T16:15:00.000Z') })).status, 200)
    early.setTime(Date.parse('2026-12-04T17:00:00.000Z'))
    assert.deepEqual(await readCampusBord(), refused(READ_TODAY))
  })
})

test('with the relay on, the admin card counts the workflow as the daily read and Read now points to it', async (t) => {
  t.mock.method(console, 'log', () => {})
  await withApp({ campusBordEnabled: true, relaySecret: RELAY_SECRET, now: new Date('2026-12-04T16:30:00.000Z'), table: bordRowsSeen(null) }, async ({ call, fetchedUrls }) => {
    const status = await call('/api/admin/campus-bord', { method: 'GET', headers: {} })
    assert.deepEqual(status.body.campusBord, {
      enabled: true, scheduled: true, readAt: '11:15', nextReadAt: '2026-12-05T16:15:00.000Z',
      readTodayAt: null, lastRead: null, canRead: false, blocked: RELAYED,
    })
    assert.deepEqual(await call('/api/admin/campus-bord/read', { headers: {} }), refused(RELAYED))
    assert.deepEqual(fetchedUrls, [])
  })
})

test('a run with CAMPUS_EVENTS_DOWNTOWN on before README step 49 skips the park and answers 200 for the rest', async (t) => {
  const lines = []
  t.mock.method(console, 'log', (line) => lines.push(line))
  const step49Missing = campusEventsTable({
    upsert: (chain) =>
      chain[0].args[0].some((row) => row.venue_kind === 'downtown')
        ? { data: null, error: { code: '23514', message: 'new row for relation "campus_events" violates check constraint "campus_events_venue_kind_check"' }, status: 400 }
        : { error: null },
  })
  await withApp({ downtownEnabled: true, libraryEnabled: true, now: WRSP_NOW, table: step49Missing }, async ({ call, supabase }) => {
    const res = await call(PATH)
    assert.equal(res.status, 200)
    assert.equal(res.body.upserted, 17 + ALWAYS_ON_ROWS)
    for (const key of ['wrsp_events', 'indypl_central']) {
      const entry = res.body.sources.find((s) => s.key === key)
      assert.deepEqual([entry.ok, entry.schemaMissing], [false, 'db/supabase-campus-events-downtown.sql'], key)
    }
    // The one row it tried, the campus rows, and the four campus sweeps.
    assert.deepEqual(supabase.queriesOf('campus_events').map((q) => operation(q.chain)), ['upsert', 'upsert', 'delete', 'delete', 'delete', 'delete'])
  })
  assert.match(lines.at(-1), /^\[campus-events\] run: purdue_events=9 iu_events=8 purdueme=13 iu_athletics=3 wrsp_events=skipped indypl_central=skipped, 32 rows, 32 upserted in \d+ ms$/)
})

test("a run's log line says why each source failed, on one line and cut short", async (t) => {
  const lines = []
  t.mock.method(console, 'log', (line) => lines.push(line))
  const wrsp = JSON.parse(BODIES['whiteriverstatepark.org'])
  // A challenge page in front of the library, as a firewall would answer.
  const challenge = [
    '<!DOCTYPE html>',
    '<html lang="en-US">',
    '<head>',
    '    <title>Just a moment...</title>',
    '    <meta http-equiv="Content-Type" content="text/html; charset=UTF-8">',
    '    <meta name="robots" content="noindex,nofollow">',
    '    <meta name="viewport" content="width=device-width,initial-scale=1">',
    '</head>',
  ].join('\n')
  const answers = {
    // The park's listings up to the window's end, with a second page behind them.
    'whiteriverstatepark.org': () =>
      Response.json({ ...wrsp, events: wrsp.events.filter((raw) => raw.start_date < '2026-12-24'), total_pages: 2 }),
    'attend.indypl.org': () => new Response(challenge, { status: 403, headers: { 'content-type': 'text/html; charset=UTF-8' } }),
  }
  await withApp({ downtownEnabled: true, libraryEnabled: true, now: WRSP_NOW, answers }, async ({ call }) => {
    const res = await call(PATH)
    assert.equal(res.status, 200)
    const failed = res.body.sources.filter((s) => s.enabled && !s.ok)
    assert.deepEqual(failed.map((s) => [s.key, s.complete]), [['wrsp_events', false], ['indypl_central', false]])
  })
  // The library's error without its key, its lines joined, cut at 160 characters.
  const reason =
    'responded 403: <!DOCTYPE html> <html lang="en-US"> <head> <title>Just a moment...</title> ' +
    '<meta http-equiv="Content-Type" content="text/html; charset=UTF-8">...'
  assert.equal(reason.length, 160)
  // The park's 19 rows are written all the same; it is only not swept.
  assert.equal(
    lines.at(-1).replace(/ in \d+ ms$/, ''),
    `[campus-events] run: purdue_events=9 iu_events=8 purdueme=13 iu_athletics=3 wrsp_events=failed (has more than 1 page) indypl_central=failed (${reason}), 51 rows, 51 upserted`,
  )
})

// ── GET /api/campus-events/free-food (issue #366) ───────────────────────────
// The signed-out Free Food page's read, booted on a small app the way
// server.mjs mounts it: ahead of any session, with recording limiters, the
// shared stale cache and a recording database whose only table is
// campus_events, so a read of anything else (a student's calendar_items)
// throws and fails the request. Rows are timed off the real clock, which the
// route reads.

const FREE_FOOD_PATH = '/api/campus-events/free-food'
const PUBLIC_CACHE = 'public, max-age=60, s-maxage=300, stale-while-revalidate=600'
const HOUR = 60 * 60 * 1000
const inHours = (hours) => new Date(Date.now() + hours * HOUR).toISOString()

let rowSeq = 0
function campusRow(overrides = {}) {
  rowSeq += 1
  return {
    id: `00000000-0000-4000-8000-${String(rowSeq).padStart(12, '0')}`,
    title: `Event ${rowSeq}`,
    description: 'Free pizza in the atrium',
    starts_at: inHours(26),
    ends_at: inHours(28),
    location: 'Campus Center 450',
    all_day: false,
    source_key: 'purdue_events',
    source_url: 'https://events.purdue.edu/event/pizza',
    category: 'social',
    free_food: true,
    venue_kind: 'indy_campus',
    open_to_all: true,
    series_key: `purdue_events:series${rowSeq}`,
    last_seen_at: inHours(-2),
    ...overrides,
  }
}

const titlesOf = (body) => body.items.map((item) => item.title)

async function withPublicApp({ rows = [], table, sharedEventsFeed = true, downtownEnabled = false, cache = createStaleCache({ log: { warn() {} } }) } = {}, run) {
  const supabase = fakeSupabase({ campus_events: table ?? (() => ({ data: rows, error: null })) })
  const limiterHits = []
  const limiter = (name) => (req, _res, next) => {
    limiterHits.push(`${name} ${req.method} ${req.path}`)
    next()
  }
  const app = express()
  app.use(
    createCampusEventsPublicRouter({
      supabase,
      publicReadIpRateLimit: limiter('public-read-ip'),
      publicReadRateLimit: limiter('public-read'),
      getCached: (key, ttlMs, producer) => cache.get(key, ttlMs, producer),
      sharedEventsFeed,
      downtownEnabled,
    }),
  )
  app.use((_req, res) => res.status(404).json(NOT_FOUND))

  const server = app.listen(0)
  await new Promise((resolve) => server.once('listening', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  const get = async (path = FREE_FOOD_PATH, headers = {}) => {
    const response = await fetch(base + path, { headers })
    return { status: response.status, headers: response.headers, body: await response.json() }
  }
  try {
    await run({ get, supabase, limiterHits })
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

test('free food: anyone gets the upcoming campus events with free food, in the calendar item shape, cacheable and cookie-free', async () => {
  const pizza = campusRow({ title: 'Pizza social', source_key: 'iu_events', source_url: 'https://events.iu.edu/event/pizza' })
  const breakfast = campusRow({ title: 'Boiler Fuel Up', starts_at: inHours(2), ends_at: inHours(4) })
  await withPublicApp({ rows: [pizza, breakfast] }, async ({ get, supabase, limiterHits }) => {
    const res = await get()
    assert.equal(res.status, 200)
    assert.equal(res.body.ok, true)
    assert.deepEqual(titlesOf(res.body), ['Boiler Fuel Up', 'Pizza social'])
    assert.deepEqual(res.body.items[1], {
      id: `campus:${pizza.id}`,
      sourceId: null,
      title: 'Pizza social',
      description: 'Free pizza in the atrium',
      startTime: pizza.starts_at,
      endTime: pizza.ends_at,
      location: 'Campus Center 450',
      category: 'campus_event',
      externalUid: null,
      sourceType: 'campus',
      allDay: false,
      freeFood: true,
      shared: true,
      sourceKey: 'iu_events',
      sourceLabel: 'IU event',
      sourceUrl: 'https://events.iu.edu/event/pizza',
      // The club that listed it (issue #16); a visitor follows none, so no `followed`.
      organizationKey: null,
    })
    assert.equal(res.headers.get('cache-control'), PUBLIC_CACHE)
    assert.equal(res.headers.get('set-cookie'), null)
    // Both public-read buckets, the per-address cap first.
    assert.deepEqual(limiterHits, [`public-read-ip GET ${FREE_FOOD_PATH}`, `public-read GET ${FREE_FOOD_PATH}`])
    // The database is asked for free food alone.
    const [read] = supabase.queriesOf('campus_events')
    assert.ok(hasCall(read.chain, 'eq', 'free_food', true))
  })
})

test('free food: never a row without free food, over, stale, out of reach or members only, even when the database answers one', async () => {
  const rows = [
    campusRow({ title: 'Pizza social' }),
    campusRow({ title: 'Career fair', free_food: false }),
    campusRow({ title: 'Food not known', free_food: null }),
    campusRow({ title: 'Breakfast that ended', starts_at: inHours(-3), ends_at: inHours(-1) }),
    campusRow({ title: 'Pizza nobody has listed for two days', last_seen_at: inHours(-48) }),
    campusRow({ title: 'Pizza at Mackey', venue_kind: 'west_lafayette' }),
    campusRow({ title: 'Away game tailgate', venue_kind: 'elsewhere' }),
    campusRow({ title: 'Officers dinner', open_to_all: false }),
  ]
  await withPublicApp({ rows }, async ({ get }) => {
    const res = await get()
    assert.equal(res.status, 200)
    assert.deepEqual(titlesOf(res.body), ['Pizza social'])
  })
})

test('free food: nothing about the caller reaches the read or the answer, a session cookie and query parameters included', async () => {
  // A cache that never holds anything, so every request reads.
  const uncached = { get: (_key, _ttlMs, producer) => producer() }
  await withPublicApp({ rows: [campusRow({ title: 'Pizza social' })], cache: uncached }, async ({ get, supabase }) => {
    const plain = await get()
    const asStudent = await get(`${FREE_FOOD_PATH}?userId=11111111-1111-4111-8111-111111111111&shared=0&categories=deadline&limit=1`, {
      cookie: 'pih.sid=s%3AabcDEF123.signature-part',
    })
    assert.equal(asStudent.status, 200)
    assert.deepEqual(asStudent.body, plain.body)
    assert.equal(asStudent.headers.get('set-cookie'), null)
    assert.equal(asStudent.headers.get('cache-control'), PUBLIC_CACHE)

    // Two reads of campus_events, the same both times but for the clock, and
    // of no other table.
    assert.deepEqual(supabase.queries.map((query) => query.table), ['campus_events', 'campus_events'])
    const withoutClock = (query) => JSON.stringify(query.chain).replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g, '<time>')
    assert.equal(withoutClock(supabase.queries[1]), withoutClock(supabase.queries[0]))
    assert.ok(!JSON.stringify(supabase.queries).includes('user_id'))
  })
})

test('free food: one read serves this process for a minute, and the rows are planned per request', async () => {
  let clock = Date.now()
  const cache = createStaleCache({ now: () => clock, log: { warn() {} } })
  await withPublicApp({ rows: [campusRow({ title: 'Pizza social' })], cache }, async ({ get, supabase }) => {
    for (let i = 0; i < 5; i += 1) assert.deepEqual(titlesOf((await get()).body), ['Pizza social'])
    assert.equal(supabase.queriesOf('campus_events').length, 1)
    clock += 61 * 1000
    await get()
    assert.equal(supabase.queriesOf('campus_events').length, 2)
  })

  // The cache holds rows, not answers: a row that ended while it sat there is
  // dropped from the next answer, with no read.
  const cachedEarlier = [
    campusRow({ title: 'Coffee hour that just ended', starts_at: inHours(-2), ends_at: inHours(-0.01) }),
    campusRow({ title: 'Pizza social' }),
  ]
  await withPublicApp({ cache: { get: async () => cachedEarlier } }, async ({ get, supabase }) => {
    assert.deepEqual(titlesOf((await get()).body), ['Pizza social'])
    assert.equal(supabase.queries.length, 0)
  })
})

test('free food: with CAMPUS_EVENTS_FEED off the answer is none and nothing is read', async () => {
  await withPublicApp({ rows: [campusRow({ title: 'Pizza social' })], sharedEventsFeed: false }, async ({ get, supabase }) => {
    const res = await get()
    assert.equal(res.status, 200)
    assert.deepEqual(res.body, { ok: true, items: [] })
    assert.equal(res.headers.get('cache-control'), PUBLIC_CACHE)
    assert.equal(supabase.queries.length, 0)
  })
})

test('free food: a failed read is an error that is never cached, not an empty list; the next request reads again', async (t) => {
  const logged = t.mock.method(console, 'error', () => {})
  let failure = { code: 'PGRST205', message: "Could not find the table 'public.campus_events' in the schema cache (public free food test)" }
  const table = () => (failure ? { data: null, error: failure } : { data: [campusRow({ title: 'Pizza social' })], error: null })
  await withPublicApp({ table }, async ({ get, supabase }) => {
    const missing = await get()
    assert.equal(missing.status, 503)
    assert.deepEqual(missing.body, {
      error: { message: 'The shared campus events feed is not set up yet. Please try again later.', code: 'campus_events_schema_missing', status: 503 },
    })
    assert.equal(missing.headers.get('cache-control'), 'no-store')
    assert.ok(logged.mock.calls.some((call) => String(call.arguments[0]).includes('db/supabase-campus-events.sql')))

    failure = { code: '57014', message: 'canceling statement due to statement timeout' }
    const slow = await get()
    assert.equal(slow.status, 500)
    assert.deepEqual(slow.body, { error: { message: 'Could not load free food events. Please try again.', status: 500 } })
    assert.equal(slow.headers.get('cache-control'), 'no-store')
    assert.ok(logged.mock.calls.some((call) => call.arguments.join(' ') === 'campus_events DB error: 57014 canceling statement due to statement timeout'))

    failure = null
    const recovered = await get()
    assert.equal(recovered.status, 200)
    assert.deepEqual(titlesOf(recovered.body), ['Pizza social'])
    assert.equal(supabase.queriesOf('campus_events').length, 3)
  })
})

test('free food: once a read has worked, a failed refresh serves the last good rows', async () => {
  let clock = Date.now()
  const cache = createStaleCache({ now: () => clock, log: { warn() {} } })
  let failing = false
  const table = () => (failing ? { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } } : { data: [campusRow({ title: 'Pizza social' })], error: null })
  await withPublicApp({ table, cache }, async ({ get, supabase }) => {
    assert.deepEqual(titlesOf((await get()).body), ['Pizza social'])
    failing = true
    clock += 61 * 1000
    const res = await get()
    assert.equal(res.status, 200)
    assert.deepEqual(titlesOf(res.body), ['Pizza social'])
    assert.equal(supabase.queriesOf('campus_events').length, 2)
  })
})

// Issue #30: signed out, a downtown row with free food is listed, as Downtown,
// only while CAMPUS_EVENTS_DOWNTOWN is on, the same rule as the signed-in read.
test('free food: a downtown row is listed as Downtown with CAMPUS_EVENTS_DOWNTOWN on, and left out with it off', async () => {
  const rows = [
    campusRow({ title: 'Pizza social' }),
    campusRow({
      title: 'Free pizza at the museum',
      source_key: 'wrsp_events',
      venue_kind: 'downtown',
      source_url: 'https://whiteriverstatepark.org/event/pizza/',
      starts_at: inHours(30),
      ends_at: inHours(32),
    }),
  ]
  await withPublicApp({ rows, downtownEnabled: true }, async ({ get }) => {
    const res = await get()
    assert.equal(res.status, 200)
    assert.deepEqual(titlesOf(res.body), ['Pizza social', 'Free pizza at the museum'])
    assert.deepEqual(
      [res.body.items[1].sourceKey, res.body.items[1].sourceLabel, res.body.items[1].sourceUrl],
      ['wrsp_events', 'Downtown', 'https://whiteriverstatepark.org/event/pizza/'],
    )
  })
  await withPublicApp({ rows }, async ({ get, supabase }) => {
    const res = await get()
    assert.equal(res.status, 200)
    assert.deepEqual(titlesOf(res.body), ['Pizza social'])
    assert.equal(res.headers.get('cache-control'), PUBLIC_CACHE)
    // The same one read as before the source existed.
    assert.deepEqual(supabase.queries.map((query) => query.table), ['campus_events'])
  })
})

// ── GET /api/campus-events (boilerindy-app #202) ────────────────────────────
// The native app's Events for a guest: every shared campus event, free food or
// not, on the same small app and by the same rules as the free-food read.

const EVENTS_PATH = '/api/campus-events'

test('every campus event: anyone gets every upcoming row, free food or not, both categories, cacheable and cookie-free', async () => {
  const rows = [
    campusRow({ title: 'Career fair', free_food: false }),
    campusRow({ title: 'Boiler Fuel Up', starts_at: inHours(2), ends_at: inHours(4) }),
    campusRow({ title: 'Last day to drop', category: 'deadline', all_day: true, starts_at: inHours(50), ends_at: null, free_food: false }),
    campusRow({ title: 'Talk that ended', free_food: false, starts_at: inHours(-3), ends_at: inHours(-1) }),
    campusRow({ title: 'Talk nobody has listed for two days', free_food: false, last_seen_at: inHours(-48) }),
    campusRow({ title: 'Game at Mackey', free_food: false, venue_kind: 'west_lafayette' }),
    campusRow({ title: 'Officers meeting', free_food: false, open_to_all: false }),
    campusRow({ title: 'Museum night', free_food: false, source_key: 'wrsp_events', venue_kind: 'downtown' }),
  ]
  await withPublicApp({ rows }, async ({ get, supabase, limiterHits }) => {
    const res = await get(EVENTS_PATH, { cookie: 'pih.sid=s%3AabcDEF123.signature-part' })
    assert.equal(res.status, 200)
    assert.equal(res.body.ok, true)
    // Downtown rows stay out while CAMPUS_EVENTS_DOWNTOWN is off, as on the signed-in read.
    assert.deepEqual(titlesOf(res.body), ['Boiler Fuel Up', 'Career fair', 'Last day to drop'])
    assert.deepEqual(res.body.items.map((item) => [item.category, item.freeFood, item.shared]), [
      ['campus_event', true, true],
      ['campus_event', false, true],
      ['deadline', false, true],
    ])
    assert.ok(res.body.items.every((item) => !('followed' in item)))
    assert.equal(res.headers.get('cache-control'), PUBLIC_CACHE)
    assert.equal(res.headers.get('set-cookie'), null)
    assert.deepEqual(limiterHits, [`public-read-ip GET ${EVENTS_PATH}`, `public-read GET ${EVENTS_PATH}`])
    const [read] = supabase.queriesOf('campus_events')
    assert.ok(!hasCall(read.chain, 'eq', 'free_food', true))
    assert.deepEqual(supabase.queries.map((query) => query.table), ['campus_events'])
  })
})

test('every campus event: its cached copy is its own, so the free-food read never answers a row without free food', async () => {
  const rows = [campusRow({ title: 'Career fair', free_food: false }), campusRow({ title: 'Pizza social' })]
  await withPublicApp({ rows }, async ({ get, supabase }) => {
    assert.deepEqual(titlesOf((await get(EVENTS_PATH)).body), ['Career fair', 'Pizza social'])
    assert.deepEqual(titlesOf((await get(FREE_FOOD_PATH)).body), ['Pizza social'])
    assert.deepEqual(titlesOf((await get(EVENTS_PATH)).body), ['Career fair', 'Pizza social'])
    assert.equal(supabase.queriesOf('campus_events').length, 2)
  })
})

test('every campus event: with CAMPUS_EVENTS_FEED off none and nothing read; a failed read is an error never cached', async (t) => {
  await withPublicApp({ rows: [campusRow()], sharedEventsFeed: false }, async ({ get, supabase }) => {
    const res = await get(EVENTS_PATH)
    assert.deepEqual([res.status, res.body], [200, { ok: true, items: [] }])
    assert.equal(supabase.queries.length, 0)
  })

  t.mock.method(console, 'error', () => {})
  let failure = { code: '57014', message: 'canceling statement due to statement timeout' }
  const table = () => (failure ? { data: null, error: failure } : { data: [campusRow({ title: 'Career fair', free_food: false })], error: null })
  await withPublicApp({ table }, async ({ get }) => {
    const failed = await get(EVENTS_PATH)
    assert.equal(failed.status, 500)
    assert.deepEqual(failed.body, { error: { message: 'Could not load campus events. Please try again.', status: 500 } })
    assert.equal(failed.headers.get('cache-control'), 'no-store')
    failure = null
    assert.deepEqual(titlesOf((await get(EVENTS_PATH)).body), ['Career fair'])
  })
})
