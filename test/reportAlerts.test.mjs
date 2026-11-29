import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  REPORT_ALERT_INBOX,
  REPORT_ALERT_LISTED,
  REPORT_ALERT_MAX_GAP_MS,
  REPORT_ALERT_MIN_GAP_MS,
  REPORT_ALERT_REASON_LABELS,
  REPORT_ALERT_TARGET_LABELS,
  createReportAlerts,
} from '../src/reportAlerts.mjs'
import { REPORT_REASONS, REPORT_TARGET_TYPES } from '../src/contentReports.mjs'

// The new-report email to the abuse inbox (src/reportAlerts.mjs): best effort,
// spaced out so a flood of reports cannot become a flood of mail, and handed
// only what the admin queue already shows.

const MINUTE = 60 * 1000
const QUEUE = 'https://www.boilerindy.app/admin/reports'
const read = (file) => readFileSync(fileURLToPath(new URL(file, import.meta.url)), 'utf8')

// A clock the test moves by hand; the alerter gets its setTimer.
function fakeClock() {
  let now = 0
  let timers = []
  return {
    get now() {
      return now
    },
    get timers() {
      return timers
    },
    setTimer(fn, ms) {
      const timer = { at: now + ms, fn, unrefd: false, unref: () => { timer.unrefd = true } }
      timers.push(timer)
      return timer
    },
    // Runs every timer due within `ms`, earliest first, then rests at the end of it.
    advance(ms) {
      const end = now + ms
      for (;;) {
        const due = timers.filter((timer) => timer.at <= end).sort((a, b) => a.at - b.at)[0]
        if (!due) break
        timers = timers.filter((timer) => timer !== due)
        now = due.at
        due.fn()
      }
      now = end
    },
  }
}

// An alerter on the fake clock with a mailer that records each message and when it went out.
function withAlerts(deps = {}) {
  const clock = fakeClock()
  const sent = []
  const sendEmail = async (message) => {
    sent.push({ ...message, at: clock.now })
    return { sent: true }
  }
  const alerts = createReportAlerts({ sendEmail, queueUrl: QUEUE, setTimer: clock.setTimer, ...deps })
  return { alerts, clock, sent }
}

// How many reports a message stands for: its subject says.
const reportsIn = (message) => Number(/^(\d+) new BoilerIndy reports/.exec(message.subject)?.[1] ?? 1)

test('the first report is mailed at once to the abuse inbox: type, reason, note and the queue link', () => {
  const { alerts, sent } = withAlerts()
  alerts.notify({ targetType: 'board_post', reason: 'harassment', details: 'keeps naming me' })
  assert.equal(sent.length, 1)
  const [mail] = sent
  assert.equal(REPORT_ALERT_INBOX, 'abuse@boilerindy.app')
  assert.equal(mail.to, REPORT_ALERT_INBOX)
  assert.equal(mail.subject, 'New BoilerIndy report: Board post, Harassment')
  assert.match(mail.html, /A board post was reported/)
  assert.match(mail.html, /Reason: Harassment/)
  assert.match(mail.html, /Note: keeps naming me/)
  assert.ok(mail.html.includes(`href="${QUEUE}"`), 'the button opens /admin/reports')
})

test('reports inside the gap wait, and one follow-up with the count goes out when it ends', () => {
  const { alerts, clock, sent } = withAlerts()
  alerts.notify({ targetType: 'board_post', reason: 'spam' })
  clock.advance(MINUTE)
  alerts.notify({ targetType: 'user', reason: 'harassment', details: 'second one' })
  clock.advance(MINUTE)
  alerts.notify({ targetType: 'guide', reason: 'scam' })
  assert.equal(sent.length, 1, 'nothing else goes out while the gap is open')

  clock.advance(3 * MINUTE)
  assert.equal(sent.length, 2)
  assert.equal(sent[1].at, 5 * MINUTE, 'the follow-up goes out when the 5 minute gap ends')
  assert.equal(sent[1].subject, '2 new BoilerIndy reports to review')
  assert.match(sent[1].html, /User/)
  assert.match(sent[1].html, /Note: second one/)
  assert.match(sent[1].html, /Guide recommendation/)
  assert.match(sent[1].html, /They are listed here\./)

  clock.advance(60 * MINUTE)
  assert.equal(sent.length, 2, 'a gap that ends with nothing waiting sends nothing')
})

test('a follow-up lists the first few reports and counts the rest', () => {
  const { alerts, clock, sent } = withAlerts()
  alerts.notify({ targetType: 'board_post', reason: 'spam' })
  for (let i = 0; i < REPORT_ALERT_LISTED + 4; i += 1) alerts.notify({ targetType: 'board_reply', reason: 'spam', details: `note ${i}` })
  clock.advance(5 * MINUTE)
  assert.equal(sent.length, 2)
  assert.equal(sent[1].subject, `${REPORT_ALERT_LISTED + 4} new BoilerIndy reports to review`)
  assert.equal(sent[1].html.split('Board reply').length - 1, REPORT_ALERT_LISTED, 'only the first few are listed')
  assert.match(sent[1].html, new RegExp(`The first ${REPORT_ALERT_LISTED} are listed here, and the queue has the rest\\.`))
})

