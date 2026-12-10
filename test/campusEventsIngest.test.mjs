// Tests for the shared campus events ingest shell (issue #30): page URLs,
// paging, the one retry, the dry run, the upsert and the per-source sweep.
// Nothing leaves the machine: fetch is a fake that answers each source's host
// with the 2026-10-17 fixtures (see test/sharedEvents.test.mjs), and the
// database is the recording fake the router tests use.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import {
  DOWNTOWN_SQL_FILE,
  MAX_PAGES,
  PAGE_DELAY_MS,
  UPSERT_BATCH_SIZE,
  campusBordListings,
  campusBordPageUrl,
  campusYmd,
  engagePageUrl,
  fetchSourceListings,
  icsListings,
  icsPageUrl,
  inIcsWindow,
  inTribeWindow,
  isDowntownCheckViolation,
  liveWhalePageUrl,
  localistPageUrl,
  nextCampusClockTime,
  relayedCampusBordListings,
  runCampusEventsIngest,
  tribePageRunsPastWindow,
  tribePageUrl,
} from '../src/campusEventsIngest.mjs'
import { CAMPUS_BORD_READ_AT, sourceByKey } from '../src/sharedEvents.mjs'
import { fakeSupabase, hasCall, operation } from './routes/fakeSupabase.mjs'

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'))
const LOCALIST = fixture('campus-events-localist.json')
const LIVEWHALE = fixture('campus-events-livewhale.json')
const BOILERLINK = fixture('campus-events-boilerlink.json')
const THESPOT = fixture('campus-events-thespot.json')
// White River State Park's list as fetched at 17:30 in Indianapolis on 2026-10-24.
const WRSP = fixture('campus-events-wrsp.json')
const WRSP_NOW = new Date('2026-10-24T21:30:00.000Z')
// The park's first page as fetched on 2026-11-30, trimmed to what the paging
// reads (ids, titles, dates): 97 listings over two pages since it moved its old
// Indianapolis Indians home games to the 2027 season on 2026-11-24.
const WRSP_TWO_PAGES = fixture('campus-events-wrsp-2026-11-30.json')
const WRSP_TWO_PAGES_NOW = new Date('2026-11-30T12:00:00.000Z')
// Nine events of IU Indy athletics' calendar file as fetched on 2026-10-26: in
// a run's window from the 17th or the 24th, three home games (October 29 and
// 30, the November 19 swim meet) and three away ones.
const IUINDYJAGS = readFileSync(new URL('./fixtures/campus-events-iuindyjags.ics', import.meta.url), 'utf8')
const ATHLETICS_ROWS = 3
// PurdueME's "indianapolis" category as fetched on 2026-10-26: 13 rows planned
// (11 West Lafayette listings drop as away), one of which, its all-day
// Halloween Crawl, collapses into Purdue's "CoE Halloween Crawl".
const PURDUEME = fixture('campus-events-purdueme.json')
const PURDUEME_PLANNED = 13
const PURDUEME_ROWS = PURDUEME_PLANNED - 1
const HALLOWEEN_CRAWL = { kept: 'purdue_events:54045913665054', dropped: 'purdueme:25663', title: 'CoE Halloween Crawl', why: 'day' }
// What the sources that are always on besides the two calendars add to a run.
const ALWAYS_ON_ROWS = ATHLETICS_ROWS + PURDUEME_ROWS
// Eight teen and adult events of the Central Library's calendar file, fetched
// on 2026-10-26, all in a run's window from the 24th: downtown rows, like the
// park's, read only with CAMPUS_EVENTS_DOWNTOWN on.
const INDYPL = readFileSync(new URL('./fixtures/campus-events-indypl.ics', import.meta.url), 'utf8')
const LIBRARY_ROWS = 8

const NOW = new Date('2026-10-17T12:00:00.000Z')
const RUN_AT = NOW.toISOString()
const quiet = { log() {}, error() {}, warn() {} }
const noSleep = async () => {}
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const calendar = (text, status = 200) => new Response(text, { status, headers: { 'content-type': 'text/calendar' } })

// Answers each host from `pages` (a function of the URL) and records every request.
function fakeFetch(answer) {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), headers: init?.headers })
    return answer(new URL(String(url)), calls.length)
  }
  return { fetchImpl, calls }
}

const bySource = (overrides = {}) => (url) => {
  const routes = {
    'events.purdue.edu': () => json(LOCALIST),
    'events.iu.edu': () => json(LIVEWHALE),
    'boilerlink.purdue.edu': () => json(BOILERLINK),
    'thespot.indianapolis.iu.edu': () => json(THESPOT),
    'iuindyjags.com': () => calendar(IUINDYJAGS),
    'purdueme.com': () => json(PURDUEME),
    'attend.indypl.org': () => calendar(INDYPL),
    'whiteriverstatepark.org': () => json(WRSP),
    ...overrides,
  }
  const route = routes[url.hostname]
  if (!route) throw new Error(`unexpected fetch of ${url}`)
  return route(url)
}

// campus_events as the fake sees it: upserts and deletes answered, every call recorded.
function database({ upsert = () => ({ error: null }), sweep = () => ({ count: 2, error: null }) } = {}) {
  return fakeSupabase({
    campus_events: (chain) => {
      const op = operation(chain)
      if (op === 'upsert') return upsert(chain)
      if (op === 'delete') return sweep(chain)
      throw new Error(`unexpected ${op} on campus_events`)
    },
  })
}

const upsertedRows = (supabase) =>
  supabase.queriesOf('campus_events').filter((q) => operation(q.chain) === 'upsert').flatMap((q) => q.chain.find((c) => c.method === 'upsert').args[0])
const sweeps = (supabase) => supabase.queriesOf('campus_events').filter((q) => operation(q.chain) === 'delete')

// ── URLs ────────────────────────────────────────────────────────────────────

test('the page URLs are the ones verified on 2026-10-17, LiveWhale with no distance filter since 2026-10-26', () => {
  assert.equal(
    localistPageUrl(sourceByKey('purdue_events'), 1),
    'https://events.purdue.edu/api/2/events?group_id=46197580344207&days=120&pp=100&distinct=true&page=1',
  )
  // near_location dropped every listing without coordinates, so the whole category is read.
  assert.equal(
    liveWhalePageUrl(sourceByKey('iu_events'), 2, NOW),
    'https://events.iu.edu/live/json/events/category/IU%20Indianapolis/start_date/2026-10-17/end_date/2026-11-17/response_fields/location,tags,summary,group_title,event_types?page=2',
  )
  assert.equal(
    engagePageUrl(sourceByKey('thespot'), 200, NOW),
    'https://thespot.indianapolis.iu.edu/api/discovery/event/search?endsAfter=2026-10-17T12%3A00%3A00.000Z&orderByField=endsOn&orderByDirection=ascending&status=Approved&take=100&skip=200&query=',
  )
})

