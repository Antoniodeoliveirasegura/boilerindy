import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import Home from './Home'
import { addCampusDays, campusDay, campusTimeOn, campusWeekday } from '../lib/campusClock'

// Issue #371: with nothing connected, Home still asked the assistant for a
// Week ahead digest, and the model filled the empty context with invented
// classes. Without a calendar source (linked or added by hand) the card now
// shows an empty state and never calls /api/assistant.

// A failed layout fetch keeps the default dashboard, which has the Week ahead card.
// Classes, the calendar and the task list come back empty unless a test fills
// them; `calendar.down` fails every calendar read, as through a gateway 502.
const classes = vi.hoisted(() => ({ items: [] as Record<string, unknown>[] }))
const calendar = vi.hoisted(() => ({ items: [] as Record<string, unknown>[], down: false }))
const tasks = vi.hoisted(() => ({
  completions: [] as Record<string, unknown>[],
  manualTasks: [] as Record<string, unknown>[],
}))
vi.mock('../lib/authApi', () => ({
  authRequest: vi.fn(async (path: string) => {
    if (path === '/api/me/dashboard') throw new Error('offline')
    if (path.startsWith('/api/me/classes')) return { items: classes.items }
    if (path.startsWith('/api/me/calendar?')) {
      if (calendar.down) throw Object.assign(new Error('<html><body><h1>502 Bad Gateway</h1></body></html>'), { status: 502 })
      return { items: calendar.items }
    }
    if (path === '/api/me/tasks/meta') return tasks
    return {}
  }),
  // The account's choice alone here; lib/authApi.test.ts covers this browser's stand-in.
  calendarRemindersOff: (user: { calendarRemindersOff?: boolean } | null) => user?.calendarRemindersOff === true,
}))
vi.mock('../lib/usageStats', () => ({ track: vi.fn() }))
vi.mock('../components/SourceErrorNotice', () => ({ default: () => null }))
vi.mock('../components/FeaturedDeal', () => ({ default: () => null }))
vi.mock('../components/dashboard/SponsoredWidget', () => ({ default: () => null }))
// Calendar reminders off keeps the Finish Setup card out of every test but its own.
const auth = vi.hoisted(() => ({
  user: { id: 'user-1', aiOptIn: false, calendarRemindersOff: true },
  authConfig: {},
  getFirstName: () => 'Pete',
  onboarding: { linkedSourceCount: 0, classCount: 0, hasPurdueLinked: false, needsPurdueConnection: true, needsScheduleSource: false },
}))
vi.mock('../context/AuthContext', () => ({ useAuth: () => auth }))

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  localStorage.clear()
  fetchMock = vi.fn(async () => new Response(JSON.stringify({ reply: 'You have CS 30200 at 2:30pm.' }), { status: 200 }))
  vi.stubGlobal('fetch', fetchMock)
  // jsdom has no ResizeObserver; DashboardWidget measures itself with one.
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
  // jsdom has neither; the location tests stub them.
  Reflect.deleteProperty(navigator, 'geolocation')
  Reflect.deleteProperty(navigator, 'permissions')
  auth.onboarding.linkedSourceCount = 0
  auth.user.aiOptIn = false
  auth.user.calendarRemindersOff = true
  classes.items = []
  calendar.items = []
  calendar.down = false
  tasks.completions = []
  tasks.manualTasks = []
})

function renderHome() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter useTransitions={false}>
        <Home />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

const assistantCalls = () => fetchMock.mock.calls.filter(([url]) => String(url) === '/api/assistant')

it('shows a connect-your-schedule empty state and skips the digest when no calendar is connected', async () => {
  renderHome()
  const link = await screen.findByRole('link', { name: /connect your schedule/i })
  expect(link.getAttribute('href')).toBe('/setup')
  expect(screen.queryByText(/Generating your week summary/)).toBeNull()
  expect(screen.queryByRole('button', { name: 'Refresh' })).toBeNull()
  expect(assistantCalls()).toHaveLength(0)
})

