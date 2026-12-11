// Minimal transactional email via Resend's HTTP API - no SDK dependency, just
// fetch. Disabled-safe: when RESEND_API_KEY / RESEND_FROM are unset the send is
// skipped and the caller logs the link or code to the server console, so
// local/dev works without an email provider (mirrors the Sentry "disabled
// without DSN" wiring in server.mjs). Used for the advertiser password reset,
// the Purdue email verification codes (issue #181), the two-step sign-in codes
// and the new-report alerts to the moderators (src/reportAlerts.mjs).
//
// CAN-SPAM (issue #116): `sendEmail` is for TRANSACTIONAL messages only -
// password resets and the like. Those need only accurate routing (a real
// `RESEND_FROM`) and an honest subject, which the reset email has; transactional
// mail is exempt from the unsubscribe / physical-address rules. ANY commercial
// or marketing email (announcements, newsletters, promos) MUST append
// `commercialEmailFooter()` below (postal address + unsubscribe) AND honor a
// suppression list before sending - build that unsubscribe/suppression plumbing
// when the first marketing email is actually added.

import { UpstreamError, fetchUpstream } from './upstreamFetch.mjs'

const RESEND_API_URL = 'https://api.resend.com/emails'
const RESEND_TIMEOUT_MS = 10000

/** "j***@purdue.edu": enough to recognise a log line, not enough to identify anyone (#205). */
export function maskEmail(address) {
  const s = String(address ?? '')
  const at = s.indexOf('@')
  if (at <= 0) return s ? '***' : ''
  return `${s[0]}***${s.slice(at)}`
}

export function isEmailConfigured() {
  return Boolean(process.env.RESEND_API_KEY && process.env.RESEND_FROM)
}

/**
 * Send one transactional email. Resolves with { sent:false, skipped:true } when
 * email is not configured (so callers never crash in dev), throws on a real
 * provider error.
 * @param {{ to: string, subject: string, html: string }} message
 */
export async function sendEmail({ to, subject, html }) {
  if (!isEmailConfigured()) {
    console.warn(`[email] RESEND_API_KEY/RESEND_FROM not set - skipping email to ${maskEmail(to)} ("${subject}")`)
    return { sent: false, skipped: true }
  }

  let resp
  try {
    // A deadline so a stalled provider cannot hang the password-reset request (#205).
    resp = await fetchUpstream('Resend', RESEND_API_URL, {
      timeoutMs: RESEND_TIMEOUT_MS,
      init: {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: process.env.RESEND_FROM,
          to: [to],
          subject,
          html,
          // noreply@ is send-only; route replies to a monitored inbox (support@) when set.
          ...(process.env.MAIL_REPLY_TO ? { reply_to: process.env.MAIL_REPLY_TO } : {}),
        }),
      },
    })
  } catch (err) {
    if (err instanceof UpstreamError) {
      throw new Error(err.kind === 'status' ? `Resend send failed (${err.status}): ${err.body}` : `Resend send failed: ${err.message}`)
    }
    throw err
  }
  const data = await resp.json().catch(() => ({}))
  return { sent: true, id: data?.id || null }
}

