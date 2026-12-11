import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { getServerWarmupState, resetServerWarmupForTests, startServerWarmup } from '../lib/serverWarmup'
import Login from './Login'

// One object for every render, as the real context's memoized value is.
const auth = vi.hoisted(() => ({
  user: null,
  loading: false,
  hasStoredSession: false as boolean | null,
  onboarding: null,
  establishSession: () => Promise.resolve(null),
  applySession: () => {},
}))
vi.mock('../context/AuthContext', () => ({ useAuth: () => auth }))
vi.mock('../context/ThemeContext', () => ({ useTheme: () => ({ dark: false, toggleTheme: () => {} }) }))
// Passkeys (issue #446): off, as in a build without VITE_PASSKEYS, unless a
// test turns them on.
const passkey = vi.hoisted(() => ({ enabled: false, signIn: vi.fn(async () => ({})), signOut: vi.fn(async () => ({})) }))
// The emailed code with no password (issue #638).
const emailCode = vi.hoisted(() => ({
  send: vi.fn(async (_email: string, _name?: string) => {}),
  verify: vi.fn(async (_email: string, _token: string) => ({})),
}))
vi.mock('../lib/supabase', () => ({
  sendEmailCode: emailCode.send,
  verifyEmailCode: emailCode.verify,
  sendPasswordResetEmail: vi.fn(),
  signInWithEmail: vi.fn(async () => ({})),
  signInWithGoogle: vi.fn(),
  passkeysEnabled: () => passkey.enabled,
  signInWithPasskey: passkey.signIn,
  isPasskeyCancel: (error: unknown) => (error as { cause?: { name?: string } })?.cause?.name === 'NotAllowedError',
  passkeyErrorMessage: (_error: unknown, fallback: string) => fallback,
  supabase: { auth: { signOut: passkey.signOut, getSession: vi.fn(async () => ({ data: { session: null } })) } },
}))

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

// Two-step sign-in as the server answers it: the password checks out and a
// code is emailed. `verify` and `resend` answer the code step, one call each.
type Answer = () => Response | Promise<Response>
function stubSignInApi({ verify, resend }: { verify?: Answer; resend?: Answer } = {}) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url === '/api/auth/sign-in') return jsonResponse(200, { twoFactorRequired: true, email: 's***@purdue.edu' })
      if (url === '/api/auth/sign-in/verify' && verify) return verify()
      if (url === '/api/auth/sign-in/resend' && resend) return resend()
      return jsonResponse(404, { error: { message: 'Not found', status: 404 } })
    }),
  )
}

/** The bodies of every verify the page sent. */
const verifyBodies = () =>
  vi
    .mocked(fetch)
    .mock.calls.filter(([url]) => url === '/api/auth/sign-in/verify')
    .map(([, init]) => JSON.parse(String((init as RequestInit).body)))

// The verify route's wrong-code answer; `remaining` is left out the way an API
// from before the count was added answers.
const wrongCode = (remaining?: number) =>
  jsonResponse(400, {
    error: { message: `That code is not right. ${remaining} tries left.`, status: 400, code: 'invalid', restart: false, remaining },
  })
const signedIn = () => jsonResponse(200, { session: null })

const restartAnswer = () =>
  jsonResponse(400, { error: { message: 'This sign-in timed out. Enter your password again.', status: 400, restart: true } })

function renderLogin(entry = '/login') {
  return render(
    <MemoryRouter initialEntries={[entry]} useTransitions={false}>
      <Login />
    </MemoryRouter>,
  )
}

// The page and where a finished sign-in lands.
function renderLoginWithLanding() {
  return render(
    <MemoryRouter initialEntries={['/login']} useTransitions={false}>
      <Routes>
        <Route path="/login" element={<Login />} />
        <Route path="*" element={<p>Signed in</p>} />
      </Routes>
    </MemoryRouter>,
  )
}
// Past the Verified check's pause (VERIFIED_PAUSE_MS), with room for a slow run.
const signedInPage = () => screen.findByText('Signed in', {}, { timeout: 3000 })