// Calendar reminders (Antoniodeoliveirasegura/boilerindy-app#150): the Finish
// Setup card shows while they are on and setup is unfinished. Turning them off
// hides only the card; the connect-your-schedule empty state stays.
it('shows the Finish Setup card only while calendar reminders are on', async () => {
  auth.user.calendarRemindersOff = false
  const { unmount } = renderHome()
  expect(await screen.findByRole('heading', { name: 'Finish Setup' })).toBeInTheDocument()
  unmount()

  auth.user.calendarRemindersOff = true
  renderHome()
  expect(await screen.findByRole('link', { name: /connect your schedule/i })).toBeInTheDocument()
  expect(screen.queryByRole('heading', { name: 'Finish Setup' })).toBeNull()
})

it('with AI suggestions on, asks for the digest once a calendar source is linked', async () => {
  auth.onboarding.linkedSourceCount = 1
  auth.user.aiOptIn = true
  renderHome()
  await waitFor(() => expect(assistantCalls()).toHaveLength(1))
  expect(screen.queryByRole('link', { name: /connect your schedule/i })).toBeNull()
  expect(screen.getByText(/AI · from your linked schedule/)).toBeInTheDocument()
  expect(screen.getByRole('button', { name: /ask ai/i })).toBeInTheDocument()
})

// AI suggestions are opt-in (Settings): until the student turns them on, Home
// sends nothing to the assistant and the Week ahead card is the day strip alone.
it('leaves AI out of Home until the student turns on AI suggestions', async () => {
  auth.onboarding.linkedSourceCount = 1
  renderHome()
  expect(await screen.findByRole('list', { name: 'Your next seven days' })).toBeInTheDocument()
  expect(screen.getByRole('heading', { name: 'Week ahead' })).toBeInTheDocument()
  expect(screen.queryByText(/AI · from your linked schedule/)).toBeNull()
  expect(screen.queryByText(/Generating your week summary/)).toBeNull()
  expect(screen.queryByRole('button', { name: 'Refresh' })).toBeNull()
  expect(screen.queryByRole('button', { name: /ask ai/i })).toBeNull()
  expect(assistantCalls()).toHaveLength(0)
})

// The next-class board's Get Directions linked to plain /map, so the map
// opened with nothing selected. It now carries the class's building and room,
// the deep link Schedule's Find Room already used.
function classIn(hours: number, location: string) {
  const start = new Date(Date.now() + hours * 3600_000)
  const end = new Date(start.getTime() + 50 * 60_000)
  return { title: 'CS 30200', description: 'Lecture', location, startTime: start.toISOString(), endTime: end.toISOString() }
}

it('points Get Directions at the next class\'s building', async () => {
  classes.items = [classIn(2, 'SL 008')]
  renderHome()
  const link = await screen.findByRole('link', { name: /get directions/i })
  await waitFor(() => expect(link.getAttribute('href')).toBe('/map?building=SL&room=SL%20008'))
})

it('keeps Get Directions on plain /map when there is no class', async () => {
  renderHome()
  const link = await screen.findByRole('link', { name: /get directions/i })
  expect(link.getAttribute('href')).toBe('/map')
})

const inHours = (hours: number) => new Date(Date.now() + hours * 3600_000).toISOString()

function tasksDueCard() {
  return screen.getByRole('heading', { name: 'Tasks Due' }).closest('.card') as HTMLElement
}

// Home read the calendar alone, so a quiz ticked off on Assignments kept its
// Heads up and urgent badge, and a task added by hand never showed on Home.
it('leaves finished tasks out of Tasks due and Heads up and lists the tasks added by hand', async () => {
  calendar.items = [
    { id: 'quiz-3', title: 'CS 25100 Quiz 3', category: 'quiz', startTime: inHours(15), endTime: inHours(15) },
    { id: 'hw-6', title: 'ECE 20200 Homework 6', category: 'assignment', startTime: inHours(30), endTime: inHours(30) },
  ]
  tasks.completions = [{ calendar_item_id: 'quiz-3', completed_at: new Date().toISOString() }]
  tasks.manualTasks = [
    { id: 'm1', title: 'Pay tuition', startTime: inHours(5), completedAt: null, category: 'manual_task' },
    { id: 'm2', title: 'Return library books', startTime: inHours(6), completedAt: new Date().toISOString(), category: 'manual_task' },
  ]
  renderHome()

  expect(await within(tasksDueCard()).findByText('Pay tuition')).toBeInTheDocument()
  expect(within(tasksDueCard()).getByText('Homework 6')).toBeInTheDocument()
  expect(within(tasksDueCard()).queryByText('Quiz 3')).toBeNull()
  expect(screen.getByText('Pay tuition is due in 5h')).toBeInTheDocument()
  expect(screen.queryByText(/Quiz 3 is due in/)).toBeNull()
  expect(screen.queryByText(/Return library books/)).toBeNull()
})