test('while reports keep arriving the gap doubles up to an hour, and a quiet gap starts it over', () => {
  assert.equal(REPORT_ALERT_MIN_GAP_MS, 5 * MINUTE)
  assert.equal(REPORT_ALERT_MAX_GAP_MS, 60 * MINUTE)
  const { alerts, clock, sent } = withAlerts()
  // A report every minute for four hours.
  for (let minute = 0; minute < 4 * 60; minute += 1) {
    alerts.notify({ targetType: 'board_post', reason: 'spam' })
    clock.advance(MINUTE)
  }
  assert.deepEqual(
    sent.map((mail) => mail.at / MINUTE),
    [0, 5, 15, 35, 75, 135, 195],
    'gaps of 5, 10, 20, 40, then 60 minutes',
  )

  // The flood stops. The last follow-up still goes out, then the quiet gap resets the pace.
  clock.advance(4 * 60 * MINUTE)
  const last = sent.length
  assert.equal(sent.at(-1).at / MINUTE, 255, 'the reports since minute 195 are announced at the end of that gap')
  const quietAt = clock.now
  alerts.notify({ targetType: 'user', reason: 'scam' })
  assert.equal(sent.length, last + 1, 'the first report after a quiet spell is mailed at once')
  assert.equal(sent.at(-1).at, quietAt)
  alerts.notify({ targetType: 'user', reason: 'scam' })
  clock.advance(4 * MINUTE)
  assert.equal(sent.length, last + 1)
  clock.advance(MINUTE)
  assert.equal(sent.length, last + 2, 'and the gap behind it is 5 minutes again, not an hour')
})

test('a report a minute for a day sends about 27 emails and still announces every report', () => {
  const { alerts, clock, sent } = withAlerts()
  for (let minute = 0; minute < 24 * 60; minute += 1) {
    alerts.notify({ targetType: 'board_post', reason: 'spam' })
    clock.advance(MINUTE)
  }
  assert.equal(sent.length, 27, 'against 288 for one email every 5 minutes')
  clock.advance(2 * 60 * MINUTE)
  assert.equal(sent.reduce((total, mail) => total + reportsIn(mail), 0), 24 * 60, 'every report is in some message')
})

test('the gap timer never keeps the process alive', () => {
  const { alerts, clock } = withAlerts()
  alerts.notify({ targetType: 'board_post', reason: 'spam' })
  assert.equal(clock.timers.length, 1)
  assert.equal(clock.timers[0].unrefd, true)
})

test('a mailer that rejects, throws or is skipped never reaches the caller, and the gap still holds', async (t) => {
  const errors = t.mock.method(console, 'error', () => {})
  const settle = () => new Promise((resolve) => setImmediate(resolve))
  const mailers = {
    rejects: async () => {
      throw new Error('Resend send failed (429): daily_quota_exceeded')
    },
    throws: () => {
      throw new Error('threw before it returned a promise')
    },
    skipped: async () => ({ sent: false, skipped: true }),
    hangs: () => new Promise(() => {}),
  }
  for (const [name, mailer] of Object.entries(mailers)) {
    const clock = fakeClock()
    let attempts = 0
    const alerts = createReportAlerts({
      sendEmail: (...args) => {
        attempts += 1
        return mailer(...args)
      },
      queueUrl: QUEUE,
      setTimer: clock.setTimer,
    })
    assert.equal(alerts.notify({ targetType: 'board_post', reason: 'spam' }), undefined, name)
    await settle()
    // A failed send still spends the gap, so a failing provider is not hammered by every report.
    for (let i = 0; i < 20; i += 1) alerts.notify({ targetType: 'board_post', reason: 'spam' })
    assert.equal(attempts, 1, `${name}: one attempt inside the gap`)
    clock.advance(5 * MINUTE)
    assert.equal(attempts, 2, `${name}: the next attempt is the follow-up at the end of the gap`)
  }
  await settle()
  const logged = errors.mock.calls.map((call) => String(call.arguments[0]))
  assert.equal(logged.length, 4, 'the rejecting and the throwing mailer fail twice each; skipped and hanging are not errors')
  assert.ok(logged.every((line) => line.startsWith('[report-alert] could not send the new-report email:')))
  assert.match(String(errors.mock.calls[0].arguments[1]), /daily_quota_exceeded/)
})

