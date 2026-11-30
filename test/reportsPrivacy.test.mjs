import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'

// The Privacy page's "Reports and blocking" section promises things only the
// database and the routes can keep: a report is deleted with the account that
// filed it, nothing a student can call returns who filed one, and a block goes
// when either account does. The Delete account page repeats the two cascades in
// its "What gets deleted" list. (The 12 month window for a closed report is
// pinned to its job in test/retentionJobs.test.mjs.) These tests pin each
// promise to the code, the way that file pins the analytics window, so a change
// to the code has to change the policy with it (see docs/moderation.md, "What
// the Privacy page says").

const ROOT = new URL('../', import.meta.url)
const read = (path) => readFileSync(new URL(path, ROOT), 'utf8')
// The pages wrap their text across lines, so compare it with the whitespace folded.
const policy = read('boilerindy-react/src/pages/Privacy.tsx').replace(/\s+/g, ' ')
const deletePage = read('boilerindy-react/src/pages/DeleteAccount.tsx').replace(/\s+/g, ' ')

// The columns of one CREATE TABLE statement: everything up to its closing ");".
function columnsOf(sql, table) {
  const match = sql.match(new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\(([\\s\\S]*?)\\n\\);`))
  assert.ok(match, `${table} is not created in its schema file`)
  return match[1]
}

// Every .mjs file under a folder (a trailing slash), as a path from the repo root.
function sourceFiles(dir) {
  const files = []
  for (const entry of readdirSync(new URL(dir, ROOT), { withFileTypes: true })) {
    if (entry.isDirectory()) files.push(...sourceFiles(`${dir}${entry.name}/`))
    else if (entry.name.endsWith('.mjs')) files.push(`${dir}${entry.name}`)
  }
  return files
}

test('a report is deleted with the account that filed it, and outlives what it was about', () => {
  const reports = columnsOf(read('db/supabase-report-and-block.sql'), 'content_reports')
  assert.match(reports, /reporter_id\s+UUID NOT NULL REFERENCES users\(id\) ON DELETE CASCADE/)
  // No foreign key on the target: it lives in seven tables, and a report must
  // outlive a purged one.
  assert.match(reports, /target_id\s+UUID NOT NULL,/)
  // A listing report is also stored here, which drives the automatic hide.
  const listing = columnsOf(read('db/supabase-marketplace.sql'), 'marketplace_reports')
  assert.match(listing, /reporter_id UUID NOT NULL REFERENCES users\(id\) ON DELETE CASCADE/)
  assert.match(
    policy,
    /It is also deleted with the account that filed it, and removing the content it was about does not delete it\./,
  )
  // The Delete account page lists the reports a student filed among what goes.
  assert.match(deletePage, /the reports you filed about other students or their posts/)
})

test('a block is deleted with either account, and by unblocking', () => {
  const blocks = columnsOf(read('db/supabase-report-and-block.sql'), 'blocked_users')
  assert.match(blocks, /blocker_id UUID NOT NULL REFERENCES users\(id\) ON DELETE CASCADE/)
  assert.match(blocks, /blocked_id UUID NOT NULL REFERENCES users\(id\) ON DELETE CASCADE/)
  assert.match(read('src/routes/blocks.mjs'), /router\.delete\('\/api\/me\/blocks\/:userId'/)
  assert.match(policy, /the block is deleted when you unblock them or when either account is deleted\./)
  // The Delete account page lists the students a student blocked among what goes.
  assert.match(deletePage, /the students you blocked/)
})

test('no server code deletes a report, so the retention job is the only delete', () => {
  // Reports are inserted, read by the admin queue and closed with a status. A
  // closed one is deleted by the job in db/supabase-retention.sql, which
  // test/retentionJobs.test.mjs pins to the window the policy states; no job
  // prunes the block list, so a block goes only as the policy says.
  assert.doesNotMatch(read('db/supabase-retention.sql'), /blocked_users/)
  const files = ['server.mjs', ...sourceFiles('src/'), ...sourceFiles('scripts/')]
  for (const file of files) {
    assert.doesNotMatch(read(file), /from\('content_reports'\)[^;]{0,200}\.delete\(/, `${file} deletes from content_reports`)
  }
})

test('only the admin queue reads reports, so nothing a student can call returns who filed one', () => {
  const readers = sourceFiles('src/').filter((file) => /from\('content_reports'\)\s*\.select\(/.test(read(file)))
  assert.deepEqual(readers, ['src/routes/adminReports.mjs'])
  assert.match(read('src/routes/adminReports.mjs'), /router\.get\('\/api\/admin\/reports', requireAuth, requireAdmin,/)
  assert.match(policy, /Only BoilerIndy administrators can read reports\./)
})