// Heads up rounded to the nearest hour and the task rows round up, so a task
// due in 15 and a half hours read "due in 15h" up top and "Due in 16h" on its
// row, and one due in 15 minutes read "due in 0h".
it('gives Heads up and the task rows the same hours', async () => {
  tasks.manualTasks = [
    { id: 'm1', title: 'Pay tuition', startTime: inHours(15.5), completedAt: null, category: 'manual_task' },
    { id: 'm2', title: 'Submit lab report', startTime: inHours(0.25), completedAt: null, category: 'manual_task' },
  ]
  renderHome()

  expect(await screen.findByText('Pay tuition is due in 16h')).toBeInTheDocument()
  expect(screen.getByText('Submit lab report is due in 1h')).toBeInTheDocument()
  expect(within(tasksDueCard()).getByText('Due in 16h')).toBeInTheDocument()
  expect(within(tasksDueCard()).getByText('Due in 1h')).toBeInTheDocument()
})

// The free-time suggestion took the feed's first event, so one that ended two
// weeks ago still showed as what to do next.
it('suggests the next event that is not over, never one that already ended', async () => {
  calendar.items = [
    { id: 'old', title: 'Banned Books Week', category: 'campus_event', startTime: inHours(-13 * 24), endTime: inHours(-13 * 24 + 2) },
    { id: 'later', title: 'Career Fair', category: 'campus_event', startTime: inHours(50), endTime: inHours(52) },
    { id: 'soon', title: 'Club Night', category: 'event', startTime: inHours(30), endTime: inHours(32) },
  ]
  renderHome()

  expect(await screen.findByText('Club Night')).toBeInTheDocument()
  expect(screen.queryByText('Banned Books Week')).toBeNull()
  expect(screen.queryByText('Career Fair')).toBeNull()
})

// The Free Time card's suggestion rows, so an event also listed under Today's
// events counts only where it is suggested.
async function freeTimeRows() {
  const card = (await screen.findByRole('heading', { name: 'Free Time' })).closest('.card') as HTMLElement
  return within(card)
}

const startOfToday = () => {
  const midnight = new Date()
  midnight.setHours(0, 0, 0, 0)
  return midnight
}
const daysFromToday = (days: number) => new Date(startOfToday().getTime() + days * 24 * 3600_000)

// The first version of that fix kept an event with no end time only while its
// start was ahead, so an all-day event of today vanished from the suggestion at
// midnight while Today's events still listed it.
it('keeps an all-day event of today in the suggestion when it has no end time', async () => {
  calendar.items = [
    { id: 'fair', title: 'Career Fair', category: 'campus_event', startTime: inHours(50), endTime: inHours(52) },
    { id: 'homecoming', title: 'Homecoming Day', category: 'campus_event', startTime: startOfToday().toISOString() },
  ]
  renderHome()

  const rows = await freeTimeRows()
  const row = (await rows.findByText('Homecoming Day')).closest('li') as HTMLElement
  expect(row).toHaveTextContent('Today · All day')
  expect(rows.queryByText('Career Fair')).toBeNull()
})

// Sorted by start alone, an event running all week came first every day, under
// its start date, which read like an event in the past.
it("suggests tonight's event ahead of one running all week", async () => {
  calendar.items = [
    { id: 'week', title: 'Banned Books Week', category: 'campus_event', startTime: daysFromToday(-4).toISOString(), endTime: inHours(48) },
    { id: 'tonight', title: 'Club Night', category: 'event', startTime: inHours(3), endTime: inHours(5) },
  ]
  renderHome()

  const rows = await freeTimeRows()
  expect(await rows.findByText('Club Night')).toBeInTheDocument()
  expect(rows.queryByText('Banned Books Week')).toBeNull()
})