const escapeHtml = (value) =>
  String(value).replace(/[&<>"']/g, (ch) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]),
  )

/**
 * CAN-SPAM footer required on ANY commercial / marketing email - NOT transactional
 * messages (see the module header). Renders the two footer-level things the law
 * requires: a valid physical postal address (from `MAIL_POSTAL_ADDRESS`) and a
 * working unsubscribe link. Throws if either is missing, so a non-compliant
 * marketing email can't be built. Callers must ALSO honor unsubscribes via a
 * suppression list and clearly identify promotional content - those live with
 * the marketing feature itself (issue #116).
 * @param {{ unsubscribeUrl: string }} opts
 * @returns {string} footer HTML to append to a commercial email body
 */
export function commercialEmailFooter({ unsubscribeUrl } = {}) {
  const postal = process.env.MAIL_POSTAL_ADDRESS
  if (!postal) {
    throw new Error(
      'MAIL_POSTAL_ADDRESS is required for commercial email (CAN-SPAM physical-address rule).',
    )
  }
  if (!unsubscribeUrl || typeof unsubscribeUrl !== 'string') {
    throw new Error('unsubscribeUrl is required for commercial email (CAN-SPAM opt-out rule).')
  }
  return `
<table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
  <tr><td align="center" style="padding:24px 32px;color:#a1a1aa;font-size:12px;line-height:1.6;">
    <p style="margin:0 0 6px;">You're receiving this because you have a BoilerIndy account.</p>
    <p style="margin:0 0 6px;"><a href="${escapeHtml(unsubscribeUrl)}" style="color:#71717a;">Unsubscribe</a> from these emails.</p>
    <p style="margin:0;">${escapeHtml(postal)}</p>
  </td></tr>
</table>`.trim()
}

/**
 * Every BoilerIndy email's design, the one the owner set for the Supabase
 * Magic Link template (Supabase dashboard, Authentication, Emails) so the
 * mail from Supabase and from this server looks alike: a dark top with the app
 * icon, the title, a lead and `middle` (a code box or a button), a gold rule,
 * then a white notice. Takes HTML: escape anything a user typed first. The site
 * name in the footer is text, not a link, so a code email has nothing to click.
 */
function brandedEmail({ title, lead, middle, expires, notice, aside }) {
  return `
<table width="100%" cellpadding="0" cellspacing="0" role="presentation" bgcolor="#f4f4f5" style="background:#f4f4f5;padding:40px 12px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
  <tr><td align="center">
    <table width="480" cellpadding="0" cellspacing="0" role="presentation" style="width:100%;max-width:480px;background:#ffffff;border-radius:20px;overflow:hidden;border:1px solid #e4e4e7;">
      <tr><td align="center" bgcolor="#0b0b0c" style="background-color:#0b0b0c;background-image:linear-gradient(160deg,#2a2112 0%,#0b0b0c 60%);padding:40px 32px 36px;">
        <img src="https://www.boilerindy.app/icons/icon-192.png" width="64" height="64" alt="BoilerIndy" style="display:block;margin:0 auto;width:64px;height:64px;border-radius:16px;border:0;">
        <p style="margin:14px 0 0;font-size:18px;font-weight:700;letter-spacing:-0.3px;color:#D4A84B;">Boiler<span style="color:#ffffff;">Indy</span></p>
        <h1 style="margin:28px 0 8px;font-size:26px;line-height:1.25;font-weight:700;color:#ffffff;">${title}</h1>
        <p style="margin:0 0 28px;font-size:15px;line-height:1.6;color:#a1a1aa;">${lead}</p>
        ${middle}
        <p style="margin:16px 0 0;font-size:13px;line-height:1.5;color:#71717a;">${expires}</p>
      </td></tr>
      <tr><td height="4" bgcolor="#D4A84B" style="height:4px;line-height:4px;font-size:0;background-color:#D4A84B;background-image:linear-gradient(90deg,#B8862E,#F0C75E,#B8862E);">&nbsp;</td></tr>
      <tr><td align="center" style="padding:28px 40px 32px;">
        <p style="margin:0;font-size:14px;line-height:1.6;color:#52525b;">${notice}</p>
        <p style="margin:12px 0 0;font-size:12px;line-height:1.5;color:#a1a1aa;">${aside}</p>
      </td></tr>
    </table>
    <p style="margin:20px 0 0;font-size:12px;line-height:1.6;color:#a1a1aa;">Your Purdue Indianapolis campus companion<br><span style="color:#71717a;font-weight:600;">boilerindy.app</span></p>
  </td></tr>
</table>`.trim()
}

// The code, once, large and spaced with CSS so a copy still pastes as digits.
const codeBox = (code) => `<table width="100%" cellpadding="0" cellspacing="0" role="presentation">
          <tr><td align="center" bgcolor="#16130d" style="background:#16130d;border:1px solid #4a3b1c;border-radius:14px;padding:22px 0;">
            <span style="font-size:40px;font-weight:700;letter-spacing:12px;padding-left:12px;color:#F0C75E;font-family:'SFMono-Regular',Menlo,Consolas,monospace;">${escapeHtml(code)}</span>
          </td></tr>
        </table>`

// A gold button to `url`, already escaped, for an email whose job is a link.
const goldButton = (safeUrl, label) => `<table cellpadding="0" cellspacing="0" role="presentation" align="center"><tr>
          <td align="center" bgcolor="#D4A84B" style="border-radius:12px;background-color:#D4A84B;background-image:linear-gradient(90deg,#B8862E,#F0C75E,#B8862E);">
            <a href="${safeUrl}" style="display:inline-block;padding:14px 32px;font-size:16px;font-weight:700;color:#0b0b0c;text-decoration:none;border-radius:12px;">${label}</a>
          </td>
        </tr></table>`

const pasteLink = (safeUrl) =>
  `If the button doesn't work, paste this link into your browser:<br><span style="font-size:12px;word-break:break-all;color:#a1a1aa;">${safeUrl}</span>`

const NEVER_SHARE = "Never share this code with anyone, even someone who says they're from BoilerIndy."
const RESET_IGNORE = "Didn't ask for this? You can ignore it; your password stays the same."

/** Branded BoilerIndy reset email. Pure - returns the subject + HTML body. */
export function advertiserPasswordResetEmail({ resetUrl, companyName }) {
  const safeUrl = escapeHtml(resetUrl)
  const hi = companyName ? `Hi ${escapeHtml(companyName)}, we` : 'We'
  const subject = 'Reset your BoilerIndy advertiser password'
  const html = brandedEmail({
    title: 'Reset your password',
    lead: `${hi} got a request to reset the password for your BoilerIndy advertiser account.`,
    middle: goldButton(safeUrl, 'Reset password'),
    expires: 'Expires in 1 hour',
    notice: pasteLink(safeUrl),
    aside: RESET_IGNORE,
  })
  return { subject, html }
}

/**
 * The emails Supabase Auth sends itself, from the templates pasted into its
 * dashboard (Authentication, Emails, Templates), in the same design as the
 * API's. `pnpm run docs:email-templates` writes them to
 * docs/supabase-email-templates/ to paste; the {{ }} values are Supabase's.
 * "Expires in 1 hour" is the dashboard's Email OTP Expiration, 3600 seconds.
 * - magicLink: the emailed code to an address with an account (both clients'
 *   "Email me a code instead"). A code only, no link.
 * - confirmSignup: the same code to a new address, and the link the app's
 *   password sign-up waits for ("Check your email to confirm your account").
 * - resetPassword: the link of Forgot password, on the website and in the app.
 */
export function supabaseEmailTemplates() {
  const code = codeBox('{{ .Token }}')
  const url = '{{ .ConfirmationURL }}'
  return {
    magicLink: {
      subject: 'Your BoilerIndy sign-in code',
      html: brandedEmail({
        title: "Here's your sign-in code",
        lead: 'Enter it in BoilerIndy to sign in.',
        middle: code,
        expires: 'Expires in 1 hour',
        notice: NEVER_SHARE,
        aside: "Didn't ask for this? You can ignore it; nothing changes on your account.",
      }),
    },
    confirmSignup: {
      subject: 'Confirm your BoilerIndy account',
      html: brandedEmail({
        title: 'Welcome to BoilerIndy',
        lead: 'Enter this code in BoilerIndy, or press the button, to finish making your account.',
        middle: `${code}
        <div style="height:20px;line-height:20px;font-size:0;">&nbsp;</div>
        ${goldButton(url, 'Confirm my email')}`,
        expires: 'Expires in 1 hour',
        notice: NEVER_SHARE,
        aside: "Didn't sign up for BoilerIndy? You can ignore this email.",
      }),
    },
    resetPassword: {
      subject: 'Reset your BoilerIndy password',
      html: brandedEmail({
        title: 'Reset your password',
        lead: 'We got a request to reset the password for your BoilerIndy account.',
        middle: goldButton(url, 'Choose a new password'),
        expires: 'Expires in 1 hour',
        notice: pasteLink(url),
        aside: RESET_IGNORE,
      }),
    },
  }
}

/**
 * The Purdue email verification code (issue #181). Pure - returns the subject
 * + HTML body: the code once and no link, so there is nothing to click in a
 * look-alike message.
 */
export function purdueVerificationEmail({ code }) {
  const subject = 'Your BoilerIndy verification code'
  const html = brandedEmail({
    title: "Here's your verification code",
    lead: 'Enter it in BoilerIndy to link this Purdue email to your account.',
    middle: codeBox(code),
    expires: 'Expires in 10 minutes',
    notice: NEVER_SHARE,
    aside: 'If you did not ask for this, ignore it; nothing changes on your account.',
  })
  return { subject, html }
}

/**
 * The two-step sign-in code (src/twoFactor.mjs). Pure - returns the subject +
 * HTML body, with the code once. Its own two lines: this code expires in 10
 * minutes, and it is only sent after the right password, so "if this wasn't
 * you" points to changing it rather than to ignoring the email.
 */
export function signInCodeEmail({ code }) {
  const subject = 'Your BoilerIndy sign-in code'
  const html = brandedEmail({
    title: "Here's your sign-in code",
    lead: 'Enter it in BoilerIndy to sign in.',
    middle: codeBox(code),
    expires: 'Expires in 10 minutes',
    notice: NEVER_SHARE,
    aside: "If this wasn't you, someone may know your password: change it in Settings.",
  })
  return { subject, html }
}

/** The reporter's note is cut to this many characters in the alert; the queue shows all 500. */
export const REPORT_ALERT_NOTE_CHARS = 200

// One line of free text for a message body: whitespace folded, then cut on a
// character boundary (not mid surrogate pair) with "..." marking the cut.
function shortNote(value, limit = REPORT_ALERT_NOTE_CHARS) {
  const chars = [...String(value ?? '').replace(/\s+/g, ' ').trim()]
  return chars.length > limit ? `${chars.slice(0, limit - 3).join('')}...` : chars.join('')
}

/**
 * The heads-up the moderators get when students report something (issue #192,
 * built and throttled by src/reportAlerts.mjs). Pure: returns the subject and
 * HTML body. Each report shows what was reported, the reason and the reporter's
 * note cut short, and the one link opens the admin queue. It never names the
 * reporter or the author and never quotes the content, so a forwarded copy
 * shows nothing the queue does not. Internal mail to the team's own inbox, so
 * no CAN-SPAM footer.
 *
 * @param {{ reports: Array<{ targetLabel: string, reasonLabel: string, note?: string }>,
 *   total?: number, queueUrl: string }} input `reports` is what to list (a few,
 *   oldest first); `total` is how many new reports the message stands for, more
 *   than `reports.length` when only the first few are listed
 */
export function contentReportAlertEmail({ reports = [], total, queueUrl }) {
  const count = Math.max(1, Number(total) || 0, reports.length)
  const first = reports[0]
  const subject = (
    count === 1
      ? `New BoilerIndy report${first ? `: ${first.targetLabel}, ${first.reasonLabel}` : ''}`
      : `${count} new BoilerIndy reports to review`
  ).replace(/\s+/g, ' ')
  const heading = count === 1 ? `A ${String(first?.targetLabel ?? 'post').toLowerCase()} was reported` : `${count} new reports`
  const lead =
    count === 1
      ? 'Open the report queue to read it, then take it down, resolve it or dismiss it.'
      : `They came in since the last alert. ${
          reports.length < count ? `The first ${reports.length} are listed here, and the queue has the rest.` : 'They are listed here.'
        }`
  const safeUrl = escapeHtml(queueUrl)
  const rows = reports
    .map((report) => {
      const note = shortNote(report.note)
      return `
        <tr><td style="padding:14px 0;border-top:1px solid #f4f4f5;">
          <p style="margin:0;font-size:15px;font-weight:600;color:#18181b;">${escapeHtml(report.targetLabel)}</p>
          <p style="margin:4px 0 0;font-size:14px;line-height:1.5;color:#52525b;">Reason: ${escapeHtml(report.reasonLabel)}</p>
          <p style="margin:4px 0 0;font-size:14px;line-height:1.5;color:#52525b;overflow-wrap:anywhere;word-break:break-word;">${note ? `Note: ${escapeHtml(note)}` : 'No note.'}</p>
        </td></tr>`
    })
    .join('')
  const html = `
<table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="background:#f4f4f5;padding:32px 0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
  <tr><td align="center">
    <table width="480" cellpadding="0" cellspacing="0" role="presentation" style="background:#ffffff;border-radius:12px;overflow:hidden;border:1px solid #e4e4e7;">
      <tr><td style="background:#000000;padding:24px 32px;">
        <span style="color:#D4A84B;font-size:22px;font-weight:700;letter-spacing:-0.5px;">Boiler<span style="color:#ffffff;">Indy</span></span>
        <span style="color:#a1a1aa;font-size:12px;margin-left:8px;">Moderation</span>
      </td></tr>
      <tr><td style="padding:32px;">
        <h1 style="margin:0 0 12px;font-size:20px;color:#18181b;">${escapeHtml(heading)}</h1>
        <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#52525b;">${escapeHtml(lead)}</p>
        <table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="margin:0 0 24px;">${rows}
        </table>
        <table cellpadding="0" cellspacing="0" role="presentation"><tr>
          <td style="border-radius:8px;background:#D4A84B;">
            <a href="${safeUrl}" style="display:inline-block;padding:13px 28px;font-size:15px;font-weight:600;color:#000000;text-decoration:none;border-radius:8px;">Open the report queue</a>
          </td>
        </tr></table>
        <p style="margin:24px 0 0;font-size:13px;line-height:1.6;color:#71717a;">If the button doesn't work, paste this link into your browser:</p>
        <p style="margin:6px 0 0;font-size:12px;word-break:break-all;color:#a1a1aa;">${safeUrl}</p>
      </td></tr>
      <tr><td style="padding:20px 32px;border-top:1px solid #f4f4f5;">
        <p style="margin:0;font-size:12px;line-height:1.5;color:#a1a1aa;">Every open report should get a look within 24 hours. Alerts are spaced out so a burst of reports does not fill this inbox; the queue always lists every report.</p>
      </td></tr>
    </table>
    <p style="margin:16px 0 0;font-size:11px;color:#a1a1aa;">BoilerIndy</p>
  </td></tr>
</table>`.trim()
  return { subject, html }
}

/** Convenience: build + send the advertiser reset email in one call. */
export function sendAdvertiserPasswordResetEmail({ to, resetUrl, companyName }) {
  const { subject, html } = advertiserPasswordResetEmail({ resetUrl, companyName })
  return sendEmail({ to, subject, html })
}