const emailField = () => document.getElementById('email') as HTMLInputElement
const passwordField = () => document.getElementById('password') as HTMLInputElement
const codeField = () => document.getElementById('code') as HTMLInputElement
const codeNote = () => document.getElementById('code-note') as HTMLParagraphElement

async function reachCodeStep() {
  fireEvent.change(emailField(), { target: { value: 'student@purdue.edu' } })
  fireEvent.change(passwordField(), { target: { value: 'correct-horse-battery' } })
  fireEvent.click(formSubmit())
  await screen.findByRole('heading', { level: 1, name: 'Enter the code' })
}

/** Types the code one digit at a time, as a student would. */
function typeCode(digits: string) {
  for (let i = 1; i <= digits.length; i++) fireEvent.change(codeField(), { target: { value: digits.slice(0, i) } })
}

// The form's submit, not the "Sign in" mode switch above it.
function formSubmit() {
  return document.querySelector('form button[type="submit"]') as HTMLButtonElement
}

// The wake-up ping that never answers, past the point where it counts as slow.
async function serverWaking() {
  void startServerWarmup({ fetchImpl: () => new Promise<Response>(() => {}), slowAfterMs: 0 })
  await waitFor(() => expect(getServerWarmupState().status).toBe('slow'))
}

beforeEach(() => stubSignInApi())

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  resetServerWarmupForTests()
  Object.assign(auth, { user: null, loading: false, hasStoredSession: false, establishSession: () => Promise.resolve(null) })
  passkey.enabled = false
  passkey.signIn.mockReset()
  passkey.signOut.mockClear()
  emailCode.send.mockReset()
  emailCode.verify.mockReset()
})

