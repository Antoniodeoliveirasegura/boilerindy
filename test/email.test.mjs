// CAN-SPAM guardrail tests (issue #116). The commercial footer must refuse to
// render without the legally required physical address + unsubscribe link, so a
// non-compliant marketing email can't be built. The transactional reset email is
// checked for an honest subject (its only CAN-SPAM obligation).

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import {
  commercialEmailFooter,
  advertiserPasswordResetEmail,
  purdueVerificationEmail,
  signInCodeEmail,
  supabaseEmailTemplates,
  contentReportAlertEmail,
  REPORT_ALERT_NOTE_CHARS,
} from '../src/email.mjs'
import { TEMPLATES_DIR, renderTemplateFiles } from '../scripts/supabase-email-templates.mjs'

// The Supabase templates are pasted into its dashboard from these files, so
// they must match the code, and each must carry what its flow needs.
test('the committed Supabase email templates match the code', () => {
  const dir = fileURLToPath(new URL(`../${TEMPLATES_DIR}/`, import.meta.url))
  const generated = renderTemplateFiles()
  assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith('.html')).sort(), Object.keys(generated).sort())
  for (const [file, body] of Object.entries(generated)) {
    assert.equal(readFileSync(dir + file, 'utf8'), body, `${TEMPLATES_DIR}/${file} is behind the code: run pnpm run docs:email-templates`)
  }
})

test('Supabase templates: the code where a client asks for one, the link where a client waits for one', () => {
  const { magicLink, confirmSignup, resetPassword } = supabaseEmailTemplates()
  // Magic Link: the code both clients type, and nothing to click.
  assert.equal(magicLink.html.split('{{ .Token }}').length - 1, 1)
  assert.doesNotMatch(magicLink.html, /<a\s|href=|ConfirmationURL/)
  // Confirm signup: the code for a new address, and the link the app's password sign-up waits for.
  assert.equal(confirmSignup.html.split('{{ .Token }}').length - 1, 1)
  assert.match(confirmSignup.html, /<a href="\{\{ \.ConfirmationURL \}\}"[^>]*>Confirm my email<\/a>/)
  // Reset Password: the link, as a button and to paste.
  assert.equal(resetPassword.html.split('{{ .ConfirmationURL }}').length - 1, 2)
  assert.doesNotMatch(resetPassword.html, /Token/)
  for (const { subject, html } of [magicLink, confirmSignup, resetPassword]) {
    assert.match(subject, /BoilerIndy/)
    assert.match(html, /<img src="https:\/\/www\.boilerindy\.app\/icons\/icon-192\.png"/)
    assert.match(html, />Expires in 1 hour</)
  }
})

test('commercialEmailFooter throws without a postal address (CAN-SPAM)', () => {
  delete process.env.MAIL_POSTAL_ADDRESS
  assert.throws(
    () => commercialEmailFooter({ unsubscribeUrl: 'https://boilerindy.app/u/abc' }),
    /MAIL_POSTAL_ADDRESS/,
  )
})

test('commercialEmailFooter throws without an unsubscribe link (CAN-SPAM)', () => {
  process.env.MAIL_POSTAL_ADDRESS = '123 Test St, Indianapolis, IN 46202'
  assert.throws(() => commercialEmailFooter({}), /unsubscribeUrl/)
})

test('commercialEmailFooter includes the postal address and unsubscribe link', () => {
  process.env.MAIL_POSTAL_ADDRESS = '123 Test St, Indianapolis, IN 46202'
  const html = commercialEmailFooter({ unsubscribeUrl: 'https://boilerindy.app/u/abc' })
  assert.match(html, /123 Test St, Indianapolis, IN 46202/)
  assert.match(html, /https:\/\/boilerindy\.app\/u\/abc/)
  assert.match(html, /unsubscribe/i)
})

test('transactional reset email has an honest, non-deceptive subject', () => {
  const { subject } = advertiserPasswordResetEmail({ resetUrl: 'https://x', companyName: 'Acme' })
  assert.match(subject, /reset/i)
  assert.match(subject, /password/i)
})

test('reset email: the button and the pasteable link both go to the reset URL, and the company name is escaped', () => {
  const resetUrl = 'https://www.boilerindy.app/advertiser/reset?token=a&b'
  const { html } = advertiserPasswordResetEmail({ resetUrl, companyName: '<b>Acme</b>' })
  assert.equal(html.split('https://www.boilerindy.app/advertiser/reset?token=a&amp;b').length - 1, 2)
  assert.match(html, /<a href="https:\/\/www\.boilerindy\.app\/advertiser\/reset\?token=a&amp;b"[^>]*>Reset password<\/a>/)
  assert.match(html, /Hi &lt;b&gt;Acme&lt;\/b&gt;, we got a request/)
  assert.match(html, />Expires in 1 hour</)
  assert.match(html, /<img src="https:\/\/www\.boilerindy\.app\/icons\/icon-192\.png"/)
  assert.match(advertiserPasswordResetEmail({ resetUrl }).html, />We got a request/)
})

// Issue #181: the verification code email is transactional too. Its subject
// says what it is, and the code is in the body exactly once, with no link.
test('Purdue verification email: honest subject, the code once, no link', () => {
  const { subject, html } = purdueVerificationEmail({ code: '042917' })
  assert.equal(subject, 'Your BoilerIndy verification code')
  assert.equal(html.split('042917').length - 1, 1)
  assert.doesNotMatch(subject, /042917/)
  assert.match(html, />Expires in 10 minutes</)
  assert.match(html, /If you did not ask for this, ignore it; nothing changes on your account\./)
  assert.doesNotMatch(html, /<a\s|href=/i)
})

