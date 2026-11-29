// New report alerts. App Store Guideline 1.2 asks for timely responses to
// reports of user generated content, and POST /api/reports (and the
// marketplace's own report route) only insert a row, so until this module
// nobody learned of a report unless they happened to open /admin/reports.
// Each new report now emails the abuse inbox, the address the Support page and
// the Terms publish for reports (docs/moderation.md, "New report alerts").
//
// Best effort, by construction. A route answers the student first and then
// calls notify() without awaiting it; notify() never throws; a send that
// fails, is skipped (Resend not configured) or hangs changes nothing the
// student sees. The queue stays the source of truth, so a lost email costs a
// heads-up, never a report. A duplicate answer, a refusal and a failed save
// never reach notify().
//
// The volume cap. Resend's free plan allows 100 emails a UTC day and the
// sign-in codes share that quota (server.mjs already caps them per account for
// the same reason), so a flood of reports must not become a flood of mail. The
// first report after a quiet spell is mailed at once. Reports that arrive
// during the next 5 minutes are folded into one follow-up that carries the
// count, and while reports keep arriving the gap between emails doubles (5, 10,
// 20, 40, then 60 minutes at most). A gap that ends with nothing waiting resets
// the next one to 5 minutes. A report every minute for a whole day therefore
// sends about 27 emails (at minutes 0, 5, 15, 35, 75, then hourly) and still
// announces every one of them. The state is in memory, per instance, so a
// restart starts afresh; a message still waiting for its gap to end dies with
// the process, and the queue still has the report.
//
// The email names the type, the reason and the reporter's note cut short, and
// links to the queue (contentReportAlertEmail). It is handed only those three
// fields, so the reporter, the author and the content itself cannot leak in.

import { contentReportAlertEmail } from './email.mjs'

/** Where alerts go: the address the Support page publishes for reports (Cloudflare email routing). */
export const REPORT_ALERT_INBOX = 'abuse@boilerindy.app'

/** The least time between two alert emails. */
export const REPORT_ALERT_MIN_GAP_MS = 5 * 60 * 1000

/** While reports keep arriving the gap doubles up to this, so a flood sends about one email an hour. */
export const REPORT_ALERT_MAX_GAP_MS = 60 * 60 * 1000

/** One message lists this many reports at most; its count says how many it stands for. */
export const REPORT_ALERT_LISTED = 5

/** What the admin queue calls each target type (AdminReports.tsx), keyed by content_reports.target_type. */
export const REPORT_ALERT_TARGET_LABELS = Object.freeze({
  board_post: 'Board post',
  board_reply: 'Board reply',
  lost_found: 'Lost & Found item',
  guide: 'Guide recommendation',
  study_group: 'Study group',
  marketplace: 'Marketplace listing',
  user: 'User',
})

/** What the report dialog calls each reason (lib/reportReasons.ts), keyed by content_reports.reason. */
export const REPORT_ALERT_REASON_LABELS = Object.freeze({
  spam: 'Spam',
  scam: 'Scam or fraud',
  harassment: 'Harassment',
  prohibited: 'Prohibited content',
  other: 'Something else',
})

// A value this build has no label for reads as itself rather than breaking the message.
function labelFor(labels, key) {
  const text = typeof key === 'string' ? key : ''
  return Object.hasOwn(labels, text) ? labels[text] : text || 'Unknown'
}

// The only fields of a report that reach the message.
function summarize(report) {
  return {
    targetLabel: labelFor(REPORT_ALERT_TARGET_LABELS, report?.targetType),
    reasonLabel: labelFor(REPORT_ALERT_REASON_LABELS, report?.reason),
    note: typeof report?.details === 'string' ? report.details.slice(0, 1000) : '',
  }
}

/**
 * The new-report alerter, built once in server.mjs and handed to the routers
 * that file reports.
 *
 * @param {object}   deps
 * @param {Function} deps.sendEmail   sendEmail from src/email.mjs: ({ to, subject, html }) => Promise
 * @param {string}   deps.queueUrl    the absolute link to /admin/reports
 * @param {string}   [deps.to]        the inbox, REPORT_ALERT_INBOX unless a test says otherwise
 * @param {number}   [deps.minGapMs]  REPORT_ALERT_MIN_GAP_MS
 * @param {number}   [deps.maxGapMs]  REPORT_ALERT_MAX_GAP_MS
 * @param {Function} [deps.setTimer]  setTimeout, replaced by a fake clock in tests
 * @returns {{ notify: (report: { targetType?: string, reason?: string, details?: string }) => void }}
 *   notify counts one new report and mails it now or at the end of the gap; it
 *   returns at once and never throws
 */
export function createReportAlerts({
  sendEmail,
  queueUrl,
  to = REPORT_ALERT_INBOX,
  minGapMs = REPORT_ALERT_MIN_GAP_MS,
  maxGapMs = REPORT_ALERT_MAX_GAP_MS,
  setTimer = setTimeout,
}) {
  let gapMs = minGapMs
  // True from a send until its gap ends: reports in between wait for the next message.
  let gapOpen = false
  let waiting = []
  let waitingTotal = 0

  // Never rejects: whatever goes wrong is logged and dropped.
  async function send(reports, total) {
    try {
      const { subject, html } = contentReportAlertEmail({ reports, total, queueUrl })
      await sendEmail({ to, subject, html })
    } catch (error) {
      console.error('[report-alert] could not send the new-report email:', error?.message || error)
    }
  }

  function deliver() {
    // The timer first: if it cannot be set, nothing has changed and the next report tries again.
    const timer = setTimer(onGapEnd, gapMs)
    // Never hold the process open for an alert.
    if (typeof timer?.unref === 'function') timer.unref()
    gapOpen = true
    const reports = waiting
    const total = waitingTotal
    waiting = []
    waitingTotal = 0
    void send(reports, total)
  }

  // Runs from a timer, where a throw would be an uncaught exception.
  function onGapEnd() {
    gapOpen = false
    try {
      if (waitingTotal === 0) {
        gapMs = minGapMs
        return
      }
      gapMs = Math.min(gapMs * 2, maxGapMs)
      deliver()
    } catch (error) {
      console.error('[report-alert] could not queue the follow-up email:', error?.message || error)
    }
  }

  function notify(report) {
    try {
      waitingTotal += 1
      if (waiting.length < REPORT_ALERT_LISTED) waiting.push(summarize(report))
      if (!gapOpen) deliver()
    } catch (error) {
      console.error('[report-alert] could not queue the new-report email:', error?.message || error)
    }
  }

  return { notify }
}
