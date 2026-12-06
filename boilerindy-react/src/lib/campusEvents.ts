// The shared campus events on the Events and Free Food pages (issue #30): the
// rows GET /api/me/calendar?shared=1 adds while the server's feed is on. They
// come from public campus calendars, not the student's own feed, so a page
// says where each one came from and links out to its listing.
//
// Campus listings can run for days (a gallery exhibit, a week-long fair), so
// both pages time every row by its end: a row is listed until it is over, and
// one still running from an earlier day is listed under today instead of
// under a date already gone.
//
// Days and times are read on the campus clock, as on the app (its
// src/lib/campus-date.ts), so an event at 5:30 PM in Indianapolis reads
// 5:30 PM on its own day in any browser. Read in the browser's zone, from
// Seoul (14 hours ahead) every row from 10 AM on moved to the next day, a
// 10 AM row read "All day" and an all-day row "2:00 PM".

/**
 * What the two pages read off a calendar row for its timing and its source.
 * `organizationKey` is the club that listed a shared row (issue #16), and
 * `followed` says whether the student follows that club; the server leaves
 * `followed` out when it could not read the student's follows.
 */
export type CampusEventFields = {
  startTime: string
  endTime?: string | null
  allDay?: boolean
  shared?: boolean
  sourceKey?: string
  sourceLabel?: string
  sourceUrl?: string | null
  organizationKey?: string | null
  followed?: boolean
}

