// Class days and times on the campus clock: Indianapolis, whatever zone the
// browser is in. A meeting is stored as an instant; read in the browser's zone,
// from Seoul (14 hours ahead in winter, 13 in summer) a 8:30 AM lecture read
// 10:30 PM, and each section split into two rows at the 2027-03-14 clock
// change, when its Seoul hour moved by one. Events read the same clock
// (lib/campusEvents.ts), as the app does (its src/lib/campus-date.ts).

import { zonedTimeMs } from '../../../src/campusTime.mjs'
import { CAMPUS_TIME_ZONE } from '../../../src/diningMeals.mjs'

type Instant = string | number | Date

const PARTS = new Intl.DateTimeFormat('en-US', {
  timeZone: CAMPUS_TIME_ZONE,
  hourCycle: 'h23',
  weekday: 'long',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
})
const CLOCK = new Intl.DateTimeFormat('en-US', { timeZone: CAMPUS_TIME_ZONE, hour: 'numeric', minute: '2-digit' })
const LONG_DAY = new Intl.DateTimeFormat('en-US', { timeZone: CAMPUS_TIME_ZONE, weekday: 'long', month: 'long', day: 'numeric' })
const SHORT_DAY = new Intl.DateTimeFormat('en-US', { timeZone: CAMPUS_TIME_ZONE, weekday: 'short', month: 'short', day: 'numeric' })

const pad2 = (n: number) => String(n).padStart(2, '0')
const valid = (date: Date) => Number.isFinite(date.getTime())

/** The campus date (`YYYY-MM-DD`), English weekday and wall-clock time of an instant; empty and NaN when it is invalid. */
export function campusParts(at: Instant): { day: string; weekday: string; hour: number; minute: number } {
  const date = new Date(at)
  if (!valid(date)) return { day: '', weekday: '', hour: NaN, minute: NaN }
  const part = Object.fromEntries(PARTS.formatToParts(date).map(({ type, value }) => [type, value]))
  return { day: `${part.year}-${part.month}-${part.day}`, weekday: part.weekday, hour: Number(part.hour), minute: Number(part.minute) }
}

export const campusDay = (at: Instant): string => campusParts(at).day

/** "Monday": English on purpose, since the schedule's day lists are English. */
export const campusWeekday = (at: Instant): string => campusParts(at).weekday

export function campusMinuteOfDay(at: Instant): number {
  const { hour, minute } = campusParts(at)
  return hour * 60 + minute
}

/** "HH:mm", 24-hour. */
export function campusHm(at: Instant): string {
  const { hour, minute } = campusParts(at)
  return `${pad2(hour)}:${pad2(minute)}`
}

/** "9:30 AM"; empty when the instant is invalid. */
export function formatCampusClock(at: Instant): string {
  const date = new Date(at)
  return valid(date) ? CLOCK.format(date) : ''
}

/** "Monday, December 14" for the campus date `day` (`YYYY-MM-DD`). */
export const formatCampusDay = (day: string): string => LONG_DAY.format(new Date(campusTimeOn(day, '12:00')))

/** "Mon, Mar 15": the campus date of an instant; empty when it is invalid. */
export function formatCampusShortDay(at: Instant): string {
  const date = new Date(at)
  return valid(date) ? SHORT_DAY.format(date) : ''
}

/** `YYYY-MM-DD` `days` calendar days after `day`. */
export function addCampusDays(day: string, days: number): string {
  return new Date(Date.parse(`${day}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10)
}

/** The instant (ISO) at the campus time "HH:mm" on the campus date `day`, on the right side of a clock change. */
export function campusTimeOn(day: string, hm: string): string {
  const [h, m] = hm.split(':').map(Number)
  return new Date(zonedTimeMs(day, h * 60 + m)).toISOString()
}

/** The campus date of `weekday` in the Monday-first campus week that holds `now`. */
export function campusDayInWeek(now: Instant, weekday: string): string {
  const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']
  const today = campusParts(now)
  return addCampusDays(today.day, days.indexOf(weekday) - days.indexOf(today.weekday))
}