// The two-step code wears the Supabase code email's design (the app icon, the
// gold code box), with its own expiry and its own "if this wasn't you".
test('sign-in code email: honest subject, the code once, the Supabase code email design', () => {
  const { subject, html } = signInCodeEmail({ code: '739451' })
  assert.equal(subject, 'Your BoilerIndy sign-in code')
  assert.doesNotMatch(subject, /739451/)
  assert.equal(html.split('739451').length - 1, 1)
  assert.match(html, /<img src="https:\/\/www\.boilerindy\.app\/icons\/icon-192\.png"/)
  assert.match(html, /Here's your sign-in code/)
  assert.match(html, />Expires in 10 minutes</)
  assert.match(html, /Never share this code with anyone, even someone who says they're from BoilerIndy\./)
  assert.match(html, /If this wasn't you, someone may know your password: change it in Settings\./)
  assert.match(html, /Your Purdue Indianapolis campus companion/)
  assert.doesNotMatch(html, /<a\s|href=/i)
})

// The moderators' new-report alert (src/reportAlerts.mjs): what was reported,
// why, and the reporter's note cut short, with one link to the admin queue.
const QUEUE_URL = 'https://www.boilerindy.app/admin/reports'
// An en or em dash, built from char codes (as scripts/lib/conventions.mjs does) so this file holds none.
const DASHES = new RegExp('[' + String.fromCharCode(0x2013, 0x2014) + ']')

test('report alert: one report names its type and reason in the subject and links to the queue', () => {
  const { subject, html } = contentReportAlertEmail({
    reports: [{ targetLabel: 'Marketplace listing', reasonLabel: 'Scam or fraud', note: 'asked for a deposit' }],
    queueUrl: QUEUE_URL,
  })
  assert.equal(subject, 'New BoilerIndy report: Marketplace listing, Scam or fraud')
  assert.match(html, /A marketplace listing was reported/)
  assert.match(html, /Reason: Scam or fraud/)
  assert.match(html, /Note: asked for a deposit/)
  assert.match(html, /Open the report queue/)
  assert.equal(html.split(`href="${QUEUE_URL}"`).length - 1, 1, 'one button, one link')
})

test('report alert: no note reads as no note; a long one is folded to one line and cut to 200 characters', () => {
  const none = contentReportAlertEmail({ reports: [{ targetLabel: 'User', reasonLabel: 'Spam', note: '   ' }], queueUrl: QUEUE_URL })
  assert.match(none.html, /No note\./)
  assert.doesNotMatch(none.html, /Note:/)

  const long = contentReportAlertEmail({
    reports: [{ targetLabel: 'User', reasonLabel: 'Spam', note: `first line\n\n   second\tline ${'x'.repeat(400)}` }],
    queueUrl: QUEUE_URL,
  })
  const shown = /Note: ([^<]*)</.exec(long.html)[1]
  assert.match(long.html, /overflow-wrap:anywhere/, 'an unbroken run wraps instead of stretching the card')
  assert.ok(shown.startsWith('first line second line xxx'), 'whitespace folds to single spaces')
  assert.equal([...shown].length, REPORT_ALERT_NOTE_CHARS)
  assert.ok(shown.endsWith('...'))

  // A cut inside an emoji drops the whole character, never half of it.
  const emoji = contentReportAlertEmail({
    reports: [{ targetLabel: 'User', reasonLabel: 'Spam', note: `${'a'.repeat(196)}${'\u{1F600}'.repeat(10)}` }],
    queueUrl: QUEUE_URL,
  })
  const emojiShown = /Note: ([^<]*)</.exec(emoji.html)[1]
  assert.equal([...emojiShown].length, REPORT_ALERT_NOTE_CHARS)
  assert.doesNotMatch(emojiShown, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/, 'no lone surrogate')
})

test('report alert: labels and the note are escaped, so a report cannot put markup in a moderator inbox', () => {
  const { html } = contentReportAlertEmail({
    reports: [
      {
        targetLabel: 'Lost & Found item',
        reasonLabel: 'Something else',
        note: '<script>alert(1)</script> <a href="https://evil.example">click</a> & "quotes"',
      },
    ],
    queueUrl: QUEUE_URL,
  })
  assert.doesNotMatch(html, /<script/)
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/)
  assert.match(html, /Lost &amp; Found item/)
  assert.deepEqual([...html.matchAll(/href="([^"]*)"/g)].map((match) => match[1]), [QUEUE_URL], 'the queue is the only link')
})

test('report alert: several reports say how many, list the first few, and use no em or en dash', () => {
  const { subject, html } = contentReportAlertEmail({
    reports: [
      { targetLabel: 'Board post', reasonLabel: 'Spam', note: 'one' },
      { targetLabel: 'User', reasonLabel: 'Harassment', note: 'two' },
    ],
    total: 7,
    queueUrl: QUEUE_URL,
  })
  assert.equal(subject, '7 new BoilerIndy reports to review')
  assert.match(html, />7 new reports</)
  assert.match(html, /The first 2 are listed here, and the queue has the rest\./)
  assert.doesNotMatch(subject + html, DASHES)
})