type Timed = Pick<CampusEventFields, 'startTime' | 'endTime' | 'allDay'>

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS
const CAMPUS_TIME_ZONE = 'America/Indiana/Indianapolis'
const CAMPUS_DATE = new Intl.DateTimeFormat('en-US', { timeZone: CAMPUS_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' })
const CAMPUS_CLOCK = new Intl.DateTimeFormat('en-US', { timeZone: CAMPUS_TIME_ZONE, hour: 'numeric', minute: '2-digit' })
// A campus day is printed at its noon UTC, which no zone moves off the date.
const DAY_NAME = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' })
const WEEKDAY = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short' })

/** The listing a shared row links out to, and the host the link names; null without an http(s) link. */
export function listingLink(item: Pick<CampusEventFields, 'shared' | 'sourceUrl'>): { href: string; host: string } | null {
  if (!item.shared || !item.sourceUrl) return null
  try {
    const url = new URL(item.sourceUrl)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
    return { href: url.toString(), host: url.hostname.replace(/^www\./, '') }
  } catch {
    return null
  }
}

// ── The campus clock ────────────────────────────────────────────────────────

/** `YYYY-MM-DD` of an instant in Indianapolis. */
function campusDay(at: number | Date): string {
  const part = Object.fromEntries(CAMPUS_DATE.formatToParts(at).map(({ type, value }) => [type, value]))
  return `${part.year}-${part.month}-${part.day}`
}

// Midnight in Indianapolis on a campus day: 04:00 UTC under daylight saving
// time and 05:00 UTC outside it (the clocks change at 2 AM, never at midnight).
function campusMidnight(day: string): number {
  const daylight = Date.parse(`${day}T04:00:00Z`)
  return campusDay(daylight) === day ? daylight : daylight + HOUR_MS
}

function isCampusMidnight(ms: number): boolean {
  return ms === campusMidnight(campusDay(ms))
}

function nextDay(day: string): string {
  return new Date(Date.parse(`${day}T12:00:00Z`) + DAY_MS).toISOString().slice(0, 10)
}

function dayName(day: string): string {
  return DAY_NAME.format(Date.parse(`${day}T12:00:00Z`))
}

// The day a date-only time names. The sync stores a student's date-only item
// at 00:00 UTC of its date (the server runs in UTC); a campus calendar's
// all-day row starts at midnight in Indianapolis.
function dateOf(ms: number): string {
  return ms % DAY_MS === 0 ? new Date(ms).toISOString().slice(0, 10) : campusDay(ms)
}

// The campus day a row starts on, and when: an all-day row at its midnight.
function startDay(item: Timed): string {
  const start = Date.parse(item.startTime)
  return item.allDay ? dateOf(start) : campusDay(start)
}

function startMs(item: Timed): number {
  return item.allDay ? campusMidnight(startDay(item)) : Date.parse(item.startTime)
}

// Its end; an all-day row with no end runs to the end of its day, as on the
// server and on Home, and a date-only end closes at that date's midnight; any
// other row ends when it starts.
function endMs(item: Timed): number {
  if (!item.endTime) return item.allDay ? campusMidnight(nextDay(startDay(item))) : startMs(item)
  const end = Date.parse(item.endTime)
  return item.allDay && end % DAY_MS === 0 ? campusMidnight(dateOf(end)) : end
}

/** Over: past its end. */
export function hasEnded(item: Timed, now: Date = new Date()): boolean {
  return endMs(item) < now.getTime()
}

/** Started and not over yet. */
export function isOngoing(item: Timed, now: Date = new Date()): boolean {
  return startMs(item) <= now.getTime() && !hasEnded(item, now)
}

/** Started on an earlier campus day and still running. */
export function runsFromEarlierDay(item: Timed, now: Date = new Date()): boolean {
  return isOngoing(item, now) && startDay(item) < campusDay(now)
}

/** The instant a row is listed and sorted at: its start, or now for one still running from an earlier day. */
export function listedTime(item: Timed, now: Date = new Date()): string {
  return runsFromEarlierDay(item, now) ? now.toISOString() : new Date(startMs(item)).toISOString()
}

// The campus day a row is listed under.
function listedDay(item: Timed, now: Date): string {
  return runsFromEarlierDay(item, now) ? campusDay(now) : startDay(item)
}

/** The day a row is listed under: "Today", "Tomorrow" or "Mon, Dec 7". */
export function dayHeading(item: Timed, now: Date = new Date()): string {
  const day = listedDay(item, now)
  const today = campusDay(now)
  if (day === today) return 'Today'
  return day === nextDay(today) ? 'Tomorrow' : dayName(day)
}

/** Listed under today. */
export function listedToday(item: Timed, now: Date = new Date()): boolean {
  return listedDay(item, now) === campusDay(now)
}

/** The row's date block: the short weekday over the day of the month it is listed under. */
export function dateBlock(item: Timed, now: Date = new Date()): { day: string; date: number } {
  const day = listedDay(item, now)
  return { day: WEEKDAY.format(Date.parse(`${day}T12:00:00Z`)), date: Number(day.slice(8)) }
}

/** The day a row starts, spelled out: "Mon, Dec 7". */
export function startDate(item: Timed): string {
  return dayName(startDay(item))
}

/** Its start on the campus clock, "5:30 PM", or "All day" for an all-day row or one starting at midnight. */
export function startClock(item: Timed): string {
  const start = startMs(item)
  return item.allDay || isCampusMidnight(start) ? 'All day' : CAMPUS_CLOCK.format(start)
}

/** Campus days from today to the day a row starts: 0 today, 1 tomorrow. */
export function daysAway(item: Timed, now: Date = new Date()): number {
  return Math.round((Date.parse(startDay(item)) - Date.parse(campusDay(now))) / DAY_MS)
}

/**
 * "until 5:00 PM" when a row ends later today, "until Fri, Nov 14" when it
 * ends on a later day, and "ends today" at midnight tonight: an end at
 * midnight closes the day before, as on Home.
 */
export function untilLabel(item: Timed, now: Date = new Date()): string {
  const end = endMs(item)
  const endsAtMidnight = isCampusMidnight(end)
  const lastDay = campusDay(endsAtMidnight ? end - 1 : end)
  if (lastDay === campusDay(now)) return endsAtMidnight ? 'ends today' : `until ${CAMPUS_CLOCK.format(end)}`
  return `until ${dayName(lastDay)}`
}

// ── Where a row came from: the source pills ─────────────────────────────────

/** A row's school on the source pills of Events and Free Food; `mine` is the student's own calendar. */
export type EventSource = 'purdue' | 'iu' | 'downtown' | 'mine'
/** A source pill, or `following`: the "Clubs I follow" pill beside them (issue #16). */
export type SourceFilter = 'all' | EventSource | 'following'
export type EventSourceCount = { id: EventSource; label: string; count: number }

// The shared rows' sourceKey (SOURCES in src/sharedEvents.mjs) by school:
// Purdue's calendar, BoilerLink and PurdueME are Purdue's; IU's calendar,
// TheSpot and the Jaguars' home games IU's. White River State Park's calendar
// and the Central Library's are no school's: their rows are downtown (issue
// #30), with a pill of their own so a museum night never reads as a campus
// event. Campus Bord, a student-run board, lists Purdue's clubs so far.
// shortcut: a Campus Bord listing tagged IU would still read as Purdue's, map
// it by its tag once the board carries IU's events.
const SCHOOL_BY_SOURCE_KEY: Record<string, EventSource> = {
  purdue_events: 'purdue',
  boilerlink: 'purdue',
  purdueme: 'purdue',
  campus_bord: 'purdue',
  iu_events: 'iu',
  thespot: 'iu',
  iu_athletics: 'iu',
  wrsp_events: 'downtown',
  indypl_central: 'downtown',
}
const EVENT_SOURCE_ORDER: EventSource[] = ['purdue', 'iu', 'downtown', 'mine']
export const EVENT_SOURCE_LABEL: Record<EventSource, string> = { purdue: 'Purdue', iu: 'IU', downtown: 'Downtown', mine: 'My calendar' }

type Sourced = Pick<CampusEventFields, 'shared' | 'sourceKey' | 'followed'>

/** The row's school; null for a shared row from a source not listed above, which only "All sources" shows. */
export function eventSourceOf(item: Sourced): EventSource | null {
  if (!item.shared) return 'mine'
  return SCHOOL_BY_SOURCE_KEY[item.sourceKey ?? ''] ?? null
}

/** A shared row from a downtown source: the server lists it as a campus_event, but it is not one. */
export function isDowntownEvent(item: Sourced): boolean {
  return eventSourceOf(item) === 'downtown'
}

/** A pill per source the rows come from, in a fixed order; none while no row is shared. */
export function eventSourceCounts(items: Sourced[]): EventSourceCount[] {
  if (!items.some((item) => item.shared)) return []
  const counts = new Map<EventSource, number>()
  for (const item of items) {
    const source = eventSourceOf(item)
    if (source) counts.set(source, (counts.get(source) ?? 0) + 1)
  }
  return EVENT_SOURCE_ORDER.filter((id) => counts.has(id)).map((id) => ({ id, label: EVENT_SOURCE_LABEL[id], count: counts.get(id) ?? 0 }))
}

/**
 * How many rows the "Clubs I follow" pill counts: the shared rows of clubs the
 * student follows. Null, and no pill, when no shared row says either way: the
 * signed-out read, a server before README step 48, or no shared rows at all.
 */
export function followedEventCount(items: Sourced[]): number | null {
  if (!items.some((item) => item.shared && typeof item.followed === 'boolean')) return null
  return items.filter((item) => item.shared && item.followed === true).length
}

/**
 * The filter in force. The source pills show only for two sources or more, so
 * a pick whose source has no rows left, or a single source, reads as all: the
 * page never strands on an empty list with no pill to undo it. "Clubs I
 * follow" stays picked while its pill shows (`followedCount` is a number),
 * even with nothing to list: its empty state says where to follow clubs.
 */
export function activeSourceFilter(filter: SourceFilter, counts: EventSourceCount[], followedCount: number | null = null): SourceFilter {
  if (filter === 'following') return followedCount === null ? 'all' : 'following'
  return filter !== 'all' && counts.length > 1 && counts.some((source) => source.id === filter) ? filter : 'all'
}

export function matchesSourceFilter(item: Sourced, filter: SourceFilter): boolean {
  if (filter === 'following') return Boolean(item.shared && item.followed === true)
  return filter === 'all' || eventSourceOf(item) === filter
}