it('shows a week-long event that is the only one left as on now, until its last day', async () => {
  // Ends at midnight three days on, so its last day is the day before.
  const end = daysFromToday(3)
  calendar.items = [
    { id: 'week', title: 'Banned Books Week', category: 'campus_event', startTime: daysFromToday(-4).toISOString(), endTime: end.toISOString() },
  ]
  renderHome()

  const rows = await freeTimeRows()
  const row = (await rows.findByText('Banned Books Week')).closest('li') as HTMLElement
  const lastDay = new Date(end.getTime() - 1).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })
  expect(row).toHaveTextContent(`On now · until ${lastDay}`)
})

// A feed deadline ends when it starts, and the rows used the event formatter.
it('shows a deadline as one time, never a zero-length range', async () => {
  const due = campusTimeOn(addCampusDays(campusDay(new Date()), 2), '23:59')
  calendar.items = [{ id: 'hw-6', title: 'ECE 20200 Homework 6', category: 'assignment', startTime: due, endTime: due }]
  renderHome()

  expect(await within(tasksDueCard()).findByText(/^Due by end of day · /)).toBeInTheDocument()
  expect(within(tasksDueCard()).queryByText(/11:59 PM - 11:59 PM/)).toBeNull()
})

// The rows read the browser's clock, so from Seoul a Monday 11:59 PM deadline
// in Indianapolis showed as "TUE", "1:59 PM · Tue" (12:59 PM after the
// 2027-03-14 clock change), and a 5 PM quiz as Tuesday morning. They read the
// campus clock now, like the free-time line and the week strip.
it.each([
  { week: 'before the clock change', now: '2027-03-06T15:00:00Z', quiz: '2027-03-08T22:00:00Z', hw: '2027-03-09T04:59:00Z', day: 8 },
  { week: 'after the clock change', now: '2027-03-13T15:00:00Z', quiz: '2027-03-15T21:00:00Z', hw: '2027-03-16T03:59:00Z', day: 15 },
])('shows Tasks due on the campus clock from Seoul, $week', async ({ now, quiz, hw, day }) => {
  vi.stubEnv('TZ', 'Asia/Seoul')
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(now))
  try {
    expect(new Date(hw).getDay()).toBe(2) // the browser reads the Monday deadline as a Tuesday
    calendar.items = [
      { id: 'quiz-3', title: 'CS 25100 Quiz 3', category: 'quiz', startTime: quiz, endTime: quiz },
      { id: 'hw-6', title: 'ECE 20200 Homework 6', category: 'assignment', startTime: hw, endTime: hw },
    ]
    renderHome()

    const row = async (name: string) => (await within(tasksDueCard()).findByText(name)).closest('li') as HTMLElement
    const quizRow = await row('Quiz 3')
    expect(quizRow.querySelector('.when')?.textContent).toBe(`MON${day}`)
    expect(quizRow.querySelector('.meta')?.textContent).toBe(`5:00 PM · Mon, Mar ${day}`)
    const hwRow = await row('Homework 6')
    expect(hwRow.querySelector('.when')?.textContent).toBe(`MON${day}`)
    expect(hwRow.querySelector('.meta')?.textContent).toBe(`Due by end of day · Mon, Mar ${day}`)
  } finally {
    vi.useRealTimers()
    vi.unstubAllEnvs()
  }
})

// The empty state used to say "Nothing due right now" when the read failed.
it('says the calendar could not load, with Try again, instead of "Nothing due right now"', async () => {
  calendar.down = true
  renderHome()

  const alert = await within(tasksDueCard()).findByRole('alert')
  expect(alert).toHaveTextContent('Could not load your calendar, so deadlines from it are missing.')
  expect(within(tasksDueCard()).queryByText(/Nothing due right now/)).toBeNull()

  calendar.down = false
  calendar.items = [{ id: 'hw-6', title: 'ECE 20200 Homework 6', category: 'assignment', startTime: inHours(30), endTime: inHours(30) }]
  fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }))
  expect(await within(tasksDueCard()).findByText('Homework 6')).toBeInTheDocument()
  expect(within(tasksDueCard()).queryByRole('alert')).toBeNull()
})