test('the LiveWhale window starts on the campus date, not the UTC one', () => {
  // 10 PM in Indianapolis is already the next day in UTC.
  const lateEvening = new Date('2026-10-18T02:00:00.000Z')
  assert.equal(campusYmd(lateEvening), '2026-10-17')
  assert.match(liveWhalePageUrl(sourceByKey('iu_events'), 1, lateEvening), /start_date\/2026-10-17\/end_date\/2026-11-17\//)
})

// ── Paging ──────────────────────────────────────────────────────────────────

test('a source is read page by page, a second apart, until its last page', async () => {
  const [first, second] = [LIVEWHALE.data.slice(0, 8), LIVEWHALE.data.slice(8)]
  const { fetchImpl, calls } = fakeFetch((url) =>
    json({ meta: { total_pages: 2 }, data: url.searchParams.get('page') === '1' ? first : second }),
  )
  const sleeps = []
  const result = await fetchSourceListings(sourceByKey('iu_events'), { fetchImpl, now: NOW, sleep: async (ms) => sleeps.push(ms), log: quiet })
  assert.deepEqual(result, { listings: LIVEWHALE.data, pages: 2, complete: true, error: null })
  assert.deepEqual(calls.map((c) => new URL(c.url).searchParams.get('page')), ['1', '2'])
  assert.deepEqual(sleeps, [PAGE_DELAY_MS])
  assert.equal(calls[0].headers['user-agent'], 'BoilerIndy campus app (+https://www.boilerindy.app)')
})

test('Engage pages by skip until the count is reached', async () => {
  const { fetchImpl, calls } = fakeFetch((url) =>
    json({ '@odata.count': 112, value: url.searchParams.get('skip') === '0' ? BOILERLINK.value : [] }),
  )
  const result = await fetchSourceListings(sourceByKey('boilerlink'), { fetchImpl, now: NOW, sleep: noSleep, log: quiet })
  assert.deepEqual(calls.map((c) => new URL(c.url).searchParams.get('skip')), ['0', '100'])
  assert.equal(result.complete, true)
  assert.equal(result.listings.length, BOILERLINK.value.length)
})

test('a page that fails transiently is retried once; a failure that is not transient ends the fetch', async () => {
  const retried = fakeFetch((url, n) => (n === 1 ? json({}, 503) : json(LOCALIST)))
  const ok = await fetchSourceListings(sourceByKey('purdue_events'), { fetchImpl: retried.fetchImpl, now: NOW, sleep: noSleep, log: quiet })
  assert.equal(retried.calls.length, 2)
  assert.equal(ok.complete, true)
  assert.equal(ok.listings.length, LOCALIST.events.length)

  const broken = fakeFetch(() => json({ message: 'nope' }, 500))
  const failed = await fetchSourceListings(sourceByKey('purdue_events'), { fetchImpl: broken.fetchImpl, now: NOW, sleep: noSleep, log: quiet })
  assert.equal(broken.calls.length, 1)
  assert.equal(failed.complete, false)
  assert.equal(failed.pages, 0)
  assert.match(failed.error, /purdue_events responded 500/)

  const html = fakeFetch(() => new Response('<html>maintenance</html>', { status: 200 }))
  const notJson = await fetchSourceListings(sourceByKey('purdue_events'), { fetchImpl: html.fetchImpl, now: NOW, sleep: noSleep, log: quiet })
  assert.equal(notJson.complete, false)
  assert.match(notJson.error, /invalid JSON body/)

  const wrongShape = fakeFetch(() => json({ data: [] }))
  const shape = await fetchSourceListings(sourceByKey('purdue_events'), { fetchImpl: wrongShape.fetchImpl, now: NOW, sleep: noSleep, log: quiet })
  assert.equal(shape.complete, false)
  assert.match(shape.error, /something other than its JSON on page 1/)
})

test('a source that never stops paging is cut at its page cap and reported incomplete', async () => {
  const { fetchImpl, calls } = fakeFetch(() => json({ meta: { total_pages: 999 }, data: LIVEWHALE.data.slice(0, 1) }))
  const result = await fetchSourceListings(sourceByKey('iu_events'), { fetchImpl, now: NOW, sleep: noSleep, log: quiet })
  assert.equal(calls.length, MAX_PAGES.livewhale)
  assert.equal(result.complete, false)
  assert.match(result.error, /more than 20 pages/)
})

// ── Calendar files: IU Indy athletics (#30) ─────────────────────────────────

const ATHLETICS_URL = 'https://iuindyjags.com/calendar.ashx/calendar.ics?sport_id=0'
const ATHLETICS_NOW = new Date('2026-10-26T12:00:00.000Z')

test("the Jaguars' schedule is one calendar file", () => {
  assert.equal(icsPageUrl(sourceByKey('iu_athletics')), ATHLETICS_URL)
  assert.equal(MAX_PAGES.ics, 1)
})

test('a calendar file reads as plain listings; a date-only event starts at campus midnight in any process time zone', () => {
  const listings = icsListings(IUINDYJAGS)
  assert.equal(listings.length, 9)
  assert.deepEqual(listings[0], {
    uid: 'vcal_17421-iuindyjags.com',
    summary: '[W] IU Indy Volleyball vs Robert Morris',
    description: listings[0].description,
    location: 'Indianapolis, Ind., The Jungle',
    url: 'https://iuindyjags.com/calendar.aspx?game_id=17421&amp;sport_id=14',
    start: '2026-09-26T19:00:00.000Z',
    end: '2026-09-26T21:00:00.000Z',
    allDay: false,
    status: '',
    lat: null,
    lon: null,
  })
  assert.match(listings[0].description, /^\[W\] IU Indy Volleyball vs Robert Morris\nW 3-2\n/)
  // The swim meet is all day on November 19 (EST) and the DeKalb tennis on
  // October 30 (EDT): midnight on the campus clock, ending the next midnight.
  const swim = listings.find((raw) => raw.uid === 'vcal_17560-iuindyjags.com')
  assert.deepEqual([swim.allDay, swim.start, swim.end], [true, '2026-11-19T05:00:00.000Z', '2026-11-20T05:00:00.000Z'])
  assert.equal(listings.find((raw) => raw.uid === 'vcal_17608-iuindyjags.com').start, '2026-10-30T04:00:00.000Z')
  for (const body of ['<html>maintenance</html>', '', null, 42]) assert.equal(icsListings(body), null, String(body))
})

test("the season's file is kept from today on the campus calendar to 60 days out", async () => {
  const source = sourceByKey('iu_athletics')
  const listings = icsListings(IUINDYJAGS)
  const kept = listings.filter((raw) => inIcsWindow(raw, source, ATHLETICS_NOW))
  // September's played games are over; January's Youngstown State game is past December 25.
  assert.deepEqual(
    listings.filter((raw) => !kept.includes(raw)).map((raw) => raw.uid),
    ['vcal_17421-iuindyjags.com', 'vcal_17386-iuindyjags.com', 'vcal_17472-iuindyjags.com'],
  )
  // An all-day event today is not over until tonight; one without a start is left to the plan.
  assert.equal(inIcsWindow({ start: '2026-10-26T04:00:00.000Z', end: '2026-10-27T04:00:00.000Z', allDay: true }, source, ATHLETICS_NOW), true)
  assert.equal(inIcsWindow({ start: '2026-10-25T16:00:00.000Z', end: '2026-10-25T18:00:00.000Z' }, source, ATHLETICS_NOW), false)
  assert.equal(inIcsWindow({ start: null }, source, ATHLETICS_NOW), true)

  const { fetchImpl, calls } = fakeFetch(() => calendar(IUINDYJAGS))
  const result = await fetchSourceListings(source, { fetchImpl, now: ATHLETICS_NOW, sleep: noSleep, log: quiet })
  assert.deepEqual(calls.map((c) => c.url), [ATHLETICS_URL])
  assert.equal(calls[0].headers.accept, 'text/calendar')
  assert.deepEqual(result, { listings: kept, pages: 1, complete: true, error: null })

  const html = fakeFetch(() => calendar('<html>maintenance</html>'))
  const notCalendar = await fetchSourceListings(source, { fetchImpl: html.fetchImpl, now: ATHLETICS_NOW, sleep: noSleep, log: quiet })
  assert.deepEqual([notCalendar.complete, notCalendar.error], [false, 'iu_athletics answered something other than a calendar file on page 1'])
  const down = fakeFetch(() => calendar('', 500))
  const failed = await fetchSourceListings(source, { fetchImpl: down.fetchImpl, now: ATHLETICS_NOW, sleep: noSleep, log: quiet })
  assert.equal(failed.complete, false)
  assert.match(failed.error, /iu_athletics responded 500/)
})

test("the Central Library's file asks for its location, teens and adults, 60 days; its events carry coordinates", () => {
  const url = new URL(icsPageUrl(sourceByKey('indypl_central')))
  assert.equal(`${url.origin}${url.pathname}`, 'https://attend.indypl.org/feeds')
  assert.deepEqual(JSON.parse(Buffer.from(url.searchParams.get('data'), 'base64').toString('utf8')), {
    feedType: 'ical',
    filters: { location: ['1590'], ages: ['Adults', 'Teens'], types: ['all'], tags: [], term: '', days: 60 },
  })
  const listings = icsListings(INDYPL)
  assert.equal(listings.length, 8)
  // node-ical keys events by UID, and numeric keys come out in number order,
  // not the file's: the order never matters, since the plan sorts by start.
  const watchlist = listings.find((raw) => raw.uid === '17569512')
  assert.deepEqual(
    [watchlist.summary, watchlist.location, watchlist.url, watchlist.lat, watchlist.lon],
    ['Teen Watchlist', 'Central Library - ', '', 39.7793029, -86.1568697],
  )
  // The Jaguars' file has no GEO.
  assert.deepEqual([icsListings(IUINDYJAGS)[0].lat, icsListings(IUINDYJAGS)[0].lon], [null, null])
})

// ── The Events Calendar with a query string: PurdueME (#30) ──────────────────

test("PurdueME's list asks for its category and the window, a page of 50 at a time, up to five pages", async () => {
  const source = sourceByKey('purdueme')
  assert.equal(
    tribePageUrl(source, 1, NOW),
    'https://purdueme.com/wp-json/tribe/events/v1/events?categories=indianapolis&start_date=2026-10-17&end_date=2026-12-16&per_page=50&page=2',
  )
  // The park's stays bare whatever page is asked for.
  assert.equal(tribePageUrl(sourceByKey('wrsp_events'), 1, NOW), 'https://whiteriverstatepark.org/wp-json/tribe/events/v1/events')

  const [first, second] = [PURDUEME.events.slice(0, 12), PURDUEME.events.slice(12)]
  const { fetchImpl, calls } = fakeFetch((url) => json({ events: url.searchParams.get('page') === '1' ? first : second, total: 24, total_pages: 2 }))
  const result = await fetchSourceListings(source, { fetchImpl, now: ATHLETICS_NOW, sleep: noSleep, log: quiet })
  assert.deepEqual(calls.map((c) => new URL(c.url).searchParams.get('page')), ['1', '2'])
  assert.deepEqual([result.complete, result.pages, result.listings.length], [true, 2, 24])

  const endless = fakeFetch(() => json({ events: PURDUEME.events.slice(0, 1), total: 999, total_pages: 99 }))
  const cut = await fetchSourceListings(source, { fetchImpl: endless.fetchImpl, now: ATHLETICS_NOW, sleep: noSleep, log: quiet })
  assert.equal(endless.calls.length, 5)
  assert.deepEqual([cut.complete, cut.error], [false, 'purdueme has more than 5 pages'])
})

// ── Runs ────────────────────────────────────────────────────────────────────

test("a dry run fetches the two calendars, PurdueME and the Jaguars' schedule, leaves Engage alone and touches no database", async () => {
  const { fetchImpl, calls } = fakeFetch(bySource())
  const summary = await runCampusEventsIngest({ dryRun: true, fetchImpl, now: NOW, sleep: noSleep, log: quiet })
  assert.deepEqual([...new Set(calls.map((c) => new URL(c.url).hostname))], ['events.purdue.edu', 'events.iu.edu', 'purdueme.com', 'iuindyjags.com'])
  assert.equal(summary.ok, true)
  assert.equal(summary.dryRun, true)
  assert.equal(summary.startedAt, RUN_AT)
  assert.deepEqual(summary.sources.map(({ key, enabled, ok, complete, rows }) => ({ key, enabled, ok, complete, rows })), [
    { key: 'purdue_events', enabled: true, ok: true, complete: true, rows: 9 },
    { key: 'iu_events', enabled: true, ok: true, complete: true, rows: 8 },
    { key: 'boilerlink', enabled: false, ok: undefined, complete: undefined, rows: undefined },
    { key: 'purdueme', enabled: true, ok: true, complete: true, rows: PURDUEME_PLANNED },
    { key: 'thespot', enabled: false, ok: undefined, complete: undefined, rows: undefined },
    { key: 'iu_athletics', enabled: true, ok: true, complete: true, rows: ATHLETICS_ROWS },
  ])
  assert.deepEqual(summary.collapsed, [HALLOWEEN_CRAWL])
  assert.equal(summary.rows.length, 17 + ALWAYS_ON_ROWS)
  assert.equal(summary.totals.rows, 17 + ALWAYS_ON_ROWS)
  assert.ok(summary.rows.every((row) => !('last_seen_at' in row)))
  assert.equal(summary.upserted, undefined)
  assert.ok(summary.dropped.some((d) => d.title === '93rd Annual Purdue Christmas Show' && d.why === 'far'))
})

test('a run upserts every row on dedupe_key with this run as last_seen_at, then sweeps each source', async () => {
  const { fetchImpl } = fakeFetch(bySource())
  const supabase = database()
  const summary = await runCampusEventsIngest({ client: supabase, fetchImpl, now: NOW, sleep: noSleep, log: quiet })
  const [upsert] = supabase.queriesOf('campus_events').filter((q) => operation(q.chain) === 'upsert')
  assert.ok(hasCall(upsert.chain, 'upsert', upsertedRows(supabase), { onConflict: 'dedupe_key' }))
  const rows = upsertedRows(supabase)
  assert.equal(rows.length, 17 + ALWAYS_ON_ROWS)
  assert.ok(rows.every((row) => row.last_seen_at === RUN_AT && !('classifier' in row)))
  assert.equal(summary.upserted, 17 + ALWAYS_ON_ROWS)
  assert.equal(summary.rows, undefined)

  const swept = sweeps(supabase)
  assert.equal(swept.length, 4)
  for (const [i, key] of ['purdue_events', 'iu_events', 'purdueme', 'iu_athletics'].entries()) {
    assert.ok(hasCall(swept[i].chain, 'delete', { count: 'exact' }))
    assert.ok(hasCall(swept[i].chain, 'eq', 'source_key', key))
    assert.ok(hasCall(swept[i].chain, 'lt', 'last_seen_at', RUN_AT))
  }
  assert.deepEqual(summary.sources.slice(0, 2).map((s) => s.swept), [2, 2])
})

test('with Engage on, BoilerLink and TheSpot join, the club directory names Indianapolis orgs, and the cross-post collapses', async () => {
  const { fetchImpl, calls } = fakeFetch(bySource())
  const clubs = [{ id: '398688', indianapolis: true }, { id: '398920', indianapolis: true }, { id: '420527', indianapolis: true }]
  const summary = await runCampusEventsIngest({ dryRun: true, engageEnabled: true, clubs, fetchImpl, now: NOW, sleep: noSleep, log: quiet })
  assert.deepEqual([...new Set(calls.map((c) => new URL(c.url).hostname))], [
    'events.purdue.edu', 'events.iu.edu', 'boilerlink.purdue.edu', 'purdueme.com', 'thespot.indianapolis.iu.edu', 'iuindyjags.com',
  ])
  assert.deepEqual(summary.sources.map((s) => s.enabled), [true, true, true, true, true, true])
  assert.deepEqual(summary.sources[2].keptBy, { place: 5, org: 3, near: 1 })
  assert.deepEqual(summary.collapsed, [
    HALLOWEEN_CRAWL,
    { kept: 'boilerlink:12728673', dropped: 'thespot:12728562', title: 'Weekly Badminton Club Hours', why: 'title' },
  ])
  assert.equal(summary.rows.length, 31 + ALWAYS_ON_ROWS)
})

test('with only BoilerLink named, TheSpot is never fetched', async () => {
  const { fetchImpl, calls } = fakeFetch(bySource())
  const summary = await runCampusEventsIngest({ dryRun: true, engageEnabled: ['boilerlink'], fetchImpl, now: NOW, sleep: noSleep, log: quiet })
  assert.deepEqual([...new Set(calls.map((c) => new URL(c.url).hostname))], ['events.purdue.edu', 'events.iu.edu', 'boilerlink.purdue.edu', 'purdueme.com', 'iuindyjags.com'])
  assert.deepEqual(summary.sources.map((s) => s.enabled), [true, true, true, true, false, true])
  assert.deepEqual(summary.collapsed, [HALLOWEEN_CRAWL])
})

test('a source that fails is reported and not swept; the rest of the run goes on', async () => {
  const { fetchImpl } = fakeFetch(bySource({ 'events.iu.edu': () => json({ message: 'down' }, 500) }))
  const supabase = database()
  const summary = await runCampusEventsIngest({ client: supabase, fetchImpl, now: NOW, sleep: noSleep, log: quiet })
  const iu = summary.sources.find((s) => s.key === 'iu_events')
  assert.equal(iu.ok, false)
  assert.equal(iu.complete, false)
  assert.match(iu.error, /iu_events responded 500/)
  assert.equal(iu.swept, undefined)
  assert.equal(summary.upserted, 9 + ALWAYS_ON_ROWS)
  assert.deepEqual(sweeps(supabase).map((q) => q.chain.find((c) => c.method === 'eq').args[1]), ['purdue_events', 'purdueme', 'iu_athletics'])
})

test('a source that answers no listings is not swept, so an empty answer cannot wipe it', async () => {
  const { fetchImpl } = fakeFetch(bySource({ 'events.purdue.edu': () => json({ events: [], page: { total: 1 } }) }))
  const supabase = database()
  const summary = await runCampusEventsIngest({ client: supabase, fetchImpl, now: NOW, sleep: noSleep, log: quiet })
  assert.equal(summary.sources[0].complete, true)
  assert.equal(summary.sources[0].listings, 0)
  assert.deepEqual(sweeps(supabase).map((q) => q.chain.find((c) => c.method === 'eq').args[1]), ['iu_events', 'purdueme', 'iu_athletics'])
})

test('a failed sweep is logged and left to the next run', async () => {
  const { fetchImpl } = fakeFetch(bySource())
  const errors = []
  const supabase = database({ sweep: () => ({ data: null, error: { message: 'Gateway Timeout' }, status: 504 }) })
  const log = { ...quiet, error: (...args) => errors.push(args.join(' ')) }
  const summary = await runCampusEventsIngest({ client: supabase, fetchImpl, now: NOW, sleep: noSleep, log })
  assert.equal(summary.ok, true)
  assert.equal(summary.upserted, 17 + ALWAYS_ON_ROWS)
  assert.match(summary.sources[0].sweepError, /campus_events sweep: Gateway Timeout \(HTTP 504\)/)
  assert.equal(errors.length, 4)
})

test('an upsert that fails transiently is retried once; a second failure, or a missing table, rejects', async () => {
  const { fetchImpl } = fakeFetch(bySource())
  let attempts = 0
  const flaky = database({ upsert: () => (++attempts === 1 ? { data: null, error: { message: 'Gateway Timeout' }, status: 504 } : { error: null }) })
  const summary = await runCampusEventsIngest({ client: flaky, fetchImpl, now: NOW, sleep: noSleep, log: quiet })
  assert.equal(attempts, 2)
  assert.equal(summary.upserted, 17 + ALWAYS_ON_ROWS)

  const down = database({ upsert: () => ({ data: null, error: { message: 'Gateway Timeout' }, status: 504 }) })
  await assert.rejects(runCampusEventsIngest({ client: down, fetchImpl, now: NOW, sleep: noSleep, log: quiet }), (error) => {
    assert.equal(error.name, 'SupabaseQueryError')
    assert.equal(error.status, 504)
    return true
  })
  assert.equal(sweeps(down).length, 0, 'no sweep after a failed write')

  const missing = database({
    upsert: () => ({ data: null, error: { code: 'PGRST205', message: "Could not find the table 'public.campus_events' in the schema cache" }, status: 404 }),
  })
  await assert.rejects(runCampusEventsIngest({ client: missing, fetchImpl, now: NOW, sleep: noSleep, log: quiet }), { code: 'PGRST205' })
  await assert.rejects(runCampusEventsIngest({ fetchImpl, now: NOW, sleep: noSleep, log: quiet }), /needs a client/)
})

// Issue #16: each row says which Engage organization listed it, and a run
// writes that on every row, so the first run after README step 48 fills the
// rows already stored. Until step 48 adds the column the run must still work.
test('a run writes organization_key on every row: the club on BoilerLink rows, null on the calendars', async () => {
  const { fetchImpl } = fakeFetch(bySource())
  const supabase = database()
  const summary = await runCampusEventsIngest({ client: supabase, engageEnabled: ['boilerlink'], fetchImpl, now: NOW, sleep: noSleep, log: quiet })
  const rows = upsertedRows(supabase)
  assert.ok(rows.every((row) => 'organization_key' in row))
  const keyed = rows.filter((row) => row.source_key === 'boilerlink')
  assert.equal(keyed.length, 9)
  assert.ok(keyed.every((row) => /^boilerlink:[1-9][0-9]*$/.test(row.organization_key)), keyed.map((row) => row.organization_key).join())
  assert.ok(keyed.some((row) => row.organization_key === 'boilerlink:383441')) // SHPE
  assert.ok(rows.filter((row) => row.source_key !== 'boilerlink').every((row) => row.organization_key === null))
  assert.equal(summary.organizationKeys, 'written')
})

test('before README step 48 the run writes its rows without organization_key, names the file once and says so', async (t) => {
  const logged = t.mock.method(console, 'error', () => {})
  const { fetchImpl } = fakeFetch(bySource())
  const missingColumn = {
    code: 'PGRST204',
    message: "Could not find the 'organization_key' column of 'campus_events' in the schema cache",
  }
  const attempts = []
  const supabase = database({
    upsert: (chain) => {
      const batch = chain.find((call) => call.method === 'upsert').args[0]
      const named = batch.some((row) => 'organization_key' in row)
      attempts.push(named)
      return named ? { data: null, error: missingColumn, status: 400 } : { error: null }
    },
  })
  const classify = async (rows) => rows.map((row, i) => (i === 0 ? { ...row, classifier: { model: 'jev-test' } } : row))
  const summary = await runCampusEventsIngest({ client: supabase, engageEnabled: ['boilerlink'], fetchImpl, now: NOW, sleep: noSleep, log: quiet, classify })
  // The first batch is tried once with the column, then every batch goes up without it.
  assert.deepEqual(attempts, [true, false, false])
  assert.equal(summary.ok, true)
  assert.equal(summary.upserted, 26 + ALWAYS_ON_ROWS)
  assert.equal(summary.organizationKeys, 'column_missing')
  assert.equal(sweeps(supabase).length, 5, 'the sweep still runs')
  assert.equal(logged.mock.callCount(), 1)
  assert.match(logged.mock.calls[0].arguments[0], /^\[club_follows\] schema missing: run db\/supabase-club-follows\.sql/)

  // Another missing column is not this one: the run fails as before.
  const other = database({ upsert: () => ({ data: null, error: { code: 'PGRST204', message: "Could not find the 'classifier' column of 'campus_events' in the schema cache" }, status: 400 }) })
  await assert.rejects(runCampusEventsIngest({ client: other, fetchImpl, now: NOW, sleep: noSleep, log: quiet }), { code: 'PGRST204' })
})

test('the classify hook sees the planned rows; rows it answered are written apart from rows it did not', async () => {
  const { fetchImpl } = fakeFetch(bySource())
  const supabase = database()
  const verdict = { model: 'jev-test', classified_at: RUN_AT }
  let seen = null
  const classify = async (rows) => {
    seen = rows
    return rows.map((row, i) => (i % 2 === 0 ? { ...row, free_food: true, classifier: verdict } : row))
  }
  await runCampusEventsIngest({ client: supabase, fetchImpl, now: NOW, sleep: noSleep, log: quiet, classify })
  assert.equal(seen.length, 17 + ALWAYS_ON_ROWS)
  const batches = supabase.queriesOf('campus_events').filter((q) => operation(q.chain) === 'upsert').map((q) => q.chain[0].args[0])
  assert.equal(batches.length, 2)
  assert.ok(batches[0].every((row) => !('classifier' in row)))
  assert.ok(batches[1].every((row) => row.classifier === verdict && row.free_food === true))
  assert.equal(batches[0].length + batches[1].length, 17 + ALWAYS_ON_ROWS)

  await assert.rejects(
    runCampusEventsIngest({ client: database(), fetchImpl, now: NOW, sleep: noSleep, log: quiet, classify: async () => undefined }),
    /classify must resolve with the rows/,
  )
})

test('the classify hook gets the database and the free food the sources state; its summary is reported, the totals recounted', async () => {
  const { fetchImpl } = fakeFetch(bySource())
  const supabase = database()
  let context = null
  const classify = async (rows, ctx) => {
    context = ctx
    return {
      rows: rows.map((row) => ({ ...row, free_food: true, classifier: { model: 'jev-test' } })),
      summary: { mode: 'on', reused: 0, asked: rows.length, answered: rows.length, failed: 0, deferred: 0 },
    }
  }
  const summary = await runCampusEventsIngest({ client: supabase, fetchImpl, now: NOW, sleep: noSleep, log: quiet, classify })
  assert.equal(context.client, supabase)
  assert.ok(context.sourceFreeFood instanceof Set)
  assert.deepEqual([...context.sourceFreeFood].sort(), ['iu_events:2440319', 'purdue_events:54231361791375'])
  assert.equal(summary.classify.mode, 'on')
  assert.equal(summary.classify.answered, 17 + ALWAYS_ON_ROWS)
  assert.equal(summary.totals.freeFood, 17 + ALWAYS_ON_ROWS) // what was written, not what the rules planned
  assert.equal(upsertedRows(supabase).filter((row) => row.free_food).length, 17 + ALWAYS_ON_ROWS)
})

test('a dry run never calls the classifier, which would read the database', async () => {
  const { fetchImpl } = fakeFetch(bySource())
  let called = false
  const classify = async (rows) => {
    called = true
    return rows
  }
  const summary = await runCampusEventsIngest({ dryRun: true, fetchImpl, now: NOW, sleep: noSleep, log: quiet, classify })
  assert.equal(called, false)
  assert.deepEqual(summary.classify, { skipped: 'dry run' })
  assert.ok(summary.rows.every((row) => !('classifier' in row)))
})

test('more rows than one batch holds go up in batches', async () => {
  const { fetchImpl } = fakeFetch(bySource())
  const supabase = database()
  const many = async (rows) =>
    Array.from({ length: UPSERT_BATCH_SIZE + 3 }, (_, i) => ({ ...rows[i % rows.length], dedupe_key: `test:${i}` }))
  const summary = await runCampusEventsIngest({ client: supabase, fetchImpl, now: NOW, sleep: noSleep, log: quiet, classify: many })
  const sizes = supabase.queriesOf('campus_events').filter((q) => operation(q.chain) === 'upsert').map((q) => q.chain[0].args[0].length)
  assert.deepEqual(sizes, [UPSERT_BATCH_SIZE, 3])
  assert.equal(summary.upserted, UPSERT_BATCH_SIZE + 3)
})

// ── Downtown: White River State Park, behind CAMPUS_EVENTS_DOWNTOWN (#30) ────

const PARK_URL = 'https://whiteriverstatepark.org/wp-json/tribe/events/v1/events'
const parkCalls = (calls) => calls.filter((c) => new URL(c.url).hostname === 'whiteriverstatepark.org')
const upsertBatches = (supabase) =>
  supabase.queriesOf('campus_events').filter((q) => operation(q.chain) === 'upsert').map((q) => q.chain.find((c) => c.method === 'upsert').args[0])
const sweptKeys = (supabase) => sweeps(supabase).map((q) => q.chain.find((c) => c.method === 'eq').args[1])
// Postgres refusing a downtown row before README step 49, as PostgREST hands it on.
const STEP_49_MISSING = {
  code: '23514',
  message: 'new row for relation "campus_events" violates check constraint "campus_events_venue_kind_check"',
  details: 'Failing row contains (...).',
  hint: null,
}

test("the park's list is one page with no query string, which its robots.txt disallows", () => {
  assert.equal(tribePageUrl(sourceByKey('wrsp_events')), PARK_URL)
  assert.equal(MAX_PAGES.tribe, 1)
})

test("the park's listings are kept from today on the campus calendar to 60 days out", async () => {
  const source = sourceByKey('wrsp_events')
  const kept = WRSP.events.filter((raw) => inTribeWindow(raw, source, WRSP_NOW))
  assert.equal(kept.length, 19)
  // Over before today (Thursday's Book Fair and Twilight Tales), or starting after
  // December 23 (Kwanzaa, New Year's Eve, MLK Day and next year's games and concerts).
  assert.deepEqual(
    WRSP.events.filter((raw) => !kept.includes(raw)).map((raw) => raw.id),
    [6886, 2847, 5989, 5993, 4865, 2981, 6946, 6933],
  )
  const at = (start, end) => inTribeWindow({ start_date: start, end_date: end }, source, WRSP_NOW)
  assert.equal(at('2026-10-01 00:00:00', '2026-10-24 23:59:59'), true) // on since the 1st, ends today
  assert.equal(at('2026-12-23 19:00:00', '2026-12-23 21:00:00'), true)
  assert.equal(at('2026-12-24 10:00:00', '2026-12-24 12:00:00'), false)
  assert.equal(at('TBA', null), true) // left to the plan, which skips it
  // Today is the campus date: 9:30 PM on the 24th is the 25th in UTC.
  const apocalypseNow = WRSP.events.find((raw) => raw.id === 6909) // all day on the 24th
  assert.equal(inTribeWindow(apocalypseNow, source, new Date('2026-10-25T01:30:00.000Z')), true)
  assert.equal(inTribeWindow(apocalypseNow, source, new Date('2026-10-25T05:00:00.000Z')), false)

  const { fetchImpl, calls } = fakeFetch(() => json(WRSP))
  const result = await fetchSourceListings(source, { fetchImpl, now: WRSP_NOW, sleep: noSleep, log: quiet })
  assert.deepEqual(calls.map((c) => c.url), [PARK_URL])
  assert.equal(calls[0].headers['user-agent'], 'BoilerIndy campus app (+https://www.boilerindy.app)')
  assert.deepEqual(result, { listings: kept, pages: 1, complete: true, error: null })
})

test("on 2026-11-30 the park's list had two pages; the first runs past the window, so its one request reads all of it", async () => {
  const source = sourceByKey('wrsp_events')
  assert.deepEqual(
    [WRSP_TWO_PAGES.total, WRSP_TWO_PAGES.total_pages, WRSP_TWO_PAGES.events.length, WRSP_TWO_PAGES.events.at(-1).start_date],
    [97, 2, 50, '2027-06-10 19:05:00'],
  )
  const { fetchImpl, calls } = fakeFetch(() => json(WRSP_TWO_PAGES))
  const result = await fetchSourceListings(source, { fetchImpl, now: WRSP_TWO_PAGES_NOW, sleep: noSleep, log: quiet })
  assert.deepEqual(calls.map((c) => c.url), [PARK_URL])
  assert.deepEqual([result.complete, result.error, result.pages], [true, null, 1])
  // Christmas at the Zoo on December 2 to the free admission day on January 18;
  // the window ends on January 29, and the next listing is the Indians' April 6 game.
  assert.deepEqual(result.listings.map((raw) => raw.id), [6818, 2950, 2983, 7074, 2794, 5865, 2993, 6819, 6916, 4548, 7154, 5989, 5993, 4865])
})

test('a park list longer than its page reads as incomplete when the page ends inside the window or is out of start order', async () => {
  const source = sourceByKey('wrsp_events')
  // The 2026-10-24 page in start order with a second page behind it: complete.
  const longer = fakeFetch(() => json({ ...WRSP, total: 97, total_pages: 2 }))
  const whole = await fetchSourceListings(source, { fetchImpl: longer.fetchImpl, now: WRSP_NOW, sleep: noSleep, log: quiet })
  assert.deepEqual([whole.complete, whole.error, whole.listings.length], [true, null, 19])

  // Its window's listings alone: page 2 may hold more of them, and would need
  // `?page=`, so the run writes these and does not sweep the source.
  const inWindow = WRSP.events.filter((raw) => inTribeWindow(raw, source, WRSP_NOW))
  const full = fakeFetch(() => json({ ...WRSP, events: inWindow, total: 97, total_pages: 2 }))
  const cut = await fetchSourceListings(source, { fetchImpl: full.fetchImpl, now: WRSP_NOW, sleep: noSleep, log: quiet })
  assert.equal(full.calls.length, 1)
  assert.deepEqual([cut.complete, cut.error, cut.listings.length], [false, 'wrsp_events has more than 1 page', 19])

  // A page out of start order says nothing about the next one.
  const reversed = fakeFetch(() => json({ ...WRSP, events: [...WRSP.events].reverse(), total: 97, total_pages: 2 }))
  const unordered = await fetchSourceListings(source, { fetchImpl: reversed.fetchImpl, now: WRSP_NOW, sleep: noSleep, log: quiet })
  assert.deepEqual([unordered.complete, unordered.error, unordered.listings.length], [false, 'wrsp_events has more than 1 page', 19])
})

test('tribePageRunsPastWindow needs a page in start order whose last listing starts after the window', () => {
  // From 17:30 on October 24 the park's 60 days end on December 23.
  const source = sourceByKey('wrsp_events')
  const page = (...starts) => starts.map((start, i) => ({ id: i + 1, start_date: start, end_date: start }))
  const pastWindow = (events) => tribePageRunsPastWindow(events, source, WRSP_NOW)
  assert.equal(pastWindow(page('2026-10-25 10:00:00', '2026-12-24 00:00:00')), true)
  // Late on the window's last day on the campus clock, already the 24th in UTC.
  assert.equal(pastWindow(page('2026-10-25 10:00:00', '2026-12-23 23:59:59')), false)
  assert.equal(pastWindow(page('2027-04-06 18:35:00', '2027-04-06 18:35:00')), true) // two at one time keep the order
  assert.equal(pastWindow(page('2027-01-05 10:00:00', '2026-12-01 10:00:00')), false) // out of order
  assert.equal(pastWindow(page('TBA', '2027-01-05 10:00:00')), false) // a start it cannot read
  assert.equal(pastWindow([]), false)
  assert.equal(pastWindow(undefined), false)
})

test('with CAMPUS_EVENTS_DOWNTOWN off the park is never fetched, and the run and its summary are what they were', async () => {
  const { fetchImpl, calls } = fakeFetch(bySource())
  const supabase = database()
  const summary = await runCampusEventsIngest({ client: supabase, fetchImpl, now: WRSP_NOW, sleep: noSleep, log: quiet })
  assert.deepEqual(parkCalls(calls), [])
  assert.deepEqual(summary.sources.map((s) => s.key), ['purdue_events', 'iu_events', 'boilerlink', 'purdueme', 'thespot', 'iu_athletics'])
  assert.deepEqual(upsertBatches(supabase).map((batch) => batch.length), [17 + ALWAYS_ON_ROWS])
  assert.equal(summary.upserted, 17 + ALWAYS_ON_ROWS)
  assert.deepEqual(sweptKeys(supabase), ['purdue_events', 'iu_events', 'purdueme', 'iu_athletics'])
  const dry = await runCampusEventsIngest({ dryRun: true, downtownEnabled: false, fetchImpl, now: WRSP_NOW, sleep: noSleep, log: quiet })
  assert.equal(dry.rows.length, 17 + ALWAYS_ON_ROWS)
  assert.ok(dry.rows.every((row) => row.source_key !== 'wrsp_events'))
})

test('the Central Library is read only with CAMPUS_EVENTS_LIBRARY on as well as CAMPUS_EVENTS_DOWNTOWN', async () => {
  const libraryCalls = (calls) => calls.filter((c) => new URL(c.url).hostname === 'attend.indypl.org')
  // Downtown on, library off (production's settings when this landed): the park alone.
  const parkOnly = fakeFetch(bySource())
  const park = await runCampusEventsIngest({ dryRun: true, downtownEnabled: true, fetchImpl: parkOnly.fetchImpl, now: WRSP_NOW, sleep: noSleep, log: quiet })
  assert.deepEqual(libraryCalls(parkOnly.calls), [])
  assert.equal(park.sources.at(-1).key, 'wrsp_events')
  assert.ok(park.rows.every((row) => row.source_key !== 'indypl_central'))
  // Library on without downtown: still nothing downtown.
  const noDowntown = fakeFetch(bySource())
  await runCampusEventsIngest({ dryRun: true, libraryEnabled: true, fetchImpl: noDowntown.fetchImpl, now: WRSP_NOW, sleep: noSleep, log: quiet })
  assert.deepEqual([...libraryCalls(noDowntown.calls), ...parkCalls(noDowntown.calls)], [])
  // Both on: one request for the file.
  const both = fakeFetch(bySource())
  const summary = await runCampusEventsIngest({ dryRun: true, downtownEnabled: true, libraryEnabled: true, fetchImpl: both.fetchImpl, now: WRSP_NOW, sleep: noSleep, log: quiet })
  assert.equal(libraryCalls(both.calls).length, 1)
  assert.equal(summary.sources.at(-1).rows, LIBRARY_ROWS)
})

test('with it on, a dry run reads the park once and plans its listings as downtown rows, with no database', async () => {
  const { fetchImpl, calls } = fakeFetch(bySource())
  const summary = await runCampusEventsIngest({ dryRun: true, downtownEnabled: true, libraryEnabled: true, fetchImpl, now: WRSP_NOW, sleep: noSleep, log: quiet })
  assert.deepEqual(parkCalls(calls).map((c) => c.url), [PARK_URL])
  assert.deepEqual(summary.sources.map((s) => s.key), ['purdue_events', 'iu_events', 'boilerlink', 'purdueme', 'thespot', 'iu_athletics', 'wrsp_events', 'indypl_central'])
  assert.deepEqual(summary.sources.find((s) => s.key === 'wrsp_events'), {
    key: 'wrsp_events', enabled: true, ok: true, complete: true, pages: 1, error: null,
    listings: 19, skipped: 0, keptBy: { place: 18, scope: 1 }, droppedBy: {}, merged: 0, rows: 19,
  })
  const park = summary.rows.filter((row) => row.source_key === 'wrsp_events')
  assert.equal(park.length, 19)
  assert.ok(park.every((row) => row.venue_kind === 'downtown' && row.free_food === false))
  // The library's events, placed by their coordinates 1.8 km out.
  const library = summary.rows.filter((row) => row.source_key === 'indypl_central')
  assert.equal(library.length, LIBRARY_ROWS)
  assert.ok(library.every((row) => row.venue_kind === 'downtown' && row.location === 'Central Library'))
  assert.equal(summary.rows.length, 17 + ALWAYS_ON_ROWS + 19 + LIBRARY_ROWS)
  assert.equal(summary.totals.venueKinds.downtown, 19 + LIBRARY_ROWS)
})

test('with it on and README step 49 run, one downtown row goes up first, then every row, and the park is swept', async () => {
  const { fetchImpl } = fakeFetch(bySource())
  const supabase = database()
  const warnings = []
  const log = { ...quiet, warn: (line) => warnings.push(line) }
  const summary = await runCampusEventsIngest({ client: supabase, downtownEnabled: true, libraryEnabled: true, fetchImpl, now: WRSP_NOW, sleep: noSleep, log })
  const batches = upsertBatches(supabase)
  assert.deepEqual(batches.map((batch) => batch.length), [1, 36 + ALWAYS_ON_ROWS + LIBRARY_ROWS])
  assert.deepEqual(batches[0].map((row) => [row.dedupe_key, row.venue_kind, row.last_seen_at]), [['wrsp_events:6909', 'downtown', WRSP_NOW.toISOString()]])
  assert.equal(batches[1].filter((row) => row.source_key === 'wrsp_events').length, 19)
  assert.equal(batches[1].filter((row) => row.source_key === 'indypl_central').length, LIBRARY_ROWS)
  assert.equal(summary.upserted, 36 + ALWAYS_ON_ROWS + LIBRARY_ROWS)
  assert.deepEqual(sweptKeys(supabase), ['purdue_events', 'iu_events', 'purdueme', 'iu_athletics', 'wrsp_events', 'indypl_central'])
  assert.equal(summary.sources.find((s) => s.key === 'wrsp_events').swept, 2)
  assert.deepEqual(warnings, [])
})

test('before README step 49 a run leaves the park out with one log line, and writes and sweeps the rest as before', async () => {
  const { fetchImpl } = fakeFetch(bySource())
  const supabase = database({
    upsert: (chain) => {
      const batch = chain.find((c) => c.method === 'upsert').args[0]
      return batch.some((row) => row.venue_kind === 'downtown') ? { data: null, error: STEP_49_MISSING, status: 400 } : { error: null }
    },
  })
  const warnings = []
  const log = { ...quiet, warn: (line) => warnings.push(line) }
  const summary = await runCampusEventsIngest({ client: supabase, downtownEnabled: true, libraryEnabled: true, fetchImpl, now: WRSP_NOW, sleep: noSleep, log })
  assert.equal(summary.ok, true)
  // The one row it tried alone, then the campus rows by themselves.
  const batches = upsertBatches(supabase)
  assert.deepEqual(batches.map((batch) => batch.length), [1, 17 + ALWAYS_ON_ROWS])
  assert.ok(batches[1].every((row) => row.source_key !== 'wrsp_events' && row.source_key !== 'indypl_central'))
  assert.equal(summary.upserted, 17 + ALWAYS_ON_ROWS)
  assert.equal(summary.totals.rows, 17 + ALWAYS_ON_ROWS)
  assert.equal(summary.totals.venueKinds.downtown, undefined)
  // Each downtown entry says why, and a source that was left out is not swept.
  const reason = "left out: campus_events does not allow venue_kind 'downtown' until db/supabase-campus-events-downtown.sql (README step 49) has run"
  for (const [key, rows] of [['wrsp_events', 19], ['indypl_central', LIBRARY_ROWS]]) {
    const entry = summary.sources.find((s) => s.key === key)
    assert.deepEqual([entry.ok, entry.schemaMissing, entry.rows, entry.swept, entry.error], [false, DOWNTOWN_SQL_FILE, rows, undefined, reason], key)
  }
  assert.deepEqual(sweptKeys(supabase), ['purdue_events', 'iu_events', 'purdueme', 'iu_athletics'])
  assert.deepEqual(warnings, [`[campus-events] wrsp_events, indypl_central ${reason}: run it in the Supabase SQL Editor.`])

  // Any other refusal of that first row fails the run, as a failed write always has.
  const otherCheck = { ...STEP_49_MISSING, message: 'new row for relation "campus_events" violates check constraint "campus_events_category_check"' }
  const refusing = database({ upsert: () => ({ data: null, error: otherCheck, status: 400 }) })
  await assert.rejects(runCampusEventsIngest({ client: refusing, downtownEnabled: true, fetchImpl, now: WRSP_NOW, sleep: noSleep, log: quiet }), { code: '23514' })
  assert.equal(sweeps(refusing).length, 0)
})

test('isDowntownCheckViolation names only the venue_kind CHECK', () => {
  assert.equal(isDowntownCheckViolation(STEP_49_MISSING), true)
  // As upsertRows rethrows it (queryError), with the query named and the status after.
  assert.equal(isDowntownCheckViolation({ code: '23514', message: `campus_events upsert: ${STEP_49_MISSING.message} (HTTP 400)` }), true)
  assert.equal(isDowntownCheckViolation({ ...STEP_49_MISSING, code: '23505' }), false)
  assert.equal(isDowntownCheckViolation({ code: '23514', message: 'violates check constraint "campus_events_category_check"' }), false)
  assert.equal(isDowntownCheckViolation({ code: '23514', message: 'violates check constraint "campus_events_venue_kind_check_old"' }), false)
  assert.equal(isDowntownCheckViolation(null), false)
})

// ── Campus Bord ─────────────────────────────────────────────────────────────

// A made-up answer in the board's shape, as checked live on 2026-12-04: seven
// listings over four days, one with times the board left unreadable and one in
// West Lafayette.
const CAMPUS_BORD = fixture('campus-events-campusbord.json')
// The one run a day in the board's hours: 18:41 UTC, 13:41 in Indianapolis.
const BORD_NOW = new Date('2026-12-04T18:41:00.000Z')
const BORD_URL = 'https://campusbord.com/api/event/get/0/100/0'
const bordCalls = (calls) => calls.filter((c) => new URL(c.url).hostname === 'campusbord.com')
const withBord = () => bySource({ 'campusbord.com': () => json(CAMPUS_BORD) })

test("Campus Bord's request is its page's own load-more call: approved events not over yet, a page of 100", () => {
  assert.equal(campusBordPageUrl(sourceByKey('campus_bord')), BORD_URL)
  assert.equal(campusBordPageUrl(sourceByKey('campus_bord'), 1), 'https://campusbord.com/api/event/get/0/100/100')
  // CAMPUS_BORD_KEY rides along as ?key=, the owner's way past their Cloudflare check.
  assert.equal(campusBordPageUrl(sourceByKey('campus_bord'), 0, 'k1/+'), `${BORD_URL}?key=k1%2F%2B`)
  assert.equal(campusBordPageUrl(sourceByKey('campus_bord'), 0, ''), BORD_URL)
})

test("Campus Bord's days and times are campus wall-clock text; an end at or before the start is the next day's", () => {
  const listings = campusBordListings(CAMPUS_BORD, BORD_NOW)
  assert.deepEqual(listings.map(({ title, start, end }) => [title, start, end]), [
    ['Finals Cocoa Break', '2026-12-04T20:00:00.000Z', '2026-12-04T22:00:00.000Z'],
    // 9:00 PM to 1:00 AM runs past midnight.
    ['Late Night Robot Build', '2026-12-05T02:00:00.000Z', '2026-12-05T06:00:00.000Z'],
    // A narrow no-break space before the AM, as a newer ICU writes it.
    ['Resume Review Drop-In', '2026-12-09T16:00:00.000Z', '2026-12-09T18:00:00.000Z'],
    ['Board Game Night', '2026-12-09T23:00:00.000Z', '2026-12-10T01:00:00.000Z'],
    ['Game Swap', null, null],
    // The board names the year only when it is not the current one.
    ['Welcome Back Mixer', '2027-01-12T22:00:00.000Z', '2027-01-13T00:00:00.000Z'],
    ['Engineering Exam Review', '2027-01-12T19:00:00.000Z', '2027-01-12T21:00:00.000Z'],
  ])
  assert.deepEqual(listings[1], {
    id: '5b0e8f3a-2c4d-4e6f-8a1b-3c5d7e9f1a2b',
    title: 'Late Night Robot Build',
    org: 'Example Robotics Club',
    location: 'SL 165',
    description: 'Bring a laptop; we will wire the drive train.',
    tags: ['Academic', 'Social', 'Purdue'],
    start: '2026-12-05T02:00:00.000Z',
    end: '2026-12-05T06:00:00.000Z',
  })
  // In summer the campus clock is four hours behind UTC; noon and half past midnight read right.
  const july = { success: true, events: { 'Jul 10': [{ id: 'x', title: 'Picnic', date: 'Jul 10', start: '12:00 PM', end: '12:30 AM' }] } }
  assert.deepEqual(
    campusBordListings(july, new Date('2026-07-01T18:41:00.000Z')).map(({ start, end }) => [start, end]),
    [['2026-07-10T16:00:00.000Z', '2026-07-11T04:30:00.000Z']],
  )
  assert.deepEqual(campusBordListings({ success: true, events: {} }, BORD_NOW), [])
  // Anything but the board's answer is no answer.
  for (const body of [null, {}, { success: false, events: {} }, { success: true }, { success: true, events: [] }]) {
    assert.equal(campusBordListings(body, BORD_NOW), null)
  }
})

test('Campus Bord is read with one POST; a full page reads as incomplete rather than costing a second request', async () => {
  const source = sourceByKey('campus_bord')
  const requests = []
  const answer = (body) => async (url, init) => {
    requests.push({ url: String(url), init })
    return json(body)
  }
  const read = await fetchSourceListings(source, { fetchImpl: answer(CAMPUS_BORD), now: BORD_NOW, sleep: noSleep, log: quiet })
  assert.deepEqual(requests.map(({ url, init }) => [url, init.method, init.headers.accept]), [[BORD_URL, 'POST', 'application/json']])
  // A browser's user agent, as the board's owner asked; every other source keeps ours.
  assert.match(requests[0].init.headers['user-agent'], /^Mozilla\/5\.0 .+ Chrome\/\d+/)
  assert.deepEqual([read.complete, read.error, read.pages, read.listings.length], [true, null, 1, 7])

  requests.length = 0
  const cocoa = CAMPUS_BORD.events['Dec 4'][0]
  const full = { success: true, events: { 'Dec 4': Array.from({ length: 100 }, (_, i) => ({ ...cocoa, id: `id-${i}` })) } }
  const cut = await fetchSourceListings(source, { fetchImpl: answer(full), now: BORD_NOW, sleep: noSleep, log: quiet })
  assert.equal(requests.length, 1)
  assert.deepEqual([cut.complete, cut.error], [false, 'campus_bord has more than 1 page'])

  // Every other source still asks with a GET.
  requests.length = 0
  await fetchSourceListings(sourceByKey('purdue_events'), { fetchImpl: answer(LOCALIST), now: NOW, sleep: noSleep, log: quiet })
  assert.deepEqual(requests.map(({ init }) => init.method), ['GET'])
})

test('Campus Bord is read only by a run that asks for it, whatever the hour: the router asks once a day', async () => {
  const asked = fakeFetch(withBord())
  const summary = await runCampusEventsIngest({ dryRun: true, campusBordEnabled: true, fetchImpl: asked.fetchImpl, now: BORD_NOW, sleep: noSleep, log: quiet })
  assert.deepEqual(bordCalls(asked.calls).map((c) => c.url), [BORD_URL])
  assert.deepEqual(summary.sources.at(-1), {
    key: 'campus_bord', enabled: true, ok: true, complete: true, pages: 1, error: null,
    listings: 7, skipped: 1, keptBy: { place: 3, scope: 2 }, droppedBy: { away: 1 }, merged: 0, rows: 5,
  })
  assert.equal(summary.rows.filter((row) => row.source_key === 'campus_bord').length, 5)

  // Not asked: never fetched, and not in the summary.
  const { fetchImpl, calls } = fakeFetch(withBord())
  const run = await runCampusEventsIngest({ dryRun: true, campusBordEnabled: false, fetchImpl, now: BORD_NOW, sleep: noSleep, log: quiet })
  assert.deepEqual(bordCalls(calls), [])
  assert.ok(run.sources.every((s) => s.key !== 'campus_bord'))

  // The hour is the router's to check (readCampusBord), not the ingest's.
  const night = fakeFetch(withBord())
  await runCampusEventsIngest({ dryRun: true, campusBordEnabled: true, fetchImpl: night.fetchImpl, now: new Date('2026-12-05T00:41:00.000Z'), sleep: noSleep, log: quiet })
  assert.deepEqual(bordCalls(night.calls).map((c) => c.url), [BORD_URL])
})

test("Campus Bord's answer relayed from a GitHub runner reads like a fetched one, and the run never fetches the board", async () => {
  const source = sourceByKey('campus_bord')
  const fetched = await fetchSourceListings(source, { fetchImpl: async () => json(CAMPUS_BORD), now: BORD_NOW, sleep: noSleep, log: quiet })
  assert.deepEqual(relayedCampusBordListings(CAMPUS_BORD, source, BORD_NOW), fetched)

  const cocoa = CAMPUS_BORD.events['Dec 4'][0]
  const full = { success: true, events: { 'Dec 4': Array.from({ length: 100 }, (_, i) => ({ ...cocoa, id: `id-${i}` })) } }
  const cut = relayedCampusBordListings(full, source, BORD_NOW)
  assert.deepEqual([cut.complete, cut.error, cut.listings.length], [false, 'campus_bord has more than 1 page', 100])
  // A challenge page, or anything else that is not the board's JSON.
  for (const body of [null, {}, { success: false }, '<!DOCTYPE html>']) {
    assert.deepEqual(relayedCampusBordListings(body, source, BORD_NOW), {
      listings: [], pages: 0, complete: false, error: 'campus_bord answered something other than its JSON on page 1',
    })
  }

  const relayed = fakeFetch(withBord())
  const summary = await runCampusEventsIngest({ dryRun: true, campusBordEnabled: true, campusBordBody: CAMPUS_BORD, fetchImpl: relayed.fetchImpl, now: BORD_NOW, sleep: noSleep, log: quiet })
  assert.deepEqual(bordCalls(relayed.calls), [])
  assert.equal(summary.sources.at(-1).rows, 5)
  assert.ok(relayed.calls.length > 0, 'the other sources are still fetched')

  // A relayed challenge page fails the source like a refused fetch, and fetches nothing either.
  const challenged = fakeFetch(withBord())
  const failed = await runCampusEventsIngest({ dryRun: true, campusBordEnabled: true, campusBordBody: null, fetchImpl: challenged.fetchImpl, now: BORD_NOW, sleep: noSleep, log: quiet })
  assert.deepEqual(bordCalls(challenged.calls), [])
  assert.deepEqual([failed.sources.at(-1).ok, failed.sources.at(-1).rows], [false, 0])
})

test('a real run that reads Campus Bord writes and sweeps its rows; the runs between, which never ask for it, leave them be', async () => {
  const supabase = database()
  await runCampusEventsIngest({ client: supabase, campusBordEnabled: true, fetchImpl: fakeFetch(withBord()).fetchImpl, now: BORD_NOW, sleep: noSleep, log: quiet })
  const rows = upsertedRows(supabase).filter((row) => row.source_key === 'campus_bord')
  assert.equal(rows.length, 5)
  assert.ok(rows.every((row) => row.last_seen_at === BORD_NOW.toISOString()))
  assert.ok(sweptKeys(supabase).includes('campus_bord'))

  const later = database()
  await runCampusEventsIngest({ client: later, fetchImpl: fakeFetch(withBord()).fetchImpl, now: new Date('2026-12-05T00:41:00.000Z'), sleep: noSleep, log: quiet })
  assert.ok(upsertedRows(later).every((row) => row.source_key !== 'campus_bord'))
  assert.ok(!sweptKeys(later).includes('campus_bord'))
})

test("Campus Bord's read time is 11:15 on the campus clock, once on every campus day of the year, the clock changes included", () => {
  assert.deepEqual(CAMPUS_BORD_READ_AT, { hour: 11, minute: 15 })
  const reads = []
  for (let t = nextCampusClockTime(Date.UTC(2026, 0, 1), CAMPUS_BORD_READ_AT); t < Date.UTC(2027, 0, 1); t = nextCampusClockTime(t, CAMPUS_BORD_READ_AT)) {
    reads.push(new Date(t))
  }
  const days = reads.map(campusYmd)
  assert.equal(days.length, 365)
  assert.equal(new Set(days).size, 365)
  // 16:15 UTC in winter, 15:15 in summer.
  assert.deepEqual([...new Set(reads.map((date) => date.toISOString().slice(11, 16)))].sort(), ['15:15', '16:15'])
  // The days the clocks change, 23 and 25 hours long.
  assert.equal(reads.find((date) => campusYmd(date) === '2026-03-08').toISOString(), '2026-03-08T15:15:00.000Z')
  assert.equal(reads.find((date) => campusYmd(date) === '2026-11-01').toISOString(), '2026-11-01T16:15:00.000Z')
  // On the read time itself the next is a day on, never now.
  const next = (iso) => new Date(nextCampusClockTime(Date.parse(iso), CAMPUS_BORD_READ_AT)).toISOString()
  assert.equal(next('2026-12-05T16:14:59.999Z'), '2026-12-05T16:15:00.000Z')
  assert.equal(next('2026-12-05T16:15:00.000Z'), '2026-12-06T16:15:00.000Z')
  // Late in the evening on the campus clock, already the next day in UTC.
  assert.equal(next('2026-12-06T03:00:00.000Z'), '2026-12-06T16:15:00.000Z')
})
