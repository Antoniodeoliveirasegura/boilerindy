import { describe, expect, it } from 'vitest'
import {
  activeSourceFilter,
  dateBlock,
  dayHeading,
  daysAway,
  eventSourceCounts,
  eventSourceOf,
  followedEventCount,
  hasEnded,
  isOngoing,
  isDowntownEvent,
  listedTime,
  listedToday,
  listingLink,
  matchesSourceFilter,
  runsFromEarlierDay,
  startClock,
  startDate,
  untilLabel,
} from './campusEvents'

// Issue #30: the shared campus events' link out, and the timing both pages
// give every row, so a listing that runs for days stays listed until it ends.
// Times are on the campus clock (October is EDT, UTC-4) and the answers hold
// in any browser zone: the suite runs in this machine's zone, and CI's is UTC.

const NOW = new Date('2026-10-14T15:00:00-04:00') // Wednesday 3:00 PM in Indianapolis
const campus = (day: number, hour: number, minute = 0) =>
  new Date(`2026-10-${String(day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00-04:00`).toISOString()
// ICU writes a narrow no-break space before AM and PM.
const plain = (text: string) => text.replace(/\s/g, ' ')

describe('listingLink', () => {
  it('links a shared row to its listing and names the host', () => {
    expect(listingLink({ shared: true, sourceUrl: 'https://events.iu.edu/event/yoga' })).toEqual({
      href: 'https://events.iu.edu/event/yoga',
      host: 'events.iu.edu',
    })
    expect(listingLink({ shared: true, sourceUrl: 'http://www.example.edu/e/1' })?.host).toBe('example.edu')
  })

  it('gives nothing for the student own rows, a missing link or anything but http(s)', () => {
    expect(listingLink({ sourceUrl: 'https://events.iu.edu/event/yoga' })).toBeNull()
    expect(listingLink({ shared: true, sourceUrl: null })).toBeNull()
    expect(listingLink({ shared: true, sourceUrl: 'javascript:alert(1)' })).toBeNull()
    expect(listingLink({ shared: true, sourceUrl: 'not a url' })).toBeNull()
  })
})

describe('timing by the end', () => {
  const later = { startTime: campus(14, 18), endTime: campus(14, 20) }
  const running = { startTime: campus(14, 14), endTime: campus(14, 16) }
  const over = { startTime: campus(14, 9), endTime: campus(14, 10) }
  const exhibit = { startTime: campus(1, 10), endTime: campus(31, 17) }
  const startedNoEnd = { startTime: campus(14, 14) }
  const allDayToday = { startTime: campus(14, 0), allDay: true }

  it('a row is over once its end has passed; with no end, at its start, or at the end of its day when all day', () => {
    expect(hasEnded(later, NOW)).toBe(false)
    expect(hasEnded(running, NOW)).toBe(false)
    expect(hasEnded(over, NOW)).toBe(true)
    expect(hasEnded(exhibit, NOW)).toBe(false)
    expect(hasEnded(startedNoEnd, NOW)).toBe(true)
    expect(hasEnded(allDayToday, NOW)).toBe(false)
    expect(hasEnded({ startTime: campus(13, 0), allDay: true }, NOW)).toBe(true)
  })

  it('ongoing means started and not over; from an earlier day only when it began before today', () => {
    expect([later, running, over, exhibit].map((item) => isOngoing(item, NOW))).toEqual([false, true, false, true])
    expect([later, running, over, exhibit].map((item) => runsFromEarlierDay(item, NOW))).toEqual([false, false, false, true])
  })

  it('lists a row at its start, or at now when it has been running since an earlier day', () => {
    expect(listedTime(running, NOW)).toBe(running.startTime)
    expect(listedTime(later, NOW)).toBe(later.startTime)
    expect(listedTime(exhibit, NOW)).toBe(NOW.toISOString())
  })

  it('says until when: a time today, a date later, and "ends today" for an end at midnight tonight', () => {
    expect(plain(untilLabel(running, NOW))).toBe('until 4:00 PM')
    expect(untilLabel(exhibit, NOW)).toBe('until Sat, Oct 31')
    expect(untilLabel({ startTime: campus(13, 0), endTime: campus(15, 0) }, NOW)).toBe('ends today')
    // A midnight end closes the day before it: Saturday's midnight closes Friday.
    expect(untilLabel({ startTime: campus(13, 0), endTime: campus(17, 0) }, NOW)).toBe('until Fri, Oct 16')
  })
})

