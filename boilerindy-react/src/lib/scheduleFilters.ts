/**
 * Filters calendar/class rows that duplicate real lectures (Zoom/Teams shells,
 * generic "Online Meeting") or exam-only rows. Used on Home and Class Schedule.
 * Migrated to TypeScript (issue #20).
 */

import { campusHm, campusWeekday } from './campusClock'

export type CalendarItem = {
  title?: string
  description?: string
  location?: string
  startTime?: string
  endTime?: string | null
}

export function isLikelyExamItem(item: CalendarItem | null | undefined): boolean {
  if (item == null || typeof item !== 'object') return false
  // Title only. Searching the description too dropped entire courses whose iCal
  // blurb merely mentioned a final, taking every lecture in the series with it.
  // A row that exists only to hold an exam says so in its title.
  return /\b(midterm|final|exam|quiz|test)\b/.test((item.title || '').toLowerCase())
}

export function isOnlineMeetingNoise(item: CalendarItem | null | undefined): boolean {
  if (item == null || typeof item !== 'object') return false
  const title = (item.title || '').trim().toLowerCase()
  const haystack = `${title} ${item.description || ''} ${item.location || ''}`.toLowerCase()
  if (/\b(zoom|teams meeting|webex|microsoft teams|google meet)\b/.test(haystack)) return true
  // A bare "Online" row is a shell; "CS 25000 Online Lecture" is a real class.
  // Matching \bonline\b anywhere in the title hid every online section a student
  // had, which for a fully online term is the entire schedule.
  if (title === 'online') return true
  if (/\b(synchronous online|online meeting|online session)\b/.test(haystack)) return true
  return false
}

export function shouldExcludeFromSchedule(item: CalendarItem | null | undefined): boolean {
  if (item == null || typeof item !== 'object') return true
  return isLikelyExamItem(item) || isOnlineMeetingNoise(item)
}

export function isLikelyClassMeeting(item: CalendarItem | null | undefined): boolean {
  if (item == null || typeof item !== 'object') return false
  if (shouldExcludeFromSchedule(item)) return false
  const haystack = `${item.description || ''} ${item.title || ''}`.toLowerCase()
  return /\b(lecture|laboratory|lab|recitation|discussion|seminar|studio|practicum|clinic|workshop)\b/.test(
    haystack,
  )
}

function getRecurringClassItems(items: CalendarItem[] | null | undefined): CalendarItem[] {
  const patterns = new Map<string, CalendarItem[]>()

  for (const item of items || []) {
    if (shouldExcludeFromSchedule(item)) continue
    // On the campus clock, so a section stays one pattern across a clock change.
    const start = item.startTime ?? ''
    const key = [
      item.title || '',
      item.description || '',
      item.location || '',
      campusWeekday(start),
      campusHm(start),
      item.endTime ? campusHm(item.endTime) : '',
    ].join('|')

    const group = patterns.get(key) || []
    group.push(item)
    patterns.set(key, group)
  }

  const recurringItems = [...patterns.values()].filter((group) => group.length > 1).flat()

  if (recurringItems.length) {
    return recurringItems
  }

  return (items || []).filter((item) => !shouldExcludeFromSchedule(item))
}

export function getHomeClassItems(items: CalendarItem[] | null | undefined): CalendarItem[] {
  const meetingTypeItems = (items || []).filter((item) => isLikelyClassMeeting(item))
  if (meetingTypeItems.length) {
    return meetingTypeItems
  }

  const recurringItems = getRecurringClassItems(items)
  if (recurringItems.length) {
    return recurringItems
  }

  const clean = (items || []).filter((item) => item != null && !shouldExcludeFromSchedule(item))
  const safeRaw = (items || []).filter((item) => item != null && typeof item === 'object')
  return clean.length ? clean : safeRaw
}

/** Class Schedule page: drop noise rows; keep all other meetings (not the stricter Home heuristic). */
export function filterClassItemsForSchedulePage(
  items: Array<CalendarItem | null> | null | undefined,
): CalendarItem[] {
  const present = (items || []).filter((item): item is CalendarItem => item != null)
  const kept = present.filter((item) => !shouldExcludeFromSchedule(item))
  // Never let classification empty a schedule that has data. Showing a Zoom shell
  // beats telling a student with 34 imported meetings that they have no classes.
  // getHomeClassItems already falls back this way; this page did not, so one
  // over-broad predicate could blank the whole page.
  return kept.length ? kept : present
}
