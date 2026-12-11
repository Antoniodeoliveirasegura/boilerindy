import { useEffect, useRef, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { useAuth, type BackendSession } from '../context/AuthContext'
import { useTheme } from '../context/ThemeContext'
import {
  authRequest,
  parseNextPath,
  registerSupabaseUser,
  resolvePostLoginPath,
  type ApiRequestError,
  type SignInResponse,
} from '../lib/authApi'
import {
  isPasskeyCancel,
  passkeyErrorMessage,
  passkeysEnabled,
  sendEmailCode,
  sendPasswordResetEmail,
  signInWithEmail,
  signInWithGoogle,
  signInWithPasskey,
  supabase,
  verifyEmailCode,
} from '../lib/supabase'
import { SERVER_WAKE_DETAIL, SERVER_WAKE_LEAD, useServerWarmup } from '../lib/serverWarmup'
import BrandMark from '../components/BrandMark'
import Icon from '../components/Icons'
import SignInSkeleton from '../components/SignInSkeleton'
import SiteDisclaimer from '../components/SiteDisclaimer'
import SkipLink from '../components/SkipLink'
import StatusBanner from '../components/StatusBanner'
import PageTitle from '../components/PageTitle'

const asideFeatures = [
  ['user', 'Create an account with your email'],
  ['graduation', 'Link Purdue separately inside setup'],
  ['calendar', 'Import class data from sources you connect'],
  ['lock', 'Sign-in handled by Supabase'],
]

// 'signin' and 'signup' are the API's second step after a password; 'code' is
// a Supabase code asked for with no password (issue #638).
type PendingCode = { email: string; flow: 'signin' | 'signup' | 'code' }
type CodeState = 'entering' | 'verifying' | 'incorrect' | 'connection' | 'verified'

const WRONG_EMAIL_CODE = 'That code is wrong or has expired. Check it, or send a new one.'

/** A sentence for a Supabase emailed-code failure. */
function emailCodeMessage(error: unknown, fallback: string) {
  const code = (error as { code?: unknown } | null)?.code
  if (code === 'otp_expired') return WRONG_EMAIL_CODE
  if (code === 'over_email_send_rate_limit') return 'Too many codes for this email. Wait a minute, then send a new one.'
  return error instanceof Error && error.message ? error.message : fallback
}

// The two-step code's length (CODE_LENGTH in src/twoFactor.mjs), and the
// shortest code Supabase emails.
const CODE_LENGTH = 6
// Supabase's emailed code (issue #638) is as long as the dashboard's Email OTP
// Length, 6 to 10, a setting this page cannot read: the field takes any of them.
const EMAIL_CODE_MAX = 10
// How long the Verified check shows before the sign-in moves on.
const VERIFIED_PAUSE_MS = 700

// The code step's corner art: the five campus lines of the landing's line map,
// outermost first, bending round the column's corner as one bundle.
const CORNER_LINES = [
  'var(--color-cls-sub)',
  'var(--color-dining-color)',
  'var(--color-map-color)',
  'var(--color-bus-title)',
  'var(--color-events-color)',
]

function CornerLines({ className }: { className: string }) {
  return (
    <svg viewBox="0 0 240 140" className={className} focusable="false">
      <g fill="none" strokeWidth="8" strokeLinecap="round">
        {CORNER_LINES.map((stroke, i) => {
          const r = 72 - i * 12
          return <path key={stroke} d={`M${150 - r} -8 V40 A${r} ${r} 0 0 0 150 ${40 + r} H248`} style={{ stroke }} />
        })}
      </g>
    </svg>
  )
}

export default function Login() {
  const { user, loading, hasStoredSession, onboarding, establishSession, applySession } = useAuth()
  const { dark, toggleTheme } = useTheme()
  const serverWaking = useServerWarmup().status === 'slow'
  const [searchParams] = useSearchParams()
  const navigate = useNavigate()

  // Seed the active tab from ?tab=signup so deep links (e.g. the privacy page's
  // context-aware "Back to sign up" link, issue #56) land on the signup tab.
  const [tab, setTab] = useState(() => (searchParams.get('tab') === 'signup' ? 'signup' : 'signin'))
  const [forgotMode, setForgotMode] = useState(false)
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [pwVisible, setPwVisible] = useState(false)
  const [rememberMe, setRememberMe] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [oauthSubmitting, setOauthSubmitting] = useState(false)
  const [passkeySubmitting, setPasskeySubmitting] = useState(false)
  const [sendingCode, setSendingCode] = useState(false)
  // Seed banners from the redirect URL once at mount. These arrive via a CAS
  // redirect, so reading them in the initializer (instead of a setState-in-effect)
  // is both correct and avoids the cascading-render lint warning.
  const [banner, setBanner] = useState(() => {
    const error = searchParams.get('error')
    if (!error) return ''
    const messages: Record<string, string> = {
      'cas-config': 'Purdue linking is not configured yet on the backend.',
      'missing-ticket': 'Purdue CAS did not return a ticket. Try again from setup.',
      'cas-validation': 'Purdue CAS could not validate the identity. Try again from setup.',
      'oauth-error': 'Google sign-in could not be completed. Please try again.',
      'sign-out-failed':
        'Sign-out could not reach the server, so this device may still be signed in. On a shared computer, reconnect, reload this page and sign out again.',
    }
    return messages[error] || 'Authentication could not be completed.'
  })
  const [successBanner, setSuccessBanner] = useState(() => {
    const message = searchParams.get('message')
    if (!message) return ''
    const allowed: Record<string, string> = {
      'password-reset-sent': 'If an account exists for that email, a reset link is on the way. Check your inbox.',
      'signed-out': 'You have been signed out.',
      'session-expired': 'Your session expired. Please sign in again.',
    }
    return allowed[message] || ''
  })
  const [fieldErr, setFieldErr] = useState<Record<string, string>>({})
  // Set once the password checks out and the server has emailed a code.
  const [pendingCode, setPendingCode] = useState<PendingCode | null>(null)
  const [code, setCode] = useState('')
  // Off by default, like Remember me: students sign in on shared lab and
  // library computers, where a trusted device would skip the code for a month.
  const [trustDevice, setTrustDevice] = useState(false)
  const [resending, setResending] = useState(false)
  const [codeState, setCodeState] = useState<CodeState>('entering')
  // The code step's feedback line, read out by its live region.
  const [codeNote, setCodeNote] = useState('')
  const codeInput = useRef<HTMLInputElement>(null)
  // Set while a verify is out: the code sends itself on the last digit, and
  // typing, paste and autofill can land in one tick, before state catches up.
  const verifying = useRef(false)
  // Destinations come from the router's copy of this page's URL, never
  // window.location: the navigate that ends a sign-in replaces the address at
  // once, so window.location had already lost ?next by the time the session
  // re-rendered this page, and the redirect below sent every redirected
  // sign-in to /dashboard (or /setup).
  const search = searchParams.toString()
  // Set while a sign-in or sign-up on this page is finishing: that flow picks
  // the destination itself, so the redirect below must not race it.
  const finishing = useRef(false)
  // The field to focus once the render that mounts it lands. Swapping forms
  // unmounts the button that had focus ("Forgot password?", "Back to sign in",
  // "Use a different account") and a submit is disabled while it runs, so focus
  // fell to the page and a screen reader heard nothing of the new form or the
  // error. Each of those paths names the field to move to instead.
  // State, not a ref: React flushes the previous render's pending effects before
  // it renders a click's update, so a ref set in the click handler was read and
  // cleared by that older effect while the old form was still on screen, and
  // focus fell to the page (a flaky Login test under load). A new object per
  // request, so asking for the same field twice moves focus twice.
  const [focusRequest, setFocusRequest] = useState<{ id: string } | null>(null)
  const focusField = (id: string | null) => setFocusRequest(id ? { id } : null)
  useEffect(() => {
    if (focusRequest) document.getElementById(focusRequest.id)?.focus()
  }, [focusRequest])

  useEffect(() => {
    if (loading || !user || finishing.current) return
    // Already signed in (e.g. the installed app opening on /login): skip the
    // setup screen when a schedule source is already connected.
    navigate(resolvePostLoginPath(search, onboarding, user), { replace: true })
  }, [loading, user, onboarding, navigate, search])

  function clearErrors() {
    setBanner('')
    setSuccessBanner('')
    setFieldErr({})
  }

  // Show field errors and put focus on the first one, in form order, so its
  // message (tied to it by aria-describedby) is read out.
  function showFieldErrors(next: Record<string, string>) {
    setFieldErr(next)
    focusField(['name', 'email', 'password', 'confirm'].find((field) => next[field]) ?? null)
  }

  // Hands off to Supabase, which redirects the browser to Google and back to
  // /auth/callback. On success this page unmounts mid-flight, so the spinner is
  // only ever cleared on failure.
  async function handleGoogleSignIn() {
    clearErrors()
    setOauthSubmitting(true)
    try {
      // Only an explicit ?next survives the round-trip; without one the callback
      // resolves setup-vs-dashboard from the onboarding state it gets back.
      const next = searchParams.get('next')
      if (next) sessionStorage.setItem('postAuthNext', next)
      else sessionStorage.removeItem('postAuthNext')
      await signInWithGoogle()
    } catch (error) {
      sessionStorage.removeItem('postAuthNext')
      setBanner(error instanceof Error ? error.message : 'Google sign-in failed. Please try again.')
      setOauthSubmitting(false)
    }
  }

  // A passkey the browser offers (issue #446): no email is typed. Supabase
  // checks it and hands this browser a session, which supabase-sync turns
  // into the backend session the same way Google's does. A passkey counts as
  // both steps, so no code follows (PASSKEY_SIGN_IN on the API).
  async function handlePasskeySignIn() {
    clearErrors()
    setPasskeySubmitting(true)
    try {
      // Set first: Supabase's SIGNED_IN listener can sign the context in
      // before signInWithPasskey resolves, and this flow picks the destination.
      finishing.current = true
      await signInWithPasskey()
      const signedIn = await establishSession()
      if (!signedIn) {
        // The API refused the passkey's session (PASSKEY_SIGN_IN off, or the
        // server is down): drop it so it cannot sign this browser in later.
        finishing.current = false
        await supabase.auth.signOut({ scope: 'local' }).catch(() => {})
        setBanner('Could not finish signing in with your passkey. Sign in with your email or Google.')
        return
      }
      navigate(resolvePostLoginPath(search, signedIn.onboarding, signedIn.user), { replace: true })
    } catch (error) {
      finishing.current = false
      if (!isPasskeyCancel(error)) {
        setBanner(passkeyErrorMessage(error, 'Could not sign in with a passkey. Try again or sign in another way.'))
      }
    } finally {
      setPasskeySubmitting(false)
    }
  }

  // Issue #638: a code to any address, with no password, as in the app.
  // Supabase sends it and makes the account for a new address; Create account
  // sends the name typed with it.
  async function handleSendEmailCode() {
    clearErrors()
    const signup = tab === 'signup'
    const nextErr: Record<string, string> = {}
    if (signup && !name.trim()) nextErr.name = 'Please enter your name.'
    if (!email.trim() || !email.includes('@')) nextErr.email = 'Please enter a valid email.'
    if (Object.keys(nextErr).length > 0) {
      showFieldErrors(nextErr)
      return
    }
    setSendingCode(true)
    try {
      await sendEmailCode(email.trim(), signup ? name.trim() : undefined)
      setPendingCode({ email: email.trim(), flow: 'code' })
    } catch (error) {
      setBanner(emailCodeMessage(error, 'Could not send a code. Please try again.'))
    } finally {
      setSendingCode(false)
    }
  }

  async function handleForgotSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    clearErrors()
    if (!email.trim() || !email.includes('@')) {
      showFieldErrors({ email: 'Please enter a valid email.' })
      return
    }
    setSubmitting(true)
    try {
      await sendPasswordResetEmail(email.trim())
      // Supabase succeeds for unknown emails too, so this never leaks accounts.
      setSuccessBanner('If an account exists for that email, a reset link is on the way. Check your inbox.')
    } catch (error) {
      setBanner(error instanceof Error ? error.message : 'Could not send a reset link. Please try again.')
    } finally {
      setSubmitting(false)
    }
  }

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    clearErrors()

    const nextErr: Record<string, string> = {}
    let valid = true

    if (tab === 'signup') {
      if (!name.trim()) {
        nextErr.name = 'Please enter your name.'
        valid = false
      }
      if (!email.trim() || !email.includes('@')) {
        nextErr.email = 'Please enter a valid email.'
        valid = false
      }
      if (password.length < 8) {
        nextErr.password = 'Password must be at least 8 characters.'
        valid = false
      }
      if (password !== confirm) {
        nextErr.confirm = 'Passwords do not match.'
        valid = false
      }
    } else {
      if (!email.trim() || !email.includes('@')) {
        nextErr.email = 'Please enter a valid email.'
        valid = false
      }
      if (!password) {
        nextErr.password = 'Please enter your password.'
        valid = false
      }
    }

    if (!valid) {
      showFieldErrors(nextErr)
      return
    }

    setSubmitting(true)
    try {
      if (tab === 'signup') {
        // Clear any stale local Supabase session so a failed client sign-in
        // cannot leave another user's session on a shared device. Local scope
        // avoids a network round-trip.
        await supabase.auth.signOut({ scope: 'local' }).catch(() => {})
        const registered = await registerSupabaseUser(email.trim(), password, name.trim(), rememberMe)
        if (registered.twoFactorRequired) {
          setPendingCode({ email: registered.email || email.trim(), flow: 'signup' })
          if (registered.codeSent === false) {
            setBanner('Your account is ready, but we could not send the code. Tap "Send a new code" in about 30 seconds.')
          }
          return
        }
        try {
          await signInWithEmail(email.trim(), password)
        } catch {
          /* Backend session from register is enough if client Supabase env is misconfigured */
        }
        finishing.current = true
        try {
          await establishSession()
        } catch (error) {
          finishing.current = false
          throw error
        }
        navigate(parseNextPath(search), { replace: true })
      } else {
        const response = await fetch('/api/auth/sign-in', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({ email: email.trim(), password, rememberMe }),
        })
        // A down/unreachable backend makes the proxy return an empty body, so
        // guard the parse instead of throwing a cryptic
        // "Unexpected end of JSON input" at the user.
        const data = await response.json().catch(() => null)
        if (!response.ok) {
          throw new Error(
            data?.error?.message ||
              'Could not reach the server. Please try again in a moment.',
          )
        }

        const result = (data ?? {}) as SignInResponse
        if (result.twoFactorRequired) {
          setPendingCode({ email: result.email || email.trim(), flow: 'signin' })
          return
        }
        finishSignIn(result.session ?? null, 'signin')
      }
    } catch (error) {
      setBanner(error instanceof Error ? error.message : 'Authentication failed. Please try again.')
    } finally {
      setSubmitting(false)
    }
  }

  // The backend session is authoritative: it set the session cookie AND
  // returned the full payload. Apply it directly so the app is usable after
  // a single round-trip - no client re-sign-in + refreshSession waterfall
  // (issue #111).
  function finishSignIn(signedIn: BackendSession | null, flow: PendingCode['flow']) {
    finishing.current = true
    applySession(signedIn)

    // Establish the client Supabase session in the background - only needed
    // for OAuth and silent re-hydration after a backend restart. Its
    // onAuthStateChange listener reconciles the context session. On failure,
    // clear a stale local session so it can't re-hydrate as another user,
    // but only when one is actually there: signOut() broadcasts SIGNED_OUT
    // with nothing to sign out of, and that tore down the backend session
    // applied above, bouncing a valid sign-in back to /login every time
    // Supabase was unreachable (issue #298).
    void signInWithEmail(email.trim(), password).catch(async () => {
      try {
        const {
          data: { session: stale },
        } = await supabase.auth.getSession()
        if (stale) await supabase.auth.signOut({ scope: 'local' })
      } catch {
        // No readable local session, so there is nothing to clear.
      }
    })

    navigate(
      flow === 'signup' ? parseNextPath(search) : resolvePostLoginPath(search, signedIn?.onboarding, signedIn?.user),
      { replace: true },
    )
  }

  // "Use a different account" means someone else is taking over, often on a
  // shared lab or library computer. The last student's email and password
  // stayed in the form, and one press of the eye button showed the password.
  function leaveCodeStep() {
    setPendingCode(null)
    setCode('')
    setCodeState('entering')
    setCodeNote('')
    setName('')
    setEmail('')
    setPassword('')
    setConfirm('')
    setPwVisible(false)
    clearErrors()
    focusField(tab === 'signup' ? 'name' : 'email')
  }

  // Typing, deleting, paste and the browser's code suggestion all land here.
  // A two-step code sends itself on its sixth digit: it has no Verify button.
  // An emailed code's length is unknown, so it sends itself only when it
  // arrives whole (paste or the suggestion); typed, Verify sends it.
  function handleCodeChange(value: string) {
    const emailed = pendingCode?.flow === 'code'
    const next = value.replace(/\D/g, '').slice(0, emailed ? EMAIL_CODE_MAX : CODE_LENGTH)
    // The field is read-only while a verify is out; this holds for a script too.
    if (verifying.current || next === code) return
    setCode(next)
    setCodeState('entering')
    setCodeNote('')
    if (next.length >= CODE_LENGTH && (!emailed || next.length - code.length > 1)) void verifyCode(next)
  }

  // Enter in the field or Verify: a retry after a connection error, or a nudge.
  function handleCodeSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (code.length >= CODE_LENGTH) void verifyCode(code)
    else setCodeNote(pendingCode?.flow === 'code' ? 'Enter the whole code from the email.' : `Enter the ${CODE_LENGTH}-digit code from the email.`)
  }

  async function verifyCode(value: string) {
    if (!pendingCode || verifying.current) return
    verifying.current = true
    clearErrors()
    setCodeState('verifying')
    setCodeNote('Verifying…')
    if (pendingCode.flow === 'code') return verifyEmailedCode(pendingCode.email, value)
    let data: SignInResponse
    try {
      data = (await authRequest('/api/auth/sign-in/verify', {
        method: 'POST',
        body: JSON.stringify({ code: value, trustDevice }),
      })) as SignInResponse
    } catch (error) {
      verifying.current = false
      // The pending sign-in is over: back to the password form, as before.
      if (closeCodeStepIfOver(error)) {
        setBanner(error instanceof Error ? error.message : 'Could not verify the code. Please try again.')
        return
      }
      const { status, code: reason, message, payload } = error as ApiRequestError & {
        payload?: { error?: { remaining?: unknown } }
      }
      if (status && status < 500) {
        // Guesses left, which the verify route sends with a wrong code.
        const left = payload?.error?.remaining
        setCodeState('incorrect')
        setCodeNote(
          reason !== 'invalid'
            ? message
            : typeof left === 'number'
              ? `Incorrect code. ${left} ${left === 1 ? 'try' : 'tries'} left.`
              : 'Incorrect code. Try again.',
        )
        // Selected, so the next digit typed starts the code over.
        codeInput.current?.focus()
        codeInput.current?.select()
      } else {
        // No answer, or the server failed: the code may be right, so keep it.
        setCodeState('connection')
        setCodeNote('Verification could not finish. Check your connection and try again.')
        codeInput.current?.focus()
      }
      return
    }
    setCodeState('verified')
    setCodeNote('Verified')
    await new Promise((resolve) => setTimeout(resolve, VERIFIED_PAUSE_MS))
    finishSignIn(data.session ?? null, pendingCode.flow)
  }

  // Issue #638: Supabase checks the code and hands this browser a session,
  // which supabase-sync turns into the backend session, as a passkey's is. A
  // code counts as both steps (amr otp), so no second code follows.
  async function verifyEmailedCode(address: string, value: string) {
    // Set first: Supabase's SIGNED_IN listener can sign the context in before
    // verifyOtp resolves, and this flow picks the destination.
    finishing.current = true
    let signedIn: BackendSession | null
    try {
      await verifyEmailCode(address, value)
      signedIn = await establishSession()
    } catch (error) {
      finishing.current = false
      verifying.current = false
      const status = (error as { status?: unknown } | null)?.status
      if (typeof status === 'number' && status >= 400 && status < 500) {
        setCodeState('incorrect')
        setCodeNote(emailCodeMessage(error, WRONG_EMAIL_CODE))
        codeInput.current?.focus()
        codeInput.current?.select()
      } else {
        setCodeState('connection')
        setCodeNote('Verification could not finish. Check your connection and try again.')
        codeInput.current?.focus()
      }
      return
    }
    if (!signedIn) {
      // The API refused the session (or did not answer), and the code is spent:
      // drop the Supabase session so it cannot sign this browser in later.
      finishing.current = false
      verifying.current = false
      await supabase.auth.signOut({ scope: 'local' }).catch(() => {})
      setPendingCode(null)
      setCode('')
      setCodeState('entering')
      setCodeNote('')
      setBanner('Could not finish signing in. Send yourself a new code, or sign in with Google.')
      focusField('email')
      return
    }
    setCodeState('verified')
    setCodeNote('Verified')
    await new Promise((resolve) => setTimeout(resolve, VERIFIED_PAUSE_MS))
    navigate(resolvePostLoginPath(search, signedIn.onboarding, signedIn.user), { replace: true })
  }

  // The API flags `restart` when the pending sign-in is over (timed out, too
  // many codes, password changed): back to the password form, from verify or
  // from resend alike. The email stays for the retry; the password does not,
  // since a step that timed out is the walked-away case on a shared computer.
  // Returns whether the step ended.
  function closeCodeStepIfOver(error: unknown): boolean {
    const restart = Boolean(
      (error as ApiRequestError & { payload?: { error?: { restart?: boolean } } })?.payload?.error?.restart,
    )
    if (restart) {
      setPendingCode(null)
      setCode('')
      setCodeState('entering')
      setCodeNote('')
      setPassword('')
      setConfirm('')
      setPwVisible(false)
      focusField('password')
    }
    return restart
  }

  async function handleResendCode() {
    clearErrors()
    setResending(true)
    try {
      if (pendingCode?.flow === 'code') await sendEmailCode(pendingCode.email)
      else await authRequest('/api/auth/sign-in/resend', { method: 'POST' })
      setSuccessBanner('A new code is on the way.')
    } catch (error) {
      closeCodeStepIfOver(error)
      setBanner(emailCodeMessage(error, 'Could not send a new code.'))
    } finally {
      setResending(false)
    }
  }

  const isSignup = tab === 'signup'
  // Field plates come from the shared .input; a failed field keeps an error edge.
  const fieldClass = (err?: string) => (err ? 'input border-[var(--color-error)] hover:border-[var(--color-error)]' : 'input')
  const labelClass = 'block mb-1.5 text-[13px] font-semibold text-[var(--color-txt-1)]'
  const errorClass = 'mt-1.5 text-[12.5px] font-medium text-[var(--color-error)]'
  // The Sign in / Create account switch: two pills in a stat track.
  const segmentClass = (active: boolean) =>
    `pill justify-center ${active ? 'pill-active' : 'border-transparent bg-transparent hover:bg-[var(--color-surface)]'}`
  const textLink = 'font-semibold text-[var(--color-accent)] hover:underline underline-offset-2'
  // A tile a digit, never fewer than six.
  const codeTiles = Math.max(CODE_LENGTH, code.length)

  // Issue #389. With no stored session the form shows at once, while boot's
  // session read is still out: the form needs nothing from the server, which
  // can take 30 s to wake. A stored session is restored behind the skeleton
  // instead, and a session that has arrived keeps the skeleton up for the
  // moment before the redirect above.
  const restoring = Boolean(user) || (loading && hasStoredSession !== false)

  // Above the forms, but under the code row on the code step, next to resend.
  const banners = (
    <>
      {banner && (
        <StatusBanner tone="error" className={pendingCode ? '' : 'mb-4'}>
          {banner}
        </StatusBanner>
      )}
      {successBanner && (
        <StatusBanner tone="success" className={pendingCode ? '' : 'mb-4'}>
          {successBanner}
        </StatusBanner>
      )}
    </>
  )

  return (
    <div className="min-h-screen grid lg:grid-cols-[minmax(0,1.05fr)_minmax(0,0.95fr)] bg-[var(--color-bg-1)] text-[var(--color-txt-0)]">
      <PageTitle>{forgotMode ? 'Reset your password' : isSignup ? 'Create your account' : 'Sign in'}</PageTitle>
      {/* ── Brand / value panel: a neutral ink panel ──
          The ink fills the whole column; the content inside sticks at one
          viewport tall, so a long form scrolls past it instead of opening
          dead bands between the brand, the copy and the stats. */}
      <SkipLink />
      <aside className="ink-panel rounded-none border-0 relative hidden lg:block">
        <div className="sticky top-0 flex h-screen min-h-fit flex-col justify-between gap-12 px-12 pt-8 pb-10 xl:px-16">
          <Link to="/" className="topbar-brand w-fit">
            <BrandMark surface="ink" size={32} />
            BoilerIndy
          </Link>

          <div className="max-w-[500px]">
            {/* The sign chip from Landing, on the lifted tile so it stands off the ink. */}
            <div className="ink-panel inline-flex items-center overflow-hidden rounded-[4px] bg-[var(--color-ink-lift-2)] font-display text-[13px] font-extrabold tracking-[0.02em]">
              <span className="route-badge size-[34px] rounded-none">
                <Icon name="graduation" size={18} />
              </span>
              <span className="pl-3 pr-3.5">Student app</span>
            </div>
            {/* A paragraph, not a heading: the form's title is the page's one
                h1, and this panel only shows from lg up. */}
            <p className="page-title mt-7 text-[var(--color-ink-txt)]">
              Your campus hub, all in one place.
            </p>
            <p className="mt-5 max-w-[460px] text-[16px] leading-relaxed text-[var(--color-ink-dim)]">
              Sign up with your email and link your Purdue account later during setup to access your schedule and campus services.
            </p>
            {/* The steps as stops on one line: white route badges on a thin track. */}
            <ul className="relative mt-10 space-y-4 before:absolute before:bottom-4 before:left-[15px] before:top-4 before:w-0.5 before:bg-[var(--color-ink-dim)]/35 before:content-['']">
              {asideFeatures.map(([icon, text]) => (
                <li key={text} className="relative flex items-center gap-4">
                  <span className="route-badge">
                    <Icon name={icon} size={18} />
                  </span>
                  <span className="text-[14.5px] leading-snug text-[var(--color-ink-txt)]">{text}</span>
                </li>
              ))}
            </ul>
          </div>

          <div className="grid max-w-[400px] grid-cols-[auto_minmax(0,1fr)] border-t-4 border-[var(--color-ink-txt)]">
            <div className="pt-4 pr-6">
              <div className="font-display text-[30px] xl:text-[34px] font-extrabold leading-none tracking-[-0.03em] text-[var(--color-ink-txt)]">Free</div>
              <div className="mt-2 text-[13px] text-[var(--color-ink-dim)]">For all students</div>
            </div>
            <div className="border-l border-[var(--color-ink-edge)] pt-4 pl-6">
              {/* Not "Secure": the Terms promise no such thing (issue #527). */}
              <div className="font-display text-[30px] xl:text-[34px] font-extrabold leading-none tracking-[-0.03em] text-[var(--color-ink-txt)]">Private</div>
              <div className="mt-2 text-[13px] text-[var(--color-ink-dim)]">No ad trackers</div>
            </div>
          </div>
        </div>
      </aside>

      {/* ── Auth panel ──────────────────────────────────────────────────── */}
      <main id="main" tabIndex={-1} className="relative isolate flex min-w-0 flex-col px-4 pt-3 sm:px-10 sm:pt-5 lg:pt-[26px] focus:outline-none">
        {/* The code step's campus lines, in the top corner only: the bottom
            corners hold the disclaimer's text at every width. */}
        {pendingCode && (
          <div aria-hidden="true" className="pointer-events-none absolute inset-0 -z-10 overflow-hidden">
            <CornerLines className="absolute right-0 top-0 w-[clamp(11rem,40vw,17rem)]" />
          </div>
        )}
        <div className="flex items-center justify-between">
          <Link
            to="/"
            className="-ml-2 inline-flex min-h-11 items-center gap-1.5 rounded-[var(--radius-md)] px-2 font-display text-[13px] font-bold text-[var(--color-txt-2)] no-underline hover:text-[var(--color-txt-0)]"
          >
            <Icon name="arrowUpRight" size={14} className="rotate-[225deg]" />
            Back to site
          </Link>
          <button
            type="button"
            onClick={toggleTheme}
            aria-label={dark ? 'Switch to light mode' : 'Switch to dark mode'}
            className="icon-btn -mr-2.5"
          >
            <Icon name={dark ? 'sun' : 'moon'} size={18} />
          </button>
        </div>

        <div className="mx-auto flex w-full max-w-[420px] flex-1 flex-col justify-center py-8 sm:py-12 lg:py-8">
          <div className={`mb-4 flex items-center gap-3 lg:hidden ${pendingCode ? 'justify-center' : ''}`}>
            <BrandMark size={30} />
            <span aria-hidden="true" className="h-5 w-px bg-[var(--color-border-3)]" />
            <span className="eyebrow bare">Student app</span>
          </div>

          <h1 className={`page-title compact ${pendingCode ? 'text-center' : ''}`}>
            {pendingCode ? 'Enter the code' : forgotMode ? 'Reset your password' : isSignup ? 'Create your account' : 'Welcome back'}
          </h1>
          {restoring ? (
            <SignInSkeleton signup={isSignup} />
          ) : (
            <>
              <p className={`page-sub mb-6 ${pendingCode ? 'text-center' : ''}`}>
                {pendingCode
                  ? `Sent to ${pendingCode.email}`
                  : forgotMode
                    ? 'Enter your account email and we will send you a reset link.'
                    : isSignup
                      ? 'Create your account with Google or your email. Purdue linking comes after sign-up, in setup.'
                      : 'Sign in with Google or your email. Purdue linking comes after sign-up, in setup.'}
              </p>

              <div className={`mb-5 grid grid-cols-2 gap-1 rounded-[var(--radius-lg)] border border-[var(--color-border-2)] bg-[var(--color-stat)] p-1 ${forgotMode || pendingCode ? 'hidden' : ''}`}>
                {/* aria-pressed says which mode is on; the pill-active fill only showed it. */}
                <button type="button" aria-pressed={!isSignup} onClick={() => { setTab('signin'); clearErrors() }} className={segmentClass(!isSignup)}>
                  Sign in
                </button>
                <button type="button" aria-pressed={isSignup} onClick={() => { setTab('signup'); clearErrors() }} className={segmentClass(isSignup)}>
                  Create account
                </button>
              </div>

              {!pendingCode && banners}

              {!forgotMode && !pendingCode && (
                <>
                  <button
                    type="button"
                    onClick={handleGoogleSignIn}
                    disabled={oauthSubmitting || passkeySubmitting || submitting}
                    className="btn btn-secondary min-h-11 w-full"
                  >
                    <Icon name="google" size={18} />
                    {oauthSubmitting ? 'Redirecting to Google…' : 'Continue with Google'}
                  </button>
                  {/* Sign-in only: a passkey is added in Settings to an account
                      that already exists. */}
                  {!isSignup && passkeysEnabled() ? (
                    <button
                      type="button"
                      onClick={handlePasskeySignIn}
                      disabled={passkeySubmitting || oauthSubmitting || submitting}
                      className="btn btn-secondary mt-2.5 min-h-11 w-full"
                    >
                      <Icon name="lock" size={18} />
                      {passkeySubmitting ? 'Waiting for your passkey…' : 'Sign in with a passkey'}
                    </button>
                  ) : null}
                  {/* Both tabs and both ways in (Google above, the email form
                      below) create or use an account, so the agreement sits
                      next to the first action (issue #526). */}
                  <p className="mt-3 text-center text-[12px] leading-relaxed text-[var(--color-txt-3)]">
                    By continuing you agree to the{' '}
                    <Link to={`/terms?from=${isSignup ? 'signup' : 'signin'}`} className={textLink}>
                      Terms of Service
                    </Link>{' '}
                    and{' '}
                    <Link to={`/privacy?from=${isSignup ? 'signup' : 'signin'}`} className={textLink}>
                      Privacy Policy
                    </Link>{' '}
                    and confirm you are 13 or older.
                  </p>

                  <div className="my-5 flex items-center gap-3" aria-hidden="true">
                    <span className="h-px flex-1 bg-[var(--color-border-2)]" />
                    <span className="eyebrow bare text-[var(--color-txt-3)]">or use your email</span>
                    <span className="h-px flex-1 bg-[var(--color-border-2)]" />
                  </div>
                </>
              )}

              {pendingCode ? (
                // Keyed so React mounts it fresh rather than reusing the password
                // form's nodes, which skipped the code field's autoFocus.
                <form key="code" onSubmit={handleCodeSubmit} className="space-y-5">
                  {/* Above the row, not under it: the code sends itself on the
                      last digit, and this goes out with it. An emailed code
                      with no password has no second step to skip. */}
                  {pendingCode.flow !== 'code' && (
                    <label className="mx-auto flex w-fit cursor-pointer select-none items-start gap-2.5">
                      <input
                        type="checkbox"
                        checked={trustDevice}
                        onChange={(e) => setTrustDevice(e.target.checked)}
                        className="mt-px h-[18px] w-[18px] shrink-0 accent-[var(--color-txt-0)]"
                      />
                      <span className="text-[13.5px] leading-snug text-[var(--color-txt-1)]">Trust this device for 30 days (only on your own device)</span>
                    </label>
                  )}

                  {codeState === 'verified' ? (
                    <div className="flex h-14 items-center justify-center gap-2.5 font-display text-[17px] font-bold text-[var(--color-success)] animate-[motion-rise_var(--motion-base)_var(--ease-out-expo)_backwards]">
                      <span className="grid size-10 place-items-center rounded-full bg-[var(--color-success)]/12">
                        <Icon name="check" size={22} />
                      </span>
                      <span aria-hidden="true">Verified</span>
                    </div>
                  ) : (
                    // One real input over drawn tiles (six, or one a digit for a
                    // longer emailed code): a screen reader meets one labelled
                    // field, and paste and autofill fill it whole.
                    <div className="group relative">
                      <label htmlFor="code" className="sr-only">Verification code</label>
                      <input
                        id="code"
                        ref={codeInput}
                        aria-invalid={codeState === 'incorrect' ? true : undefined}
                        aria-describedby={codeNote ? 'code-note' : undefined}
                        className="absolute inset-0 z-10 h-full w-full cursor-text border-0 bg-transparent p-0 text-[16px] text-transparent caret-transparent outline-none shadow-none! selection:bg-transparent selection:text-transparent"
                        value={code}
                        onChange={(ev) => handleCodeChange(ev.target.value)}
                        readOnly={codeState === 'verifying'}
                        inputMode="numeric"
                        autoComplete="one-time-code"
                        autoFocus
                      />
                      <div
                        aria-hidden="true"
                        className="grid gap-2 sm:gap-2.5"
                        style={{ gridTemplateColumns: `repeat(${codeTiles}, minmax(0, 1fr))` }}
                      >
                        {Array.from({ length: codeTiles }, (_, i) => {
                          const digit = code[i]
                          const active = codeState !== 'verifying' && i === Math.min(code.length, codeTiles - 1)
                          return (
                            <div
                              key={i}
                              className={`relative grid h-14 place-items-center rounded-[var(--radius-xl)] border font-display text-[24px] font-bold tabular-nums text-[var(--color-txt-0)] transition-colors duration-[120ms] ${
                                digit
                                  ? 'border-[var(--color-border-2)] bg-[var(--color-surface)] shadow-[var(--shadow-sm)]'
                                  : 'border-transparent bg-[var(--color-bg-2)]'
                              } ${active ? 'group-focus-within:border-[var(--color-txt-0)]' : ''} ${
                                codeState === 'verifying' ? 'animate-[pulse_1.2s_ease-in-out_infinite]' : ''
                              }`}
                            >
                              {digit ? (
                                <span key={digit} className="animate-[motion-rise_var(--motion-base)_var(--ease-out-expo)_backwards]">
                                  {digit}
                                </span>
                              ) : (
                                active && (
                                  <span className="h-7 w-0.5 rounded-full bg-[var(--color-txt-0)] opacity-0 group-focus-within:opacity-100 group-focus-within:animate-[pulse_1.1s_ease-in-out_infinite]" />
                                )
                              )}
                              {/* A wrong code tints the row, then the tint fades. */}
                              {codeState === 'incorrect' && (
                                <span className="absolute -inset-px rounded-[inherit] border border-[var(--color-error)] bg-[var(--color-error)]/10 animate-[motion-fade-out_var(--motion-slow)_var(--ease-exit)_1.2s_forwards]" />
                              )}
                            </div>
                          )
                        })}
                      </div>
                    </div>
                  )}

                  <div className="min-h-11 text-center">
                    <p
                      id="code-note"
                      role="status"
                      className={
                        codeState === 'verified'
                          ? 'sr-only'
                          : `text-[13.5px] font-medium leading-snug ${codeState === 'incorrect' ? 'text-[var(--color-error)]' : 'text-[var(--color-txt-2)]'}`
                      }
                    >
                      {codeNote}
                    </p>
                    {codeState === 'connection' && (
                      <button
                        type="button"
                        onClick={() => void verifyCode(code)}
                        className={`inline-flex min-h-11 items-center bg-transparent text-[13px] ${textLink}`}
                      >
                        Try again
                      </button>
                    )}
                  </div>

                  {pendingCode.flow === 'code' && codeState !== 'verified' && (
                    <button type="submit" disabled={codeState === 'verifying'} className="btn btn-primary min-h-11 w-full">
                      Verify
                    </button>
                  )}

                  {banners}

                  <div className="flex flex-wrap items-center justify-center gap-x-6">
                    <button
                      type="button"
                      onClick={handleResendCode}
                      disabled={resending}
                      className={`inline-flex min-h-11 items-center bg-transparent text-[13px] ${textLink} disabled:opacity-60`}
                    >
                      {resending ? 'Sending…' : 'Send a new code'}
                    </button>
                    <button
                      type="button"
                      onClick={leaveCodeStep}
                      className="inline-flex min-h-11 items-center bg-transparent text-[13px] font-semibold text-[var(--color-txt-2)] hover:text-[var(--color-txt-0)]"
                    >
                      Use a different account
                    </button>
                  </div>
                </form>
              ) : forgotMode ? (
                <form onSubmit={handleForgotSubmit} className="space-y-4">
                  <div>
                    <label htmlFor="email" className={labelClass}>Email address</label>
                    <input id="email" type="email" aria-invalid={fieldErr.email ? true : undefined} aria-describedby={fieldErr.email ? 'email-error' : undefined} className={fieldClass(fieldErr.email)} value={email} onChange={(ev) => setEmail(ev.target.value)} placeholder="you@example.com" autoComplete="email" />
                    {fieldErr.email && <p id="email-error" className={errorClass}>{fieldErr.email}</p>}
                  </div>
                  <button
                    type="submit"
                    disabled={submitting}
                    className="btn btn-primary min-h-11 w-full"
                  >
                    <Icon name="mail" size={16} />
                    {submitting ? 'Sending…' : 'Email me a reset link'}
                  </button>
                  <button
                    type="button"
                    onClick={() => { setForgotMode(false); clearErrors(); focusField('email') }}
                    className="btn btn-ghost min-h-11 w-full"
                  >
                    Back to sign in
                  </button>
                </form>
              ) : (
              <form onSubmit={handleSubmit} className="space-y-4">
                {isSignup && (
                  <div>
                    <label htmlFor="name" className={labelClass}>Full name</label>
                    <input id="name" aria-invalid={fieldErr.name ? true : undefined} aria-describedby={fieldErr.name ? 'name-error' : undefined} className={fieldClass(fieldErr.name)} value={name} onChange={(ev) => setName(ev.target.value)} placeholder="Your Name" autoComplete="name" />
                    {fieldErr.name && <p id="name-error" className={errorClass}>{fieldErr.name}</p>}
                  </div>
                )}

                <div>
                  <label htmlFor="email" className={labelClass}>Email address</label>
                  <input id="email" type="email" aria-invalid={fieldErr.email ? true : undefined} aria-describedby={fieldErr.email ? 'email-error' : undefined} className={fieldClass(fieldErr.email)} value={email} onChange={(ev) => setEmail(ev.target.value)} placeholder="you@example.com" autoComplete="email" />
                  {fieldErr.email && <p id="email-error" className={errorClass}>{fieldErr.email}</p>}
                </div>

                <div>
                  <label htmlFor="password" className={labelClass}>Password</label>
                  <div className="relative">
                    <input id="password" type={pwVisible ? 'text' : 'password'} aria-invalid={fieldErr.password ? true : undefined} aria-describedby={fieldErr.password ? 'password-error' : undefined} className={`${fieldClass(fieldErr.password)} pr-12`} value={password} onChange={(ev) => setPassword(ev.target.value)} placeholder="••••••••" autoComplete={isSignup ? 'new-password' : 'current-password'} />
                    {/* A 36px plate with a 44px hit area (the before: box) that fills the field's height.
                        Icon-only, so the label names it and says what a press does. */}
                    <button type="button" aria-label={pwVisible ? 'Hide password' : 'Show password'} onClick={() => setPwVisible((v) => !v)} className="absolute right-1 top-1/2 grid h-9 w-9 -translate-y-1/2 place-items-center rounded-[var(--radius-md)] bg-transparent text-[var(--color-txt-2)] before:absolute before:-inset-1 before:content-[''] hover:bg-[var(--color-bg-2)] hover:text-[var(--color-txt-0)]">
                      <Icon name={pwVisible ? 'eyeOff' : 'eye'} size={17} />
                    </button>
                  </div>
                  {fieldErr.password && <p id="password-error" className={errorClass}>{fieldErr.password}</p>}
                </div>

                {isSignup && (
                  <div>
                    <label htmlFor="confirm" className={labelClass}>Confirm password</label>
                    <input id="confirm" type="password" aria-invalid={fieldErr.confirm ? true : undefined} aria-describedby={fieldErr.confirm ? 'confirm-error' : undefined} className={fieldClass(fieldErr.confirm)} value={confirm} onChange={(ev) => setConfirm(ev.target.value)} placeholder="••••••••" autoComplete="new-password" />
                    {fieldErr.confirm && <p id="confirm-error" className={errorClass}>{fieldErr.confirm}</p>}
                  </div>
                )}

                <div className="flex items-center justify-between gap-3">
                  <label className="flex min-h-11 cursor-pointer select-none items-center gap-2.5">
                    <input
                      type="checkbox"
                      checked={rememberMe}
                      onChange={(e) => setRememberMe(e.target.checked)}
                      className="h-[18px] w-[18px] shrink-0 accent-[var(--color-txt-0)]"
                    />
                    <span className="text-[13.5px] text-[var(--color-txt-1)]">Remember me</span>
                  </label>
                  {!isSignup && (
                    <button
                      type="button"
                      onClick={() => { setForgotMode(true); clearErrors(); focusField('email') }}
                      className={`inline-flex min-h-11 items-center bg-transparent text-[13px] ${textLink}`}
                    >
                      Forgot password?
                    </button>
                  )}
                </div>

                <button
                  type="submit"
                  disabled={submitting || sendingCode}
                  className="btn btn-primary min-h-11 w-full"
                >
                  <Icon name={isSignup ? 'sparkles' : 'mail'} size={16} />
                  {submitting ? 'Please wait…' : isSignup ? 'Create account' : 'Sign in'}
                </button>

                {/* Issue #638: no password needed. A new address gets a new account. */}
                <button
                  type="button"
                  onClick={handleSendEmailCode}
                  disabled={submitting || sendingCode}
                  className="btn btn-secondary min-h-11 w-full"
                >
                  <Icon name="send" size={16} />
                  {sendingCode ? 'Sending a code…' : 'Email me a code instead'}
                </button>

                {/* The form shows before the server has woken (issue #389), so on
                    a cold start this is where the wait lands. */}
                {submitting && serverWaking && (
                  <p role="status" className="text-[12.5px] leading-snug text-[var(--color-txt-2)]">
                    <span className="font-semibold text-[var(--color-txt-1)]">{SERVER_WAKE_LEAD}</span> {SERVER_WAKE_DETAIL}
                  </p>
                )}

                {isSignup && (
                  <p className="text-[12px] leading-relaxed text-[var(--color-txt-3)]">
                    By creating an account you agree to basic usage analytics that help improve
                    BoilerIndy - stored in our own database, no third-party trackers, opt out anytime
                    in Settings.{' '}
                    <Link to="/privacy?from=signup" className={textLink}>
                      Privacy policy
                    </Link>
                    .
                  </p>
                )}
              </form>
              )}
            </>
          )}

          <div className="mt-8 space-y-3 border-t border-[var(--color-border-2)] pt-5 text-[13px] leading-relaxed text-[var(--color-txt-2)]">
            <p className="flex items-start gap-2.5">
              <Icon name="plus" size={15} className="mt-[3px] text-[var(--color-txt-3)]" />
              <span>
                On your phone?{' '}
                <Link to="/install?from=signin" className={textLink}>Add BoilerIndy to your Home Screen</Link>{' '}
                for full screen and deadline reminders.
              </span>
            </p>
            <p className="flex items-start gap-2.5">
              <Icon name="briefcase" size={15} className="mt-[3px] text-[var(--color-txt-3)]" />
              <span>
                Want to advertise on BoilerIndy?{' '}
                <Link to="/advertise" className={textLink}>Advertiser sign in</Link>.
              </span>
            </p>
          </div>
        </div>

        <SiteDisclaimer note="Link your Purdue account later in setup" className="-mx-4 sm:-mx-10" rule />
      </main>
    </div>
  )
}