// Read in the browser's zone, from Seoul (14 hours ahead in winter) the Purdue
// ME Forum, Monday 5:30 PM on campus, read Tuesday 7:30 AM, a 10 AM row read
// "All day" and an all-day row "2:00 PM".
describe('the campus clock', () => {
  const SUNDAY = new Date('2026-12-06T10:00:00-05:00') // Sunday 10:00 AM in Indianapolis (EST)
  const forum = { startTime: '2026-12-07T22:30:00.000Z' } // Monday 5:30 PM on campus
  const lecture = { startTime: '2026-12-07T15:00:00.000Z' } // Monday 10:00 AM on campus
  // An all-day row from a campus calendar starts at midnight in Indianapolis;
  // a student's date-only item is stored at 00:00 UTC, 7 PM the evening before.
  const campusAllDay = { startTime: '2026-12-09T05:00:00.000Z', allDay: true }
  const feedAllDay = { startTime: '2026-12-09T00:00:00.000Z', allDay: true }

  it('dates and times a row in Indianapolis', () => {
    expect(dayHeading(forum, SUNDAY)).toBe('Tomorrow')
    expect(startDate(forum)).toBe('Mon, Dec 7')
    expect(plain(startClock(forum))).toBe('5:30 PM')
    expect(dateBlock(forum, SUNDAY)).toEqual({ day: 'Mon', date: 7 })
    expect(daysAway(forum, SUNDAY)).toBe(1)
    expect(listedToday(forum, SUNDAY)).toBe(false)
    expect(plain(startClock(lecture))).toBe('10:00 AM')
    expect(dayHeading({ startTime: '2026-12-07T04:59:00.000Z' }, SUNDAY)).toBe('Today') // 11:59 PM Sunday
  })

  it('keeps an all-day row on its own date, all day, from a campus calendar or a student feed', () => {
    for (const row of [campusAllDay, feedAllDay]) {
      expect(startClock(row)).toBe('All day')
      expect(startDate(row)).toBe('Wed, Dec 9')
      expect(dayHeading(row, SUNDAY)).toBe('Wed, Dec 9')
      expect(listedTime(row, SUNDAY)).toBe(campusAllDay.startTime)
      expect(isOngoing(row, new Date('2026-12-08T20:00:00-05:00'))).toBe(false)
      expect(isOngoing(row, new Date('2026-12-09T00:00:00-05:00'))).toBe(true)
      expect(hasEnded(row, new Date('2026-12-09T23:59:00-05:00'))).toBe(false)
      expect(hasEnded(row, new Date('2026-12-10T00:00:01-05:00'))).toBe(true)
    }
    // A date-only end closes at its midnight on campus, not at 7 PM the evening before.
    const week = { startTime: '2026-12-07T00:00:00.000Z', endTime: '2026-12-12T00:00:00.000Z', allDay: true }
    expect(untilLabel(week, new Date('2026-12-09T12:00:00-05:00'))).toBe('until Fri, Dec 11')
    expect(hasEnded(week, new Date('2026-12-11T21:00:00-05:00'))).toBe(false)
  })

  it('holds midnight across the clock change: the 1st of November runs 25 hours', () => {
    const nov1 = { startTime: '2026-11-01T00:00:00.000Z', allDay: true }
    expect(isOngoing(nov1, new Date('2026-11-01T00:00:00-04:00'))).toBe(true)
    expect(hasEnded(nov1, new Date('2026-11-01T23:59:00-05:00'))).toBe(false)
    expect(hasEnded(nov1, new Date('2026-11-02T00:00:01-05:00'))).toBe(true)
    expect(dayHeading({ startTime: '2026-11-02T04:30:00.000Z' }, new Date('2026-11-01T12:00:00-05:00'))).toBe('Today') // 11:30 PM EST
  })
})