describe('Login: an emailed code, with no password (issue #638)', () => {
  const codeButton = () => screen.getByRole('button', { name: 'Email me a code instead' })
  const verifyButton = () => screen.getByRole('button', { name: 'Verify' })
  const codeTiles = () => codeField().parentElement!.querySelector('[aria-hidden="true"]')!.children

  async function reachEmailCodeStep() {
    fireEvent.change(emailField(), { target: { value: 'student@gmail.com' } })
    fireEvent.click(codeButton())
    await screen.findByRole('heading', { level: 1, name: 'Enter the code' })
  }

  test('sends a code to the address, and Verify signs in through Supabase, with no trust box', async () => {
    const establishSession = vi.fn(async () => ({ user: { id: 'u1' }, onboarding: { linkedSourceCount: 1 } }))
    Object.assign(auth, { establishSession })
    renderLoginWithLanding()
    fireEvent.change(emailField(), { target: { value: 'student@gmail.com' } })
    fireEvent.click(codeButton())
    await screen.findByRole('heading', { level: 1, name: 'Enter the code' })
    expect(emailCode.send).toHaveBeenCalledWith('student@gmail.com', undefined)
    expect(screen.getByText('Sent to student@gmail.com')).toBeInTheDocument()
    expect(screen.queryByRole('checkbox', { name: /Trust this device/ })).toBeNull()
    typeCode('481902')
    expect(emailCode.verify).not.toHaveBeenCalled()
    fireEvent.click(verifyButton())
    await signedInPage()
    expect(emailCode.verify).toHaveBeenCalledWith('student@gmail.com', '481902')
    expect(establishSession).toHaveBeenCalledTimes(1)
    expect(vi.mocked(fetch)).not.toHaveBeenCalledWith('/api/auth/sign-in/verify', expect.anything())
  })

  test('needs only an email to sign in, and on Create account a name, which it sends', async () => {
    renderLogin()
    fireEvent.click(codeButton())
    expect(emailField()).toHaveAttribute('aria-invalid', 'true')
    expect(passwordField()).not.toHaveAttribute('aria-invalid')
    expect(emailCode.send).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Create account' }))
    fireEvent.change(emailField(), { target: { value: 'new@icloud.com' } })
    fireEvent.click(codeButton())
    expect(document.getElementById('name')).toHaveAttribute('aria-invalid', 'true')
    fireEvent.change(document.getElementById('name')!, { target: { value: 'Sam Student' } })
    fireEvent.click(codeButton())
    await screen.findByRole('heading', { level: 1, name: 'Enter the code' })
    expect(emailCode.send).toHaveBeenCalledWith('new@icloud.com', 'Sam Student')
  })

  test('a wrong or old code says so plainly, and "Send a new code" sends another', async () => {
    emailCode.verify.mockRejectedValueOnce(Object.assign(new Error('Token has expired or is invalid'), { status: 403, code: 'otp_expired' }))
    renderLogin()
    fireEvent.change(emailField(), { target: { value: 'student@gmail.com' } })
    fireEvent.click(codeButton())
    await screen.findByRole('heading', { level: 1, name: 'Enter the code' })
    typeCode('000000')
    fireEvent.click(verifyButton())
    await waitFor(() => expect(codeNote()).toHaveTextContent('That code is wrong or has expired. Check it, or send a new one.'))
    expect(codeField()).toHaveAttribute('aria-invalid', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Send a new code' }))
    expect(await screen.findByText('A new code is on the way.')).toBeInTheDocument()
    expect(emailCode.send).toHaveBeenCalledTimes(2)
    expect(emailCode.send).toHaveBeenLastCalledWith('student@gmail.com')
  })

  test('a code the API will not sign in is dropped, and the page goes back to the form and says so', async () => {
    renderLogin()
    fireEvent.change(emailField(), { target: { value: 'student@gmail.com' } })
    fireEvent.click(codeButton())
    await screen.findByRole('heading', { level: 1, name: 'Enter the code' })
    typeCode('481902')
    fireEvent.click(verifyButton())
    expect(await screen.findByText(/Could not finish signing in. Send yourself a new code/)).toBeInTheDocument()
    expect(passkey.signOut).toHaveBeenCalledWith({ scope: 'local' })
    expect(screen.getByRole('heading', { level: 1, name: 'Welcome back' })).toBeInTheDocument()
    expect(emailField()).toHaveValue('student@gmail.com')
  })

  // Supabase sends as many digits as the dashboard's Email OTP Length (6 to
  // 10), which the page cannot read; six boxes once turned every 8-digit code away.
  test('an 8-digit code, typed, gets a tile a digit and is sent whole', async () => {
    renderLogin()
    await reachEmailCodeStep()
    expect(codeTiles()).toHaveLength(6)
    fireEvent.click(verifyButton())
    expect(codeNote()).toHaveTextContent('Enter the whole code from the email.')
    typeCode('80461805')
    expect(codeField()).toHaveValue('80461805')
    expect(codeTiles()).toHaveLength(8)
    expect(emailCode.verify).not.toHaveBeenCalled()
    fireEvent.click(verifyButton())
    await waitFor(() => expect(emailCode.verify).toHaveBeenCalledTimes(1))
    expect(emailCode.verify).toHaveBeenCalledWith('student@gmail.com', '80461805')
  })

  test.each(['481902', '8046 1805', '1234567890'])('a pasted code of any length Supabase sends (%s) sends itself once', async (pasted) => {
    renderLogin()
    await reachEmailCodeStep()
    fireEvent.change(codeField(), { target: { value: pasted } })
    expect(codeTiles()).toHaveLength(pasted.replace(/\D/g, '').length)
    await waitFor(() => expect(emailCode.verify).toHaveBeenCalledTimes(1))
    expect(emailCode.verify).toHaveBeenCalledWith('student@gmail.com', pasted.replace(/\D/g, ''))
  })

  test('a code longer than ten digits, the most Supabase sends, is cut to ten', async () => {
    renderLogin()
    await reachEmailCodeStep()
    fireEvent.change(codeField(), { target: { value: '123456789012' } })
    await waitFor(() => expect(emailCode.verify).toHaveBeenCalledWith('student@gmail.com', '1234567890'))
  })

  test('a send refused for too many codes says to wait', async () => {
    emailCode.send.mockRejectedValueOnce(Object.assign(new Error('rate limited'), { status: 429, code: 'over_email_send_rate_limit' }))
    renderLogin()
    fireEvent.change(emailField(), { target: { value: 'student@gmail.com' } })
    fireEvent.click(codeButton())
    expect(await screen.findByText('Too many codes for this email. Wait a minute, then send a new one.')).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 1, name: 'Welcome back' })).toBeInTheDocument()
  })
})