// Issue #376: the page behind View all is named Tasks, so the empty card says
// so too. Both links still go to the /assignments route.
it('points an empty Tasks due card at the Tasks page', async () => {
  renderHome()

  const card = within(tasksDueCard())
  expect(await card.findByText(/Nothing due right now/)).toHaveTextContent('Nothing due right now. Add tasks on the Tasks page.')
  expect(card.getByRole('link', { name: 'Tasks page' })).toHaveAttribute('href', '/assignments')
  expect(card.getByRole('link', { name: /view all/i })).toHaveAttribute('href', '/assignments')
})

// Home expanded classes added by hand for today alone: the week strip showed
// them on today only, and the next-class board skipped tomorrow's.
it('counts a class added by hand on the days it meets and shows tomorrow\'s on the next-class board', async () => {
  const day = campusWeekday(campusTimeOn(addCampusDays(campusDay(new Date()), 1), '12:00'))
  localStorage.setItem(
    'boilerindy-schedule-overrides-v1-user-1',
    JSON.stringify({
      series: {},
      manual: [{ id: 'bio', code: 'BIOL 11000', name: 'Fundamentals of Biology', room: 'LILY 1105', days: [day], startHm: '07:00', endHm: '07:50' }],
    }),
  )
  renderHome()

  expect((await screen.findAllByText('BIOL 11000')).length).toBeGreaterThan(0)
  expect(screen.queryByText('No upcoming classes')).toBeNull()
  const strip = screen.getByRole('list', { name: 'Your next seven days' })
  const labels = Array.from(strip.querySelectorAll('li .sr-only'), (el) => el.textContent ?? '')
  expect(labels.filter((label) => label.includes('1 class'))).toEqual([labels[1]])
})

// The class board, the free-time line and the week strip read the browser's
// clock, so from Seoul an 8:30 AM Monday lecture showed as 9:30 PM (10:30 PM
// before the 2027-03-14 clock change), and on a Sunday night in Indianapolis,
// already Monday in Seoul, the strip put it on today. They read the campus
// clock now (lib/campusClock).
it.each([
  { week: 'before the clock change', now: '2027-03-08T04:00:00Z', start: '2027-03-08T13:30:00Z', end: '2027-03-08T14:20:00Z', sunday: 'March 7', monday: 'March 8' },
  { week: 'after the clock change', now: '2027-03-15T03:00:00Z', start: '2027-03-15T12:30:00Z', end: '2027-03-15T13:20:00Z', sunday: 'March 14', monday: 'March 15' },
])('shows a Monday 8:30 AM class on the campus clock from Seoul, $week', async ({ now, start, end, sunday, monday }) => {
  vi.stubEnv('TZ', 'Asia/Seoul')
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(now))
  try {
    expect(new Date(start).getHours()).toBeGreaterThan(12) // the browser reads the lecture as an evening one
    classes.items = [{ title: 'CS 30200', description: 'Lecture', location: 'SL 008', startTime: start, endTime: end }]
    renderHome()

    expect(await screen.findByRole('img', { name: 'Monday 8:30 AM' })).toBeInTheDocument()
    expect(screen.getByText('Monday · 8:30 AM - 9:20 AM')).toBeInTheDocument()
    expect(screen.getByText('8:30 AM - 9:20 AM')).toBeInTheDocument()
    expect(screen.getByRole('img', { name: 'Now, 11:00 PM. CS 30200 MON 8:30 AM, SL 008.' })).toBeInTheDocument()
    const strip = screen.getByRole('list', { name: 'Your next seven days' })
    const labels = Array.from(strip.querySelectorAll('li .sr-only'), (el) => el.textContent ?? '')
    expect(labels.slice(0, 2)).toEqual([`Sunday, ${sunday}, today: nothing scheduled`, `Monday, ${monday}: 1 class`])
  } finally {
    vi.useRealTimers()
    vi.unstubAllEnvs()
  }
})