test('a clock that fails never throws out of notify or the timer, and the next report tries again', (t) => {
  const errors = t.mock.method(console, 'error', () => {})
  const clock = fakeClock()
  const sent = []
  let failing = false
  const alerts = createReportAlerts({
    sendEmail: async (message) => {
      sent.push(message)
      return { sent: true }
    },
    queueUrl: QUEUE,
    setTimer: (fn, ms) => {
      if (failing) throw new Error('no timers left')
      return clock.setTimer(fn, ms)
    },
  })
  alerts.notify({ targetType: 'board_post', reason: 'spam' })
  alerts.notify({ targetType: 'board_post', reason: 'spam' })
  failing = true
  assert.doesNotThrow(() => clock.advance(5 * MINUTE), 'the timer callback cannot throw')
  assert.equal(sent.length, 1, 'nothing more was sent, and the waiting report was not dropped')
  assert.equal(errors.mock.callCount(), 1)
  assert.match(String(errors.mock.calls[0].arguments[0]), /^\[report-alert\] could not queue the follow-up email:/)

  assert.doesNotThrow(() => alerts.notify({ targetType: 'user', reason: 'spam' }), 'notify cannot throw either')
  assert.equal(sent.length, 1)
  assert.equal(errors.mock.callCount(), 2)

  failing = false
  alerts.notify({ targetType: 'guide', reason: 'scam' })
  assert.equal(sent.length, 2, 'the next report tries again')
  assert.equal(sent[1].subject, '3 new BoilerIndy reports to review', 'and the reports that waited ride along')
})

test('notify takes whatever it is given: unknown values read as themselves and nothing throws', () => {
  const { alerts, sent } = withAlerts()
  assert.doesNotThrow(() => alerts.notify(undefined))
  assert.equal(sent[0].subject, 'New BoilerIndy report: Unknown, Unknown')
  for (const junk of [null, {}, 'spam', 42, { targetType: 'constructor', reason: '__proto__', details: 7 }, { targetType: 'a_new_kind', reason: 'x', details: 'y'.repeat(5000) }]) {
    assert.doesNotThrow(() => alerts.notify(junk))
  }
  const withUnknown = withAlerts()
  withUnknown.alerts.notify({ targetType: 'a_new_kind', reason: 'x', details: 'hello' })
  assert.equal(withUnknown.sent[0].subject, 'New BoilerIndy report: a_new_kind, x')
})

test('the message holds the type, the reason and the note, and nothing that says who is involved', () => {
  const { alerts, sent } = withAlerts()
  alerts.notify({
    targetType: 'board_reply',
    reason: 'other',
    details: 'rude',
    reporterId: 'REPORTER-ID-123',
    reporterEmail: 'reporter@purdue.edu',
    reporterName: 'Riley Reporter',
    targetId: 'TARGET-ID-456',
    authorId: 'AUTHOR-ID-789',
    authorName: 'Avery Author',
    body: 'THE-REPORTED-TEXT',
  })
  const text = JSON.stringify(sent[0])
  for (const leaked of ['REPORTER-ID-123', 'reporter@purdue.edu', 'Riley Reporter', 'TARGET-ID-456', 'AUTHOR-ID-789', 'Avery Author', 'THE-REPORTED-TEXT']) {
    assert.ok(!text.includes(leaked), `${leaked} must not reach the email`)
  }
  assert.match(sent[0].html, /Note: rude/)
})

test('every target type and reason the API accepts has the label the admin sees', () => {
  assert.deepEqual(Object.keys(REPORT_ALERT_TARGET_LABELS).sort(), [...REPORT_TARGET_TYPES].sort())
  assert.deepEqual(Object.keys(REPORT_ALERT_REASON_LABELS).sort(), [...REPORT_REASONS].sort())
  // The wording is the website's, so the email and the queue read the same.
  const queue = read('../boilerindy-react/src/pages/admin/AdminReports.tsx')
  for (const [key, label] of Object.entries(REPORT_ALERT_TARGET_LABELS)) {
    assert.ok(queue.includes(`${key}: '${label}'`), `AdminReports.tsx labels ${key} as ${label}`)
  }
  const dialog = read('../boilerindy-react/src/lib/reportReasons.ts')
  for (const [key, label] of Object.entries(REPORT_ALERT_REASON_LABELS)) {
    assert.ok(dialog.includes(`${key}: '${label}'`), `reportReasons.ts labels ${key} as ${label}`)
  }
})

test('server.mjs builds one alerter above the routes and hands it to both report routes', () => {
  const server = read('../server.mjs')
  const built = server.indexOf('const reportAlerts = createReportAlerts({ sendEmail, queueUrl: `${clientAppUrl}/admin/reports` })')
  const reports = server.indexOf('app.use(createReportsRouter(')
  const marketplace = server.indexOf('app.use(createMarketplaceRouter(')
  assert.ok(built > 0, 'the alerter is built from the real sendEmail and the admin queue link')
  assert.ok(built < reports && reports < marketplace, 'a const used by a router mounted above it would still be uninitialized')
  assert.match(server.slice(reports, server.indexOf('\n', reports)), /\breportAlerts\b/)
  assert.match(server.slice(marketplace, server.indexOf('\n', marketplace)), /\breportAlerts\b/)
})