describe('the source pills', () => {
  const purdue = { shared: true, sourceKey: 'purdue_events' }
  const boilerlink = { shared: true, sourceKey: 'boilerlink' }
  const purdueme = { shared: true, sourceKey: 'purdueme' }
  const campusBord = { shared: true, sourceKey: 'campus_bord' }
  const iu = { shared: true, sourceKey: 'iu_events' }
  const thespot = { shared: true, sourceKey: 'thespot' }
  const jaguars = { shared: true, sourceKey: 'iu_athletics' }
  const park = { shared: true, sourceKey: 'wrsp_events' }
  const library = { shared: true, sourceKey: 'indypl_central' }
  const mine = {}

  it("sorts each row by school: Purdue's calendars, IU's, or the student's own", () => {
    expect([purdue, boilerlink, purdueme, campusBord, iu, thespot, jaguars, mine].map(eventSourceOf)).toEqual(['purdue', 'purdue', 'purdue', 'purdue', 'iu', 'iu', 'iu', 'mine'])
    expect(eventSourceOf({ shared: true, sourceKey: 'somewhere_else' })).toBeNull()
    expect(eventSourceOf({ shared: true })).toBeNull()
  })

  it('counts the sources present in a fixed order, and none while no row is shared', () => {
    expect(eventSourceCounts([mine, iu, purdue, thespot, mine, iu])).toEqual([
      { id: 'purdue', label: 'Purdue', count: 1 },
      { id: 'iu', label: 'IU', count: 3 },
      { id: 'mine', label: 'My calendar', count: 2 },
    ])
    expect(eventSourceCounts([iu, { shared: true, sourceKey: 'somewhere_else' }])).toEqual([{ id: 'iu', label: 'IU', count: 1 }])
    expect(eventSourceCounts([mine, mine])).toEqual([])
    expect(eventSourceCounts([])).toEqual([])
  })

  // Issue #30: White River State Park's rows are no school's; they get a
  // Downtown pill, after the schools and before the student's own calendar.
  it('gives the downtown rows their own pill, and a downtown row reads as downtown alone', () => {
    expect(eventSourceOf(park)).toBe('downtown')
    // The Central Library's rows share the park's pill.
    expect(eventSourceOf(library)).toBe('downtown')
    expect(eventSourceCounts([mine, park, iu, library, purdue])).toEqual([
      { id: 'purdue', label: 'Purdue', count: 1 },
      { id: 'iu', label: 'IU', count: 1 },
      { id: 'downtown', label: 'Downtown', count: 2 },
      { id: 'mine', label: 'My calendar', count: 1 },
    ])
    const counts = eventSourceCounts([purdue, park])
    expect(activeSourceFilter('downtown', counts)).toBe('downtown')
    expect(activeSourceFilter('downtown', eventSourceCounts([purdue, iu]))).toBe('all')
    expect(matchesSourceFilter(park, 'downtown')).toBe(true)
    expect(matchesSourceFilter(purdue, 'downtown')).toBe(false)
    expect(matchesSourceFilter(park, 'purdue')).toBe(false)
    expect([park, purdue, iu, mine, { sourceKey: 'wrsp_events' }].map(isDowntownEvent)).toEqual([true, false, false, false, false])
  })

  it('keeps a pick only while its source has rows and there is a second source to switch to', () => {
    const counts = eventSourceCounts([purdue, iu, mine])
    expect(activeSourceFilter('iu', counts)).toBe('iu')
    expect(activeSourceFilter('all', counts)).toBe('all')
    expect(activeSourceFilter('mine', eventSourceCounts([purdue, iu]))).toBe('all')
    expect(activeSourceFilter('iu', eventSourceCounts([iu]))).toBe('all')
  })

  it('matches a row against the pick; all matches every row, an unknown shared source included', () => {
    expect(matchesSourceFilter(iu, 'iu')).toBe(true)
    expect(matchesSourceFilter(thespot, 'iu')).toBe(true)
    expect(matchesSourceFilter(purdue, 'iu')).toBe(false)
    expect(matchesSourceFilter(mine, 'mine')).toBe(true)
    expect(matchesSourceFilter({ shared: true, sourceKey: 'somewhere_else' }, 'all')).toBe(true)
    expect(matchesSourceFilter({ shared: true, sourceKey: 'somewhere_else' }, 'purdue')).toBe(false)
  })
})

// Issue #16: "Clubs I follow", beside the source pills. The server marks each
// shared row of a student's read with `followed`, and leaves it out when it
// cannot say (signed out, or before README step 48).
describe('the Clubs I follow pill', () => {
  const followed = { shared: true, sourceKey: 'boilerlink', followed: true }
  const notFollowed = { shared: true, sourceKey: 'boilerlink', followed: false }
  const calendar = { shared: true, sourceKey: 'purdue_events', followed: false }
  const unmarked = { shared: true, sourceKey: 'boilerlink' }
  const mine = {}

  it('counts the followed clubs\' rows, and is not there when no shared row says', () => {
    expect(followedEventCount([followed, notFollowed, calendar, mine, followed])).toBe(2)
    expect(followedEventCount([notFollowed, calendar, mine])).toBe(0)
    expect(followedEventCount([unmarked, mine])).toBeNull()
    expect(followedEventCount([mine, { followed: true }])).toBeNull()
    expect(followedEventCount([])).toBeNull()
  })

  it('stays picked while its pill shows, even with none to list, and reads as all once it is gone', () => {
    const counts = eventSourceCounts([followed, calendar, mine])
    expect(activeSourceFilter('following', counts, 2)).toBe('following')
    expect(activeSourceFilter('following', counts, 0)).toBe('following')
    expect(activeSourceFilter('following', [], 0)).toBe('following')
    expect(activeSourceFilter('following', counts, null)).toBe('all')
    expect(activeSourceFilter('following', counts)).toBe('all')
    // The source pills keep their own rule.
    expect(activeSourceFilter('purdue', counts, 2)).toBe('purdue')
  })

  it('lists only the shared rows of followed clubs', () => {
    expect([followed, notFollowed, calendar, unmarked, mine].map((item) => matchesSourceFilter(item, 'following'))).toEqual([
      true, false, false, false, false,
    ])
    // A student's own row never matches, whatever it carries.
    expect(matchesSourceFilter({ followed: true }, 'following')).toBe(false)
  })
})
