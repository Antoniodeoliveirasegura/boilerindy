import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import {
  addCampusDays,
  campusDay,
  campusDayInWeek,
  campusHm,
  campusMinuteOfDay,
  campusParts,
  campusTimeOn,
  campusWeekday,
  formatCampusClock,
  formatCampusDay,
  formatCampusShortDay,
} from './campusClock'

// The browser is in Seoul (UTC+9, no daylight saving), as the owner's was when
// every class read at its Seoul hour. Indianapolis moves to daylight saving
// time on 2027-03-14, so the same 8:30 AM lecture is 13:30 UTC the Monday
// before and 12:30 UTC the Monday after. vi.stubEnv writes process.env.TZ,
// which Node applies to Date at once, and is undone after every test.
const BEFORE_SWITCH = '2027-03-08T13:30:00.000Z' // Monday 8:30 AM EST, 10:30 PM in Seoul
const AFTER_SWITCH = '2027-03-15T12:30:00.000Z' // Monday 8:30 AM EDT, 9:30 PM in Seoul

beforeEach(() => {
  vi.stubEnv('TZ', 'Asia/Seoul')
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('campus clock in a Seoul browser', () => {
  test('runs on UTC+9, where the browser reads the two lectures an hour apart', () => {
    expect(new Date(BEFORE_SWITCH).getHours()).toBe(22)
    expect(new Date(AFTER_SWITCH).getHours()).toBe(21)
  })

  test('reads both lectures at 8:30 AM on Monday, either side of the clock change', () => {
    for (const at of [BEFORE_SWITCH, AFTER_SWITCH]) {
      expect(campusHm(at)).toBe('08:30')
      expect(formatCampusClock(at)).toBe('8:30 AM')
      expect(campusWeekday(at)).toBe('Monday')
      expect(campusMinuteOfDay(at)).toBe(8 * 60 + 30)
    }
    expect(campusDay(BEFORE_SWITCH)).toBe('2027-03-08')
    expect(campusDay(AFTER_SWITCH)).toBe('2027-03-15')
  })

  test('keeps the campus date where Seoul has already moved to the next day', () => {
    // 9:30 PM on Monday in Indianapolis is Tuesday morning in Seoul.
    expect(campusParts('2027-03-16T01:30:00.000Z')).toEqual({ day: '2027-03-15', weekday: 'Monday', hour: 21, minute: 30 })
  })

  test('turns a campus time on a campus date into its instant, on each side of the change', () => {
    expect(campusTimeOn('2027-03-08', '08:30')).toBe(BEFORE_SWITCH)
    expect(campusTimeOn('2027-03-15', '08:30')).toBe(AFTER_SWITCH)
    // The change day itself: 1:30 AM is still EST, 3:30 AM already EDT.
    expect(campusTimeOn('2027-03-14', '01:30')).toBe('2027-03-14T06:30:00.000Z')
    expect(campusTimeOn('2027-03-14', '03:30')).toBe('2027-03-14T07:30:00.000Z')
  })

  test('finds a weekday in the campus week, Monday first', () => {
    // Sunday 2027-03-14 at 11 PM in Indianapolis is Monday in Seoul; the campus week is still March 8 to 14.
    const sundayNight = '2027-03-15T03:00:00.000Z'
    expect(campusDayInWeek(sundayNight, 'Monday')).toBe('2027-03-08')
    expect(campusDayInWeek(sundayNight, 'Friday')).toBe('2027-03-12')
    expect(addCampusDays('2027-03-12', 3)).toBe('2027-03-15')
  })

  test('names a campus date, the change day included', () => {
    expect(formatCampusDay('2027-03-14')).toBe('Sunday, March 14')
    expect(formatCampusDay('2027-03-15')).toBe('Monday, March 15')
    // 11:59 PM on Monday in Indianapolis, already Tuesday afternoon in Seoul.
    expect(formatCampusShortDay('2027-03-16T03:59:00.000Z')).toBe('Mon, Mar 15')
  })

  test('answers empty for an invalid instant instead of throwing', () => {
    expect(campusParts('not-a-date').day).toBe('')
    expect(formatCampusClock('')).toBe('')
    expect(formatCampusShortDay('')).toBe('')
  })
})
