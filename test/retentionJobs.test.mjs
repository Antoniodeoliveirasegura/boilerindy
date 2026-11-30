import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// Issue #528 - the Privacy page promises raw usage analytics are kept at most
// 12 months, and nothing deleted them: docs/analytics.md asked the owner to run
// the DELETE by hand. db/supabase-retention.sql schedules the deletes; these
// tests pin each job to its table and window, and the analytics and report
// windows to the ones the Privacy page states.

const ROOT = new URL('../', import.meta.url)
const read = (path) => readFileSync(new URL(path, ROOT), 'utf8')
const sql = read('db/supabase-retention.sql')

// Every select cron.schedule('<name>', '<cron>', $$<command>$$); in the file.
const jobs = [...sql.matchAll(/select cron\.schedule\(\s*'([^']+)',\s*'([^']+)',[^$]*\$\$([\s\S]*?)\$\$\s*\);/g)].map(
  ([, name, schedule, command]) => ({ name, schedule, command: command.trim() }),
)

test('schedules one job per table, each deleting only rows past its window', () => {
  assert.deepEqual(
    jobs.map((j) => j.name),
    [
      'boilerindy-retention-analytics',
      'boilerindy-retention-push-deliveries',
      'boilerindy-retention-sessions',
      'boilerindy-retention-push-tickets',
      'boilerindy-retention-campus-alert-messages',
      'boilerindy-retention-campus-alert-incidents',
      'boilerindy-retention-live-activities',
      'boilerindy-retention-content-reports',
      'boilerindy-retention-marketplace-reports',
      'boilerindy-retention-cron-history',
    ],
  )
  assert.deepEqual(
    jobs.map((j) => j.command.replace(/\s+/g, ' ')),
    [
      "DELETE FROM analytics_events WHERE created_at < NOW() - INTERVAL '12 months'",
      "DELETE FROM push_deliveries WHERE sent_at < NOW() - INTERVAL '60 days'",
      'DELETE FROM user_sessions WHERE expire < NOW()',
      // Expo push tickets (issue #550): a receipt is gone from Expo after 24 hours.
      "DELETE FROM push_tickets WHERE sent_at < NOW() - INTERVAL '2 days'",
      // Campus alerts (issue #550, item 9): a year, like the analytics; an
      // incident goes once no message names it.
      "DELETE FROM campus_alert_messages WHERE sent_at < NOW() - INTERVAL '12 months'",
      "DELETE FROM campus_alert_incidents i WHERE i.opened_at < NOW() - INTERVAL '12 months' AND NOT EXISTS (SELECT 1 FROM campus_alert_messages m WHERE m.incident_id = i.id)",
      // Track this bus (issue #550): a day past each activity's 30 minutes.
      "DELETE FROM live_activities WHERE ends_at < NOW() - INTERVAL '1 day'",
      // Reports (issue #192): a closed report goes 12 months after an admin
      // closed it, an open one never; the counter behind a listing's automatic
      // hide goes at 12 months too.
      "DELETE FROM content_reports WHERE status IN ('resolved', 'dismissed') AND COALESCE(resolved_at, created_at) < NOW() - INTERVAL '12 months'",
      "DELETE FROM marketplace_reports WHERE created_at < NOW() - INTERVAL '12 months'",
      "DELETE FROM cron.job_run_details WHERE start_time < NOW() - INTERVAL '7 days'",
    ],
  )
})

test('the analytics window is the one the Privacy page promises, and runs daily', () => {
  assert.match(read('boilerindy-react/src/pages/Privacy.tsx'), /kept at most\s+12 months/)
  const analytics = jobs.find((j) => j.name === 'boilerindy-retention-analytics')
  assert.ok(analytics, 'no analytics retention job')
  assert.match(analytics.command, /INTERVAL '12 months'/)
  // Daily, so no event outlives the promise by more than a day.
  assert.equal(analytics.schedule, '0 4 * * *')
})

test('the report window is the one the Privacy page promises: a closed report goes 12 months after it was closed, an open one never', () => {
  // The page wraps its text across lines, so compare it with the whitespace folded.
  const policy = read('boilerindy-react/src/pages/Privacy.tsx').replace(/\s+/g, ' ')
  assert.match(
    policy,
    /A report stays in the queue until an administrator marks it resolved or dismissed, and is deleted 12 months after that/,
  )

  const queue = jobs.find((j) => j.name === 'boilerindy-retention-content-reports')
  assert.ok(queue, 'no content_reports retention job')
  // Only the two closed states, counted from when an admin closed the report.
  assert.match(queue.command, /status IN \('resolved', 'dismissed'\)/)
  assert.doesNotMatch(queue.command, /'open'/)
  assert.match(queue.command, /COALESCE\(resolved_at, created_at\) < NOW\(\) - INTERVAL '12 months'/)
  // Daily, so no report outlives the promise by more than a day.
  assert.equal(queue.schedule, '50 4 * * *')

  // The counter behind a listing's automatic hide holds the same reporter and
  // note, so it is held to the same year.
  const counter = jobs.find((j) => j.name === 'boilerindy-retention-marketplace-reports')
  assert.ok(counter, 'no marketplace_reports retention job')
  assert.match(counter.command, /created_at < NOW\(\) - INTERVAL '12 months'/)
  assert.equal(counter.schedule, '55 4 * * *')
})

test('the Delete account page gives the same window for a report filed about a deleted account', () => {
  // A report about an account or its posts is not deleted with that account
  // (content_reports.target_id has no foreign key), so the page names it as the
  // one exception, with the window the job keeps.
  const page = read('boilerindy-react/src/pages/DeleteAccount.tsx').replace(/\s+/g, ' ')
  assert.match(
    page,
    /with one exception: a report another student filed about you or something you posted\. It stays until an administrator has closed it and for 12 months after that/,
  )
  const queue = jobs.find((j) => j.name === 'boilerindy-retention-content-reports')
  assert.ok(queue, 'no content_reports retention job')
  assert.match(queue.command, /INTERVAL '12 months'/)
})