describe('Login: passkeys', () => {
  const passkeyButton = () => screen.queryByRole('button', { name: 'Sign in with a passkey' })

  test('without VITE_PASSKEYS there is no passkey button', () => {
    renderLogin()
    expect(passkeyButton()).toBeNull()
  })

  test('on, the sign-in tab offers it and Create account does not', () => {
    passkey.enabled = true
    renderLogin()
    expect(passkeyButton()).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Create account' }))
    expect(passkeyButton()).toBeNull()
  })

  test('a passkey sign-in makes the backend session and goes on, with no code step', async () => {
    passkey.enabled = true
    passkey.signIn.mockResolvedValue({})
    const establishSession = vi.fn(async () => ({ user: { id: 'u1' }, onboarding: { linkedSourceCount: 1 } }))
    Object.assign(auth, { establishSession })
    renderLoginWithLanding()
    fireEvent.click(passkeyButton()!)
    await signedInPage()
    expect(passkey.signIn).toHaveBeenCalledTimes(1)
    expect(establishSession).toHaveBeenCalledTimes(1)
    expect(vi.mocked(fetch)).not.toHaveBeenCalledWith('/api/auth/sign-in', expect.anything())
  })

  test('closing the passkey prompt shows no error', async () => {
    passkey.enabled = true
    passkey.signIn.mockRejectedValue(Object.assign(new Error('cancelled'), { cause: { name: 'NotAllowedError' } }))
    renderLogin()
    fireEvent.click(passkeyButton()!)
    await waitFor(() => expect(passkeyButton()).not.toBeDisabled())
    expect(screen.queryByRole('alert')).toBeNull()
  })

  test('a passkey the API will not sign in is dropped and the page says so', async () => {
    passkey.enabled = true
    passkey.signIn.mockResolvedValue({})
    renderLogin()
    fireEvent.click(passkeyButton()!)
    expect(await screen.findByText(/Could not finish signing in with your passkey/)).toBeInTheDocument()
    expect(passkey.signOut).toHaveBeenCalledWith({ scope: 'local' })
  })
})

// Issue #389. The page showed a bare "Loading…" until the server answered
// the session check, and a Render cold start makes that up to 30 s.
describe('Login: while the session check is out', () => {
  test('with nothing stored, the form shows at once', () => {
    Object.assign(auth, { loading: true, hasStoredSession: false })
    renderLogin()
    expect(emailField()).toBeInTheDocument()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  test('a stored session shows the skeleton under the heading, signing the student in', () => {
    Object.assign(auth, { loading: true, hasStoredSession: true })
    renderLogin()
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Welcome back')
    expect(screen.getByRole('status')).toHaveTextContent('Signing you in')
    expect(emailField()).toBeNull()
  })

  // The local read takes a moment, and until it settles the page cannot tell.
  test('the skeleton also covers the moment before the local read settles', () => {
    Object.assign(auth, { loading: true, hasStoredSession: null })
    renderLogin()
    expect(screen.getByRole('status')).toHaveTextContent('Signing you in')
    expect(emailField()).toBeNull()
  })

  // A backend cookie with no Supabase session behind it (rare) shows up only
  // when the server answers, so the form is already on screen by then.
  test('a cookie session found while the form is up sends the student on', async () => {
    Object.assign(auth, { loading: true, hasStoredSession: false })
    const page = () => (
      <MemoryRouter initialEntries={['/login?next=%2Fdashboard']} useTransitions={false}>
        <Routes>
          <Route path="/login" element={<Login />} />
          <Route path="/dashboard" element={<p>Dashboard</p>} />
        </Routes>
      </MemoryRouter>
    )
    const { rerender } = render(page())
    expect(emailField()).toBeInTheDocument()

    Object.assign(auth, { loading: false, user: { name: 'Test Student' } })
    rerender(page())
    expect(await screen.findByText('Dashboard')).toBeInTheDocument()
  })

  test('on a cold start the skeleton says the server is waking up', async () => {
    Object.assign(auth, { loading: true, hasStoredSession: true })
    await serverWaking()
    renderLogin()
    expect(screen.getByRole('status')).toHaveTextContent(
      'Waking up the server. The first visit after a quiet spell can take up to 30 seconds.',
    )
  })

  // The form is up before the server is, so a cold start's wait lands on the
  // submit, and the floating pill does not show on this page.
  test('a sign-in sent while the server wakes says why it is slow', async () => {
    Object.assign(auth, { loading: true, hasStoredSession: false })
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})))
    await serverWaking()
    renderLogin()
    fireEvent.change(emailField(), { target: { value: 'student@purdue.edu' } })
    fireEvent.change(passwordField(), { target: { value: 'correct-horse-battery' } })
    fireEvent.click(formSubmit())

    expect(await screen.findByRole('status')).toHaveTextContent('Waking up the server.')
    expect(formSubmit()).toHaveTextContent('Please wait…')
  })
})