// Week ahead read only `reply`, so a refused or failed generation left the
// card with no summary and nothing said.
it('says why the week ahead could not be generated', async () => {
  auth.onboarding.linkedSourceCount = 1
  auth.user.aiOptIn = true
  fetchMock.mockImplementation(async (url: unknown) =>
    String(url) === '/api/assistant'
      ? new Response(JSON.stringify({ error: 'You have hit the hourly assistant limit. Try again in a little while.' }), { status: 429 })
      : new Response('{}', { status: 200 }),
  )
  renderHome()

  expect(await screen.findByText('You have hit the hourly assistant limit. Try again in a little while.')).toHaveAttribute('role', 'alert')
  expect(screen.queryByText(/Generating your week summary/)).toBeNull()
})

// Issue #465: the feed flags Saturday and Sunday closed while Tower serves a
// full weekend menu. The server now sends is_open: null with "Hours not
// listed" for such a day, and Home must not call the hall closed.
function diningSnapshot(tower: Record<string, unknown>) {
  return {
    ok: true,
    date: '2026-10-17',
    weekday: 'Saturday',
    locations: [
      {
        id: 'tower-dining',
        slug: 'tower-dining',
        name: 'Tower Dining',
        kind: 'dining-hall',
        weekly_hours: { Saturday: 'Hours not listed', Monday: '7:00 AM - 9:00 PM' },
        stations: [{ name: 'Daily Grill', items: [{ name: 'Cheeseburger' }] }],
        ...tower,
      },
    ],
  }
}

function serveDining(snapshot: unknown) {
  fetchMock.mockImplementation(async (url: unknown) =>
    String(url).startsWith('/api/dining')
      ? new Response(JSON.stringify(snapshot), { status: 200 })
      : new Response(JSON.stringify({ reply: 'You have CS 30200 at 2:30pm.' }), { status: 200 }),
  )
}

function diningCard() {
  return screen.getByRole('heading', { name: 'Dining Snapshot' }).closest('.card') as HTMLElement
}

it('never calls Tower closed on a day with a posted menu and no listed hours', async () => {
  serveDining(diningSnapshot({ is_open: null, hours: 'Hours not listed' }))
  renderHome()

  const status = await waitFor(() => {
    const el = diningCard().querySelector('[data-dining-widget-status]')
    expect(el?.textContent).toBe('Menu posted')
    return el as HTMLElement
  })
  expect(status.querySelector('.status-unknown')).not.toBeNull()
  expect(within(diningCard()).getByText('Hours not listed')).toBeInTheDocument()
  expect(within(diningCard()).getByText('Cheeseburger')).toBeInTheDocument()
  expect(screen.queryByText(/is closed right now/)).toBeNull()
})

it('still says a hall is closed when the feed says so and there is no menu', async () => {
  serveDining(diningSnapshot({ is_open: false, hours: 'Closed today', weekly_hours: { Saturday: 'Closed' }, stations: [] }))
  renderHome()

  expect(await screen.findByText('Tower Dining is closed right now')).toBeInTheDocument()
  expect(diningCard().querySelector('[data-dining-widget-status]')?.textContent).toBe('Closed')
})

// Issue #466: the widget previews the meal being served on campus time, the
// dishes that change today ahead of the every-day ones, and names the meal.
it('previews the current meal, specials first', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-10-14T12:30:00-04:00'))
  try {
    const grill = { name: 'Daily Grill', everyday: true, items: [{ name: 'Cheeseburger' }] }
    serveDining(
      diningSnapshot({
        is_open: true,
        hours: '7:00 AM - 9:00 PM',
        menus: [
          { meal: 'breakfast', stations: [{ name: 'Breakfast Entree Line', everyday: false, items: [{ name: 'Pancakes' }] }] },
          { meal: 'lunch', stations: [grill, { name: 'Chef Made Soups', everyday: false, items: [{ name: 'Chicken Miso Soup' }] }] },
        ],
      }),
    )
    renderHome()

    expect(await within(await waitFor(() => diningCard())).findByText("Today's lunch")).toBeInTheDocument()
    const items = within(diningCard()).getAllByRole('listitem').map((li) => li.textContent)
    expect(items).toEqual(['Chicken Miso Soup', 'Cheeseburger'])
    expect(within(diningCard()).queryByText('Pancakes')).toBeNull()
  } finally {
    vi.useRealTimers()
  }
})

// The hours are campus hours, but the needle and the closing alert read the
// browser's clock: at 8:30 PM in Indianapolis, 9:30 or 10:30 AM in Seoul, the
// needle sat in the morning and the 9 PM close never came up. They read the
// campus clock now.
it.each([
  { week: 'before the clock change', now: '2027-03-09T01:30:00Z' },
  { week: 'after the clock change', now: '2027-03-16T00:30:00Z' },
])('puts the dining needle and closing alert on the campus clock from Seoul, $week', async ({ now }) => {
  vi.stubEnv('TZ', 'Asia/Seoul')
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(now))
  try {
    expect(new Date(now).getHours()).toBeLessThan(12) // the browser reads 8:30 PM as a morning
    serveDining({ ...diningSnapshot({ is_open: true, hours: '7:00 AM - 9:00 PM' }), weekday: 'Monday' })
    renderHome()

    expect(await screen.findByText('Tower Dining closes in 30 min')).toBeInTheDocument()
    expect((diningCard().querySelector('[data-dining-now]') as HTMLElement).style.left).toBe('85.4%') // 20:30 of 24:00
  } finally {
    vi.useRealTimers()
    vi.unstubAllEnvs()
  }
})

// Issue #469: a favorite dish on today's or tomorrow's menu is a smart alert.
it('says when a favorite dish is on today\'s menu', async () => {
  const { authRequest } = await import('../lib/authApi')
  const base = vi.mocked(authRequest).getMockImplementation()!
  vi.mocked(authRequest).mockImplementation(async (path: string, ...rest: unknown[]) =>
    path === '/api/me/dining/favorites' ? { favorites: ['cheeseburger', 'jamaican jerk chicken'] } : base(path, ...(rest as [])),
  )
  try {
    const upcoming = {
      ok: true,
      today: '2026-10-17',
      days: [{ date: '2026-10-18', tentative: false, holiday: null, meals: [{ meal: 'dinner', location: 'Tower Dining', headliners: [{ name: 'Jamaican Jerk Chicken', image: null }], specials: [] }] }],
    }
    fetchMock.mockImplementation(async (url: unknown) => {
      const path = String(url)
      if (path.startsWith('/api/dining/upcoming')) return new Response(JSON.stringify(upcoming))
      if (path.startsWith('/api/dining')) return new Response(JSON.stringify(diningSnapshot({ is_open: true, hours: '7:00 AM - 9:00 PM' })))
      return new Response(JSON.stringify({ reply: 'ok' }))
    })
    renderHome()
    // Today's menu wins over tomorrow's look-ahead.
    expect(await screen.findByText('Cheeseburger is on the menu at Tower Dining today')).toBeInTheDocument()
    expect(screen.queryByText(/tomorrow$/)).toBeNull()
  } finally {
    vi.mocked(authRequest).mockImplementation(base)
  }
})

it('says when a favorite dish is back tomorrow', async () => {
  const { authRequest } = await import('../lib/authApi')
  const base = vi.mocked(authRequest).getMockImplementation()!
  vi.mocked(authRequest).mockImplementation(async (path: string, ...rest: unknown[]) =>
    path === '/api/me/dining/favorites' ? { favorites: ['jamaican jerk chicken'] } : base(path, ...(rest as [])),
  )
  try {
    const upcoming = {
      ok: true,
      today: '2026-10-17',
      days: [{ date: '2026-10-18', tentative: false, holiday: null, meals: [{ meal: 'dinner', location: 'Tower Dining', headliners: [{ name: 'Jamaican Jerk Chicken', image: null }], specials: [] }] }],
    }
    fetchMock.mockImplementation(async (url: unknown) => {
      const path = String(url)
      if (path.startsWith('/api/dining/upcoming')) return new Response(JSON.stringify(upcoming))
      if (path.startsWith('/api/dining')) return new Response(JSON.stringify(diningSnapshot({ is_open: true })))
      return new Response(JSON.stringify({ reply: 'ok' }))
    })
    renderHome()
    expect(await screen.findByText('Jamaican Jerk Chicken is on the menu at Tower Dining tomorrow')).toBeInTheDocument()
  } finally {
    vi.mocked(authRequest).mockImplementation(base)
  }
})