// Students sign in on shared lab and library computers. "Use a different
// account", or a code step that timed out, brought the form back with the last
// student's password still in it, and one press of the eye showed it.
describe('Login: leaving the code step', () => {
  test('"Use a different account" empties the email and password and hides the password', async () => {
    renderLogin()
    fireEvent.click(screen.getByRole('button', { name: 'Show password' }))
    await reachCodeStep()

    fireEvent.click(screen.getByRole('button', { name: 'Use a different account' }))

    expect(emailField()).toHaveValue('')
    expect(passwordField()).toHaveValue('')
    expect(passwordField()).toHaveAttribute('type', 'password')
    await waitFor(() => expect(emailField()).toHaveFocus())
  })

  test('a timed-out code step keeps the email, drops the password and puts focus on it', async () => {
    stubSignInApi({ resend: restartAnswer })
    renderLogin()
    await reachCodeStep()

    fireEvent.click(screen.getByRole('button', { name: 'Send a new code' }))

    await screen.findByRole('heading', { level: 1, name: 'Welcome back' })
    expect(emailField()).toHaveValue('student@purdue.edu')
    expect(passwordField()).toHaveValue('')
    await waitFor(() => expect(passwordField()).toHaveFocus())
  })

  test('a code that finds the sign-in over goes back to the password form', async () => {
    stubSignInApi({ verify: restartAnswer })
    renderLogin()
    await reachCodeStep()
    typeCode('123456')

    await screen.findByRole('heading', { level: 1, name: 'Welcome back' })
    expect(screen.getByRole('alert')).toHaveTextContent('This sign-in timed out.')
    expect(passwordField()).toHaveValue('')
    await waitFor(() => expect(passwordField()).toHaveFocus())
  })
})

// The redesigned step (handoff 2026-12-03): one labelled field drawn as six
// tiles that sends itself on the last digit, with no Verify button.
describe('Login: the code step', () => {
  test('one labelled field, sent to the masked address, with no Verify button', async () => {
    renderLogin()
    await reachCodeStep()

    expect(screen.getByLabelText('Verification code')).toBe(codeField())
    // A fresh field, not the password form's reused: autoFocus only runs on mount.
    expect(codeField()).toHaveFocus()
    expect(codeField()).toHaveAttribute('inputmode', 'numeric')
    expect(codeField()).toHaveAttribute('autocomplete', 'one-time-code')
    expect(screen.getByText('Sent to s***@purdue.edu')).toBeInTheDocument()
    expect(formSubmit()).toBeNull()
    // The trust choice goes out with the code, so it comes before the field.
    const trust = screen.getByLabelText(/Trust this device/)
    expect(trust.compareDocumentPosition(codeField()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  test('the sixth digit sends the code once, and nothing sends it again while it is out', async () => {
    let answer: (response: Response) => void = () => {}
    stubSignInApi({ verify: () => new Promise<Response>((resolve) => (answer = resolve)) })
    renderLoginWithLanding()
    await reachCodeStep()
    fireEvent.click(screen.getByLabelText(/Trust this device/))

    typeCode('02468')
    expect(verifyBodies()).toEqual([])
    typeCode('024680')
    expect(codeField()).toHaveAttribute('readonly')
    expect(codeNote()).toHaveTextContent('Verifying…')
    // Autofill landing on top, and Enter, while the first is still out.
    fireEvent.change(codeField(), { target: { value: '135791' } })
    fireEvent.submit(codeField().closest('form') as HTMLFormElement)

    expect(verifyBodies()).toEqual([{ code: '024680', trustDevice: true }])
    answer(signedIn())
    await waitFor(() => expect(codeNote()).toHaveTextContent('Verified'))
    expect(codeField()).toBeNull()
    expect(await signedInPage()).toBeInTheDocument()
    expect(verifyBodies()).toHaveLength(1)
  })

  test('a pasted code, spaces and all, sends the same single request', async () => {
    stubSignInApi({ verify: signedIn })
    renderLoginWithLanding()
    await reachCodeStep()

    fireEvent.change(codeField(), { target: { value: '012 345' } })

    expect(verifyBodies()).toEqual([{ code: '012345', trustDevice: false }])
    expect(await signedInPage()).toBeInTheDocument()
  })

  test('a wrong code says so, marks the field, and the next digit starts over', async () => {
    const answers = [() => wrongCode(4), signedIn]
    stubSignInApi({ verify: () => answers.shift()!() })
    renderLoginWithLanding()
    await reachCodeStep()
    typeCode('111111')

    await waitFor(() => expect(codeNote()).toHaveTextContent('Incorrect code. 4 tries left.'))
    expect(codeField()).toHaveAttribute('aria-invalid', 'true')
    expect(codeField()).toHaveAccessibleDescription('Incorrect code. 4 tries left.')
    expect(codeField()).toHaveFocus()
    // The wrong digits are selected, so typing replaces them.
    expect([codeField().selectionStart, codeField().selectionEnd]).toEqual([0, 6])

    typeCode('2')
    expect(codeField()).not.toHaveAttribute('aria-invalid')
    expect(codeNote()).toHaveTextContent('')
    typeCode('246810')
    expect(await signedInPage()).toBeInTheDocument()
    expect(verifyBodies().map((body) => body.code)).toEqual(['111111', '246810'])
  })

  test('the last try says "1 try left", and an answer with no count says "Try again"', async () => {
    const answers = [() => wrongCode(1), () => wrongCode()]
    stubSignInApi({ verify: () => answers.shift()!() })
    renderLogin()
    await reachCodeStep()

    typeCode('111111')
    await waitFor(() => expect(codeNote()).toHaveTextContent('Incorrect code. 1 try left.'))
    typeCode('222222')
    await waitFor(() => expect(codeNote()).toHaveTextContent('Incorrect code. Try again.'))
  })

  test('a connection error keeps the code and retries it', async () => {
    const answers: Answer[] = [() => Promise.reject(new TypeError('Failed to fetch')), signedIn]
    stubSignInApi({ verify: () => answers.shift()!() })
    renderLoginWithLanding()
    await reachCodeStep()
    typeCode('246810')

    await waitFor(() => expect(codeNote()).toHaveTextContent('Verification could not finish.'))
    expect(codeField()).toHaveValue('246810')
    expect(codeField()).not.toHaveAttribute('aria-invalid')

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await signedInPage()).toBeInTheDocument()
    expect(verifyBodies().map((body) => body.code)).toEqual(['246810', '246810'])
  })

  test('a server failure is a connection error, not a wrong code', async () => {
    stubSignInApi({ verify: () => new Response('Bad gateway', { status: 502 }) })
    renderLogin()
    await reachCodeStep()
    typeCode('246810')

    await waitFor(() => expect(codeNote()).toHaveTextContent('Verification could not finish.'))
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
  })
})

// Field errors were plain paragraphs: no aria-invalid, no aria-describedby, and
// focus stayed on the submit button, so a screen reader heard nothing.
describe('Login: field errors', () => {
  test('an empty sign-in marks both fields invalid, ties each message to its field and focuses the first', async () => {
    renderLogin()
    fireEvent.click(formSubmit())

    expect(emailField()).toHaveAttribute('aria-invalid', 'true')
    expect(emailField()).toHaveAccessibleDescription('Please enter a valid email.')
    expect(passwordField()).toHaveAttribute('aria-invalid', 'true')
    expect(passwordField()).toHaveAccessibleDescription('Please enter your password.')
    await waitFor(() => expect(emailField()).toHaveFocus())
  })

  test('a sign-up with a short, mismatched password focuses the password', async () => {
    renderLogin('/login?tab=signup')
    fireEvent.change(document.getElementById('name') as HTMLInputElement, { target: { value: 'Test Student' } })
    fireEvent.change(emailField(), { target: { value: 'student@purdue.edu' } })
    fireEvent.change(passwordField(), { target: { value: 'short' } })
    fireEvent.change(document.getElementById('confirm') as HTMLInputElement, { target: { value: 'other' } })
    fireEvent.click(formSubmit())

    expect(document.getElementById('name')).not.toHaveAttribute('aria-invalid')
    expect(passwordField()).toHaveAccessibleDescription('Password must be at least 8 characters.')
    expect(document.getElementById('confirm')).toHaveAccessibleDescription('Passwords do not match.')
    await waitFor(() => expect(passwordField()).toHaveFocus())
  })

  test('fields without an error carry no aria-invalid', () => {
    renderLogin()
    expect(emailField()).not.toHaveAttribute('aria-invalid')
    expect(emailField()).not.toHaveAttribute('aria-describedby')
  })
})

describe('Login: controls and headings', () => {
  // The eye button was announced as just "button", and the mode switch gave
  // no sign of which mode was on.
  test('the eye button says what it does and the mode switch says which mode is on', () => {
    renderLogin()
    fireEvent.click(screen.getByRole('button', { name: 'Show password' }))
    expect(passwordField()).toHaveAttribute('type', 'text')
    expect(screen.getByRole('button', { name: 'Hide password' })).toBeInTheDocument()

    expect(screen.getByRole('button', { name: 'Sign in', pressed: true })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Create account', pressed: false }))
    expect(screen.getByRole('button', { name: 'Create account', pressed: true })).toBeInTheDocument()
  })

  // The desktop brand panel carried a second h1.
  test('the form title is the one h1', () => {
    renderLogin()
    const headings = screen.getAllByRole('heading', { level: 1 })
    expect(headings).toHaveLength(1)
    expect(headings[0]).toHaveTextContent('Welcome back')
  })

  // Issue #526. The Terms rest on "by creating an account or using BoilerIndy",
  // but the screen only linked Privacy, on the sign-up tab, and Google signs
  // students up from either tab with no notice at all.
  test('both tabs show the Terms and Privacy agreement and the age line above the email form', () => {
    renderLogin()
    const terms = screen.getByRole('link', { name: 'Terms of Service' })
    expect(terms).toHaveAttribute('href', '/terms?from=signin')
    expect(screen.getByRole('link', { name: 'Privacy Policy' })).toHaveAttribute('href', '/privacy?from=signin')
    const notice = terms.closest('p') as HTMLParagraphElement
    expect(notice).toHaveTextContent('By continuing you agree to the Terms of Service and Privacy Policy and confirm you are 13 or older.')
    // Ahead of the email field in document order, so it is read before either action.
    expect(notice.compareDocumentPosition(emailField()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Create account', pressed: false }))
    expect(screen.getByRole('link', { name: 'Terms of Service' })).toHaveAttribute('href', '/terms?from=signup')
    expect(screen.getByRole('link', { name: 'Privacy Policy' })).toHaveAttribute('href', '/privacy?from=signup')
  })

  test('the reset-password form leaves the agreement out', () => {
    renderLogin()
    fireEvent.click(screen.getByRole('button', { name: 'Forgot password?' }))
    expect(screen.queryByRole('link', { name: 'Terms of Service' })).not.toBeInTheDocument()
  })

  // The button that had focus unmounts as the forms swap, so focus fell to
  // the page and a screen reader heard nothing of the new form.
  test('"Forgot password?" and "Back to sign in" move focus to the email field', async () => {
    renderLogin()
    fireEvent.click(screen.getByRole('button', { name: 'Forgot password?' }))
    await screen.findByRole('heading', { level: 1, name: 'Reset your password' })
    await waitFor(() => expect(emailField()).toHaveFocus())

    fireEvent.click(screen.getByRole('button', { name: 'Back to sign in' }))
    await screen.findByRole('heading', { level: 1, name: 'Welcome back' })
    await waitFor(() => expect(emailField()).toHaveFocus())
  })
})