// Issue #527: the dashboard asked for the browser's location on its first
// load, and again after every sign-out. The Live shuttles card now asks only
// from its button, and says so when location is off.
const crimson = {
  routes: [{ RouteID: 31, Description: 'Route 1 - Crimson', MapLineColor: '#990000' }],
  stops: [{ RouteID: 31, RouteStopID: 1001, Latitude: 39.7742, Longitude: -86.1761, Description: 'Campus Center' }],
  vehicles: [{ VehicleID: 501, RouteID: 31, Latitude: 39.7745, Longitude: -86.1756, GroundSpeed: 12, Name: '501' }],
}

function serveTransit() {
  fetchMock.mockImplementation(async (url: unknown) => {
    const path = String(url)
    if (path === '/api/transit/routes') return new Response(JSON.stringify(crimson.routes))
    if (path === '/api/transit/stops') return new Response(JSON.stringify(crimson.stops))
    if (path === '/api/transit/vehicles') return new Response(JSON.stringify(crimson.vehicles))
    if (path === '/api/transit/places') return new Response(JSON.stringify({ places: [] }))
    return new Response(JSON.stringify({ reply: 'ok' }))
  })
}

// A browser that would prompt for location. A denied read fails at once; any
// other read waits for the test to answer through the mock's recorded callbacks.
function stubGeolocation(answer: 'hold' | 'deny' = 'hold') {
  const getCurrentPosition = vi.fn((_success: PositionCallback, error?: PositionErrorCallback | null) => {
    if (answer === 'deny') error?.({ code: 1 } as GeolocationPositionError)
  })
  const query = vi.fn(async () => ({ state: 'prompt' }) as PermissionStatus)
  Object.defineProperty(navigator, 'geolocation', { value: { getCurrentPosition }, configurable: true })
  Object.defineProperty(navigator, 'permissions', { value: { query }, configurable: true })
  return getCurrentPosition
}

async function shuttleCard() {
  const heading = await screen.findByRole('heading', { name: 'Live shuttles' })
  return within(heading.closest('.card') as HTMLElement)
}

it('never asks for location on load, and the Live shuttles button asks', async () => {
  serveTransit()
  const getCurrentPosition = stubGeolocation()
  renderHome()

  const card = await shuttleCard()
  const button = await card.findByRole('button', { name: 'Use my location' })
  expect(navigator.permissions.query).toHaveBeenCalled()
  expect(getCurrentPosition).not.toHaveBeenCalled()

  fireEvent.click(button)
  expect(getCurrentPosition).toHaveBeenCalledTimes(1)
  expect(card.getByRole('status')).toHaveTextContent('Finding your location…')
  expect(button).toHaveAttribute('aria-disabled', 'true')
  // A second press while the browser is asking asks nothing more.
  fireEvent.click(button)
  expect(getCurrentPosition).toHaveBeenCalledTimes(1)

  act(() => getCurrentPosition.mock.calls[0][0]({ coords: { latitude: 39.7739, longitude: -86.1853 } } as GeolocationPosition))
  expect(await card.findByText('ETA to you')).toBeInTheDocument()
  expect(card.getByRole('status')).toHaveTextContent('Showing times to your nearest stop.')
  // Still the same button, so keyboard focus never left it.
  expect(card.getByRole('button', { name: 'Update location' })).toBe(button)
  expect(button).not.toHaveAttribute('aria-disabled')
})

it('says location is off when the student blocks it, and offers to try again', async () => {
  serveTransit()
  const getCurrentPosition = stubGeolocation('deny')
  renderHome()

  const card = await shuttleCard()
  fireEvent.click(await card.findByRole('button', { name: 'Use my location' }))
  expect(getCurrentPosition).toHaveBeenCalledTimes(1)
  expect(card.getByRole('status')).toHaveTextContent(
    'Location is off. Allow it for this site in your browser settings, then try again.',
  )
  expect(card.queryByText('ETA to you')).toBeNull()

  fireEvent.click(card.getByRole('button', { name: 'Try again' }))
  expect(getCurrentPosition).toHaveBeenCalledTimes(2)
})

it('offers no location button while no buses are running', async () => {
  stubGeolocation()
  renderHome()

  const card = await shuttleCard()
  expect(await card.findByText(/No buses active right now/)).toBeInTheDocument()
  expect(card.queryByRole('button', { name: 'Use my location' })).toBeNull()
})
