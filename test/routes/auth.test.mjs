import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { format } from 'node:util'
import crypto from 'node:crypto'
import express from 'express'
import session from 'express-session'
import { createAppleTokenRevoker } from '../../src/appleTokenRevoke.mjs'
import { createCrossSiteWriteGuard } from '../../src/crossSiteWrites.mjs'
import { createAuthRouter } from '../../src/routes/auth.mjs'
import { createOnboardingSummaryCache } from '../../src/onboardingSummaryCache.mjs'
import { hashPassword } from '../../src/passwordHash.mjs'
import { SESSION_COOKIE_NAME } from '../../src/publicReadKey.mjs'
import { createPurdueLinkHandoff } from '../../src/purdueLinkHandoff.mjs'
import { isSessionStale } from '../../src/sessionFreshness.mjs'
import { UpstreamError } from '../../src/upstreamFetch.mjs'
import { fakeSupabase, hasCall, operation } from './fakeSupabase.mjs'

// Issue #191: student auth, the profile and the Purdue link as a feature
// router, booted on a small app behind the real express-session (a
// MemoryStore under the server's cookie name, rolling as on the server) with
// server.mjs's cross-site write guard, express.json and the req.body shim in
// front (the mock Purdue link route parses its own form body, as on the
// server), so regenerate, save and destroy and the cookie they send are the
// real ones.
// getUserById, getCurrentUser and requireAuth read an in-memory users table
// the way the server's do (getCurrentUser applies isSessionStale), the
// Supabase client is the recording fake plus an `auth` fake, the limiters
// record their hits, the Purdue link handoff is the real one, and a local CAS
// stub answers PURDUE_CAS_VALIDATE_URL.

const U1 = '11111111-1111-4111-8111-111111111111'
const U2 = '22222222-2222-4222-8222-222222222222'
const U3 = '33333333-3333-4333-8333-333333333333'
const PASSWORD = 'correct horse battery'
const NEW_PASSWORD = 'a brand new passphrase'
const CLIENT = 'https://app.example'
const BACKEND = 'https://api.example'
const CAS_LOGIN = 'https://cas.example/cas/login'
const HANDOFF_SECRET = 'auth-router-test-handoff-secret-0123456789'
const DAY = 24 * 60 * 60 * 1000

const STUDENT = {
  id: U1,
  email: 'pete@example.com',
  display_name: 'Pete',
  auth_provider: 'email',
  password_hash: '',
  purdue_email: null,
  purdue_username: null,
  analytics_opt_out: false,
  password_changed_at: null,
  is_admin: false,
}
const OTHER = { ...STUDENT, id: U2, email: 'other@example.com', display_name: 'Other' }

const SIGNED_OUT_401 = { error: { message: 'You must sign in to access this resource.', status: 401 } }
const AUTH_CONFIG_MOCK = {
  authProvider: 'local',
  purdueAuthMode: 'mock',
  supportsPurdueLink: true,
  supportedSources: ['purdue_schedule_ical', 'brightspace_ical'],
}

const ROUTES = [
  ['GET', '/api/auth-config'],
  ['GET', '/api/session'],
  ['POST', '/api/auth/register-supabase', {}],
  ['POST', '/api/auth/sign-in', {}],
  ['POST', '/api/sign-out'],
  ['POST', '/api/auth/supabase-sync', {}],
  ['GET', '/auth/purdue/connect'],
  ['POST', '/auth/purdue/dev/link', {}],
  ['POST', '/api/purdue/mock-link', {}],
  ['POST', '/api/purdue/link-token'],
  ['GET', '/auth/purdue/callback'],
  ['GET', '/api/me/profile'],
  ['PATCH', '/api/me/profile', {}],
  ['POST', '/api/me/delete-account', {}],
]

const TABLES = ['users', 'linked_sources', 'calendar_items', 'sign_in_challenges', 'push_subscriptions', 'push_devices']

// One table of the in-memory database, answering a recorded chain the way
// PostgREST would: eq, neq and is filters, a head count, insert, update and
// delete (rows come back when the chain selects them), and single (PGRST116
// unless exactly one row matched).
function answer(table, chain) {
  const filters = chain.filter((c) => ['eq', 'neq', 'is'].includes(c.method))
  const matches = (row) =>
    filters.every(({ method, args: [column, value] }) => {
      if (method === 'is') return (row[column] ?? null) === value
      if (method === 'neq') return row[column] !== value
      return row[column] === value
    })
  const op = operation(chain)
  let rows
  if (op === 'insert') {
    rows = [].concat(chain.find((c) => c.method === 'insert').args[0]).map((row) => ({ ...row }))
    table.push(...rows)
  } else if (op === 'update') {
    const patch = chain.find((c) => c.method === 'update').args[0]
    rows = table.filter(matches)
    for (const row of rows) Object.assign(row, patch)
  } else if (op === 'delete') {
    rows = table.filter(matches)
    for (const row of rows) table.splice(table.indexOf(row), 1)
  } else {
    rows = table.filter(matches)
    if (chain.find((c) => c.method === 'select')?.args[1]?.head) return { data: null, count: rows.length, error: null }
  }
  const copies = rows.map((row) => structuredClone(row))
  if (hasCall(chain, 'single')) {
    return copies.length === 1
      ? { data: copies[0], error: null }
      : { data: null, error: { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' } }
  }
  if (op !== 'select' && !hasCall(chain, 'select')) return { data: null, error: null }
  return { data: copies, error: null }
}

/** A local CAS: answers /cas/serviceValidate from `cas`, recording each service and ticket. */
async function startCas(cas) {
  const requests = []
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    requests.push({ service: url.searchParams.get('service'), ticket: url.searchParams.get('ticket') })
    if (cas.status && cas.status !== 200) {
      res.writeHead(cas.status, { 'Content-Type': 'text/plain' })
      return res.end('CAS is down')
    }
    res.writeHead(200, { 'Content-Type': 'application/xml' })
    if (!cas.user) return res.end('<cas:serviceResponse><cas:authenticationFailure code="INVALID_TICKET"/></cas:serviceResponse>')
    const mail = cas.mail ? `<cas:attributes><cas:mail>${cas.mail}</cas:mail></cas:attributes>` : ''
    res.end(`<cas:serviceResponse><cas:authenticationSuccess><cas:user>${cas.user}</cas:user>${mail}</cas:authenticationSuccess></cas:serviceResponse>`)
  })
  server.listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  return { server, requests, validateUrl: `http://127.0.0.1:${server.address().port}/cas/serviceValidate` }
}

async function withApp(options, run) {
  const {
    seed = {},
    purdueAuthMode = 'mock',
    gotrue: gotrueSeed = {},
    tokens = {},
    verifyError = null,
    authErrors = {},
    newAuthId = U3,
    linkError = null,
    block = [],
    cas = null,
    adminEmails = [],
    twoFactor = false,
    syncGate = false,
    passkeys = false,
    production = false,
    emailConfigured = true,
    // Sends that throw, as a Resend outage would, before the rest go through.
    failedSends = 0,
    // Milliseconds each session read and write waits, so parallel requests each
    // load the session before any of them saves, as on a remote store.
    storeDelayMs = 0,
    // Milliseconds each query waits before it runs, so the queries of parallel
    // requests interleave. Each still runs whole when its turn comes, as one SQL
    // statement does, which is what makes a compare-and-swap hold. A function
    // (table, chain) => ms slows one kind of query more than the rest.
    dbDelayMs = 0,
    // The Sign in with Apple revoker delete-account calls; the real one with
    // no settings, as on a server without the APPLE_* variables, unless a test
    // hands in another.
    appleTokenRevoker = createAppleTokenRevoker(),
  } = options
  const purdueLinkingEnabled = purdueAuthMode !== 'off'
  const db = Object.fromEntries(TABLES.map((name) => [name, structuredClone(seed[name] ?? [])]))
  const failures = {}
  const supabase = fakeSupabase(
    Object.fromEntries(
      TABLES.map((name) => [
        name,
        (chain) => {
          const run = () => {
            const error = failures[name]?.(chain)
            return error ? { data: null, count: null, error } : answer(db[name], chain)
          }
          const delay = typeof dbDelayMs === 'function' ? dbDelayMs(name, chain) : dbDelayMs
          return delay ? new Promise((resolve) => setTimeout(() => resolve(run()), delay)) : run()
        },
      ]),
    ),
  )
  // Supabase Auth: email -> { id, password, metadata }.
  const gotrue = structuredClone(gotrueSeed)
  const authCalls = []
  supabase.auth = {
    async getUser(token) {
      authCalls.push(['getUser', token])
      const user = tokens[token]
      return user ? { data: { user }, error: null } : { data: { user: null }, error: { message: 'invalid JWT' } }
    },
    admin: {
      async createUser(attrs) {
        authCalls.push(['createUser', attrs])
        if (authErrors.createUser) return { data: null, error: authErrors.createUser }
        if (gotrue[attrs.email]) return { data: null, error: { code: 'email_exists', message: 'A user with this email address has already been registered' } }
        gotrue[attrs.email] = { id: newAuthId, password: attrs.password, metadata: attrs.user_metadata }
        return { data: { user: { id: newAuthId, email: attrs.email } }, error: null }
      },
      async updateUserById(id, attrs) {
        authCalls.push(['updateUserById', id, attrs])
        if (authErrors.updateUserById) return { data: null, error: authErrors.updateUserById }
        const entry = Object.values(gotrue).find((e) => e.id === id)
        if (entry && attrs.password) entry.password = attrs.password
        return { data: {}, error: null }
      },
      async deleteUser(id) {
        authCalls.push(['deleteUser', id])
        return { data: null, error: authErrors.deleteUser ?? null }
      },
    },
  }
  const verifyCalls = []
  const verifySupabasePassword = async (email, password) => {
    verifyCalls.push([email, password])
    if (verifyError) throw verifyError
    const entry = gotrue[email]
    return entry && entry.password === password ? { id: entry.id, email, user_metadata: entry.metadata || {} } : null
  }
  // The session core, as server.mjs has it, over the in-memory users table.
  const lookups = []
  const getUserById = async (userId) => {
    if (!userId) return null
    lookups.push(userId)
    const row = db.users.find((u) => u.id === userId)
    return row ? structuredClone(row) : null
  }
  const getCurrentUser = async (req) => {
    const user = await getUserById(req.session.userId)
    if (!user) return null
    if (isSessionStale(user.password_changed_at, req.session.authAt)) return null
    return user
  }
  const requireAuth = async (req, res, next) => {
    const user = await getCurrentUser(req)
    if (!user) return res.status(401).json(SIGNED_OUT_401)
    req.currentUser = user
    next()
  }
  const admins = new Set(adminEmails)
  const isAdminEmail = (email) => admins.has(String(email ?? '').trim().toLowerCase())
  const isUserAdmin = (user) => {
    if (!user?.email) return false
    if (user.is_admin) return true
    return isAdminEmail(user.email)
  }
  const linkCalls = []
  const linkPurdueIdentity = async (userId, { email }) => {
    linkCalls.push([userId, email])
    if (linkError) throw linkError
    const row = db.users.find((u) => u.id === userId)
    Object.assign(row, { purdue_email: email, purdue_username: email.split('@')[0] })
    return structuredClone(row)
  }
  const onboardingSummaryCache = createOnboardingSummaryCache()
  const invalidated = []
  const realInvalidate = onboardingSummaryCache.invalidate.bind(onboardingSummaryCache)
  onboardingSummaryCache.invalidate = (userId) => {
    invalidated.push(userId)
    return realInvalidate(userId)
  }
  const purdueLinkHandoff = createPurdueLinkHandoff({ secret: HANDOFF_SECRET })
  const limiterHits = []
  const limiter = (name) => (req, res, next) => {
    limiterHits.push(`${name} ${req.method} ${req.path}`)
    if (!block.includes(name)) return next()
    if (name === 'purdue-link-flow') return res.redirect(`${CLIENT}/settings?error=purdue-link-throttled`)
    res.status(429).json({ error: { message: 'Too many requests.', status: 429 } })
  }

  // Mail the router sends; `codes` holds each two-step code it carried.
  const mail = []
  const codes = []
  let sendsToFail = failedSends
  const sendEmail = async (message) => {
    if (sendsToFail > 0) {
      sendsToFail -= 1
      throw new Error('Resend send failed (500): outage')
    }
    mail.push(message)
    const code = />(\d{6})</.exec(message.html)?.[1]
    if (code) codes.push(code)
    return emailConfigured ? { sent: true } : { sent: false, skipped: true }
  }
  // Mid-test outage: the next `n` sends throw.
  const failNextSends = (n) => {
    sendsToFail = n
  }
  // The login-code-mail window: records the account each code email is
  // counted against, and is over its cap when the test blocks it.
  const mailWindowHits = []
  const signInCodeMailWindow = {
    hit(key) {
      mailWindowHits.push(key)
      return { allowed: !block.includes('login-code-mail'), resetAt: Date.now() + 60 * 60 * 1000 }
    },
  }

  const savedEnv = { login: process.env.PURDUE_CAS_LOGIN_URL, validate: process.env.PURDUE_CAS_VALIDATE_URL, dev: process.env.DEV_PURDUE_EMAIL }
  delete process.env.DEV_PURDUE_EMAIL
  let casStub = null
  if (cas) {
    casStub = await startCas(cas)
    process.env.PURDUE_CAS_LOGIN_URL = CAS_LOGIN
    process.env.PURDUE_CAS_VALIDATE_URL = casStub.validateUrl
  } else {
    delete process.env.PURDUE_CAS_LOGIN_URL
    delete process.env.PURDUE_CAS_VALIDATE_URL
  }

  const store = new session.MemoryStore()
  if (storeDelayMs) {
    for (const method of ['get', 'set']) {
      const original = store[method].bind(store)
      store[method] = (...args) => setTimeout(() => original(...args), storeDelayMs)
    }
  }
  const app = express()
  app.use(createCrossSiteWriteGuard({ trustedOrigins: [CLIENT, BACKEND] }))
  app.use(express.json())
  // server.mjs's body shim (issue #291): Express 5 leaves req.body undefined on a bodyless request.
  app.use((req, _res, next) => {
    if (req.body === undefined) req.body = {}
    next()
  })
  app.use(
    session({
      name: SESSION_COOKIE_NAME,
      secret: 'auth-router-test-session-secret',
      store,
      resave: false,
      saveUninitialized: false,
      rolling: true,
      cookie: { httpOnly: true, sameSite: 'lax', secure: false, maxAge: 14 * DAY },
    }),
  )
  // Test only: merge the body into the session.
  app.post('/test/session', (req, res) => {
    Object.assign(req.session, req.body)
    res.json({ ok: true })
  })
  app.use(
    createAuthRouter({
      supabase,
      requireAuth,
      getCurrentUser,
      getUserById,
      isUserAdmin,
      isAdminEmail,
      verifySupabasePassword,
      linkPurdueIdentity,
      onboardingSummaryCache,
      purdueLinkHandoff,
      publicBaseUrl: BACKEND,
      clientAppUrl: CLIENT,
      purdueAuthMode,
      purdueLinkingEnabled,
      accountCreateRateLimit: limiter('account-create'),
      signInRateLimit: limiter('sign-in'),
      sessionSyncIpRateLimit: limiter('session-sync-ip'),
      sessionSyncRateLimit: limiter('session-sync'),
      purdueLinkTokenRateLimit: limiter('purdue-link-token'),
      purdueLinkFlowRateLimit: limiter('purdue-link-flow'),
      userWriteRateLimit: limiter('user-write'),
      loginCodeRateLimit: limiter('login-code'),
      loginCodeAccountRateLimit: limiter('login-code-account'),
      loginCodeSendRateLimit: limiter('login-code-send'),
      signInCodeMailWindow,
      loginTwoFactorEnabled: twoFactor,
      loginTwoFactorSyncGate: syncGate,
      passkeySignIn: passkeys,
      twoFactorSecret: 'auth-router-test-two-factor-secret',
      sendEmail,
      isEmailConfigured: () => emailConfigured,
      isProduction: production,
      appleTokenRevoker,
    }),
  )
  const server = app.listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  const base = `http://127.0.0.1:${server.address().port}`

  const call = async (method, path, { body, form, cookie, headers: extra = {} } = {}) => {
    const headers = { ...extra }
    let payload
    if (form !== undefined) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded'
      payload = new URLSearchParams(form).toString()
    } else if (body !== undefined) {
      headers['Content-Type'] = 'application/json'
      payload = JSON.stringify(body)
    }
    if (cookie) headers.Cookie = cookie
    const response = await fetch(base + path, { method, headers, body: payload, redirect: 'manual' })
    const text = await response.text()
    const setCookies = response.headers.getSetCookie()
    const pairs = setCookies.map((c) => c.split(';')[0]).filter((p) => p.startsWith(`${SESSION_COOKIE_NAME}=`))
    const live = pairs.find((p) => p.length > SESSION_COOKIE_NAME.length + 1) ?? null
    const isJson = (response.headers.get('content-type') || '').includes('application/json')
    return {
      status: response.status,
      text,
      body: isJson && text ? JSON.parse(text) : null,
      type: response.headers.get('content-type') || '',
      location: response.headers.get('location'),
      setCookies,
      sessionCookie: setCookies.find((c) => c.startsWith(`${SESSION_COOKIE_NAME}=`)) ?? null,
      cookie: live,
      cleared: pairs.some((p) => p === `${SESSION_COOKIE_NAME}=`),
    }
  }
  const sessionFor = async (fields) => {
    const res = await call('POST', '/test/session', { body: fields })
    assert.ok(res.cookie, 'the test session got a cookie')
    return res.cookie
  }
  // Every session in the store.
  const sessions = () =>
    new Promise((resolve, reject) => {
      store.all((err, all) => {
        if (err) return reject(err)
        resolve(Object.entries(all || {}).map(([sid, s]) => ({ sid, ...s })))
      })
    })
  const sidOf = (cookie) => decodeURIComponent(cookie.split('=')[1]).slice(2).split('.')[0]
  try {
    await run({
      call, sessionFor, sessions, sidOf, db, failures, supabase, gotrue, authCalls, verifyCalls, lookups,
      linkCalls, invalidated, onboardingSummaryCache, purdueLinkHandoff, limiterHits, cas: casStub, mail, codes,
      mailWindowHits, failNextSends,
    })
  } finally {
    await new Promise((resolve) => server.close(resolve))
    if (casStub) await new Promise((resolve) => casStub.server.close(resolve))
    for (const [key, name] of [['login', 'PURDUE_CAS_LOGIN_URL'], ['validate', 'PURDUE_CAS_VALIDATE_URL'], ['dev', 'DEV_PURDUE_EMAIL']]) {
      if (savedEnv[key] === undefined) delete process.env[name]
      else process.env[name] = savedEnv[key]
    }
  }
}

/** Every console line the block writes, while it runs. */
async function quietly(block) {
  const lines = []
  const saved = { log: console.log, warn: console.warn, error: console.error }
  for (const level of Object.keys(saved)) console[level] = (...args) => lines.push(format(...args))
  try {
    await block(lines)
  } finally {
    Object.assign(console, saved)
  }
  return lines
}

const isRecent = (iso) => Math.abs(Date.parse(iso) - Date.now()) < 60 * 1000
// express-session sends a lifetime as Expires: the seconds from now to it.
const maxAgeOf = (setCookie) => {
  const expires = /Expires=([^;]+)/i.exec(setCookie || '')?.[1]
  return expires ? Math.round((Date.parse(expires) - Date.now()) / DAY) * DAY / 1000 : NaN
}
// The same, in whole minutes, for a cookie that lives less than a day.
const minutesLeftOf = (setCookie) => {
  const expires = /Expires=([^;]+)/i.exec(setCookie || '')?.[1]
  return expires ? Math.round((Date.parse(expires) - Date.now()) / 60000) : NaN
}

// ── Signed out, limiters and the session read ───────────────────────────────

test('signed out: the limiter hit list across all fourteen routes, under the bucket names, and no query', async () => {
  await withApp({}, async ({ call, supabase, limiterHits, authCalls, verifyCalls }) => {
    const statuses = []
    for (const [method, path, body] of ROUTES) statuses.push((await call(method, path, { body })).status)
    assert.deepEqual(statuses, [200, 200, 400, 401, 200, 401, 401, 401, 401, 401, 401, 401, 401, 401])
    assert.deepEqual(limiterHits, [
      'account-create POST /api/auth/register-supabase',
      'sign-in POST /api/auth/sign-in',
      'session-sync-ip POST /api/auth/supabase-sync',
      'session-sync POST /api/auth/supabase-sync',
      'purdue-link-flow GET /auth/purdue/connect',
      'purdue-link-flow POST /auth/purdue/dev/link',
      'user-write POST /api/purdue/mock-link',
      'purdue-link-token POST /api/purdue/link-token',
      'purdue-link-flow GET /auth/purdue/callback',
      'sign-in PATCH /api/me/profile',
      'sign-in POST /api/me/delete-account',
    ])
    assert.equal(supabase.queries.length, 0)
    assert.deepEqual(authCalls, [])
    assert.deepEqual(verifyCalls, [])
  })
})

test('signed out: the auth-gated routes answer the 401 envelope, the session read is unauthenticated and sets no cookie', async () => {
  await withApp({}, async ({ call, supabase, linkCalls }) => {
    const gated = [
      ['POST', '/api/purdue/mock-link', { email: 'pete@purdue.edu' }],
      ['POST', '/api/purdue/link-token'],
      ['GET', '/api/me/profile'],
      ['PATCH', '/api/me/profile', { name: 'Pete' }],
      ['POST', '/api/me/delete-account', { password: PASSWORD, confirmation: 'DELETE' }],
      ['GET', '/auth/purdue/connect'],
      ['POST', '/auth/purdue/dev/link', { email: 'pete@purdue.edu' }],
      ['GET', '/auth/purdue/callback?ticket=ST-1&state=x'],
    ]
    for (const [method, path, body] of gated) {
      const res = await call(method, path, { body })
      assert.equal(res.status, 401, `${method} ${path}`)
      assert.deepEqual(res.body, SIGNED_OUT_401)
    }
    const probe = await call('GET', '/api/session')
    assert.equal(probe.status, 200)
    assert.deepEqual(probe.body, { authenticated: false, session: null })
    assert.equal(probe.sessionCookie, null)
    const config = await call('GET', '/api/auth-config')
    assert.deepEqual(config.body, AUTH_CONFIG_MOCK)
    assert.equal(config.sessionCookie, null)
    assert.equal(supabase.queries.length, 0)
    assert.deepEqual(linkCalls, [])
  })
})

test('auth-config reports the Purdue mode and whether linking is on', async () => {
  await withApp({ purdueAuthMode: 'off' }, async ({ call }) => {
    assert.deepEqual((await call('GET', '/api/auth-config')).body, { ...AUTH_CONFIG_MOCK, purdueAuthMode: 'off', supportsPurdueLink: false })
  })
  await withApp({ purdueAuthMode: 'cas' }, async ({ call }) => {
    assert.deepEqual((await call('GET', '/api/auth-config')).body, { ...AUTH_CONFIG_MOCK, purdueAuthMode: 'cas' })
  })
})

test('a blocking flow limiter answers the three flow routes before any user lookup, with a token or a session', async () => {
  await withApp({ seed: { users: [STUDENT] }, block: ['purdue-link-flow'] }, async ({ call, sessionFor, lookups, purdueLinkHandoff, linkCalls, supabase }) => {
    const cookie = await sessionFor({ userId: U1 })
    const { token } = purdueLinkHandoff.issue(U1)
    const paths = [
      ['GET', '/auth/purdue/connect'],
      ['POST', '/auth/purdue/dev/link'],
      ['GET', '/auth/purdue/callback?ticket=ST-1'],
    ]
    for (const [method, path] of paths) {
      for (const opts of [{ cookie }, { cookie, form: { t: token, email: 'pete@purdue.edu' } }]) {
        const target = method === 'GET' && opts.form ? `${path}${path.includes('?') ? '&' : '?'}t=${encodeURIComponent(token)}` : path
        const res = await call(method, target, method === 'GET' ? { cookie } : opts)
        assert.equal(res.status, 302, `${method} ${target}`)
        assert.equal(res.location, `${CLIENT}/settings?error=purdue-link-throttled`)
      }
    }
    assert.deepEqual(lookups, [])
    assert.deepEqual(linkCalls, [])
    assert.equal(supabase.queries.length, 0)
  })
})

test('the session payload: two head counts on a cache miss and none on a hit, isAdmin and expiresAt', async () => {
  const seed = {
    users: [{ ...STUDENT, purdue_email: 'pete@purdue.edu', purdue_username: 'pete' }],
    linked_sources: [{ id: 's1', user_id: U1 }, { id: 's2', user_id: U2 }],
    calendar_items: [
      { id: 'c1', user_id: U1, category: 'class' },
      { id: 'c2', user_id: U1, category: 'class' },
      { id: 'c3', user_id: U1, category: 'event' },
    ],
  }
  await withApp({ seed, adminEmails: ['pete@example.com'] }, async ({ call, sessionFor, supabase }) => {
    const cookie = await sessionFor({ userId: U1 })
    const first = await call('GET', '/api/session', { cookie })
    assert.equal(first.body.authenticated, true)
    const payload = first.body.session
    assert.deepEqual(payload.user, {
      id: U1,
      email: 'pete@example.com',
      name: 'Pete',
      authProvider: 'email',
      purdueEmail: 'pete@purdue.edu',
      purdueUsername: 'pete',
      hasPurdueLinked: true,
      analyticsOptOut: false,
      aiOptIn: false,
      calendarRemindersOff: false,
      isAdmin: true,
    })
    assert.deepEqual(payload.onboarding, {
      linkedSourceCount: 1,
      classCount: 2,
      hasPurdueLinked: true,
      needsPurdueConnection: false,
      needsScheduleSource: false,
    })
    assert.ok(Math.abs(Date.parse(payload.expiresAt) - (Date.now() + 14 * DAY)) < 60 * 1000)
    const [sources, classes] = supabase.queries
    assert.equal(supabase.queries.length, 2)
    assert.equal(sources.table, 'linked_sources')
    assert.ok(hasCall(sources.chain, 'select', '*', { count: 'exact', head: true }))
    assert.ok(hasCall(sources.chain, 'eq', 'user_id', U1))
    assert.equal(classes.table, 'calendar_items')
    assert.ok(hasCall(classes.chain, 'eq', 'user_id', U1))
    assert.ok(hasCall(classes.chain, 'eq', 'category', 'class'))
    // A hit: no query.
    const second = await call('GET', '/api/session', { cookie })
    assert.deepEqual(second.body.session.onboarding, payload.onboarding)
    assert.equal(supabase.queries.length, 2)
  })
  await withApp({ seed: { users: [STUDENT] } }, async ({ call, sessionFor }) => {
    const cookie = await sessionFor({ userId: U1 })
    const res = await call('GET', '/api/me/profile', { cookie })
    assert.equal(res.status, 200)
    assert.equal(res.body.user.isAdmin, false)
    assert.equal(res.body.user.hasPurdueLinked, false)
    assert.deepEqual(Object.keys(res.body), ['user'])
  })
})

// ── Addresses ADMIN_EMAILS lists ────────────────────────────────────────────
//
// Whichever account holds an address ADMIN_EMAILS lists is an admin. While one
// was unclaimed, a visitor could sign up with it, or a student move their own
// account to it in Settings: neither proves the inbox.

const ADMIN_ADDRESS = 'owner@example.com'
const RESERVED = { error: { message: 'That email address is reserved. Sign in with Google to use it.', status: 403, code: 'email-reserved' } }

test('a password sign-up cannot take an address ADMIN_EMAILS lists, however it is spelled', async () => {
  await withApp({ seed: { users: [STUDENT] }, adminEmails: [ADMIN_ADDRESS] }, async ({ call, authCalls, db, sessions }) => {
    for (const email of [ADMIN_ADDRESS, ' Owner@Example.COM ']) {
      const res = await call('POST', '/api/auth/register-supabase', { body: { email, password: NEW_PASSWORD, name: 'Not The Owner' } })
      assert.equal(res.status, 403, email)
      assert.deepEqual(res.body, RESERVED)
    }
    assert.deepEqual(authCalls, [])
    assert.equal(db.users.length, 1)
    assert.deepEqual(await sessions(), [])
  })
})

test('Settings cannot move an account to an address ADMIN_EMAILS lists, so the change grants no admin', async () => {
  const gotrue = { 'pete@example.com': { id: U1, password: PASSWORD } }
  await withApp({ seed: { users: [STUDENT] }, gotrue, adminEmails: [ADMIN_ADDRESS] }, async ({ call, sessionFor, authCalls, db }) => {
    const cookie = await sessionFor({ userId: U1 })
    const res = await call('PATCH', '/api/me/profile', { cookie, body: { email: 'Owner@Example.com', currentPassword: PASSWORD } })
    assert.equal(res.status, 400)
    assert.deepEqual(res.body, { error: { message: 'That email address is reserved.', status: 400 } })
    assert.deepEqual(authCalls, [])
    assert.equal(db.users[0].email, 'pete@example.com')
    assert.equal((await call('GET', '/api/me/profile', { cookie })).body.user.isAdmin, false)

    // Any other address still moves.
    const moved = await call('PATCH', '/api/me/profile', { cookie, body: { email: 'pete2@example.com', currentPassword: PASSWORD } })
    assert.equal(moved.status, 200)
    assert.equal(db.users[0].email, 'pete2@example.com')
  })
})

test('supabase-sync makes the account for an address ADMIN_EMAILS lists only from a Google sign-in, and that account then signs in with a password as before', async () => {
  const OWNER = { id: U2, email: ADMIN_ADDRESS }
  const passwordToken = fakeJwt(['password'])
  const googleToken = fakeJwt(['oauth'])
  const body = { supabaseUserId: U2, email: ADMIN_ADDRESS, provider: 'google' }
  await withApp({ tokens: { [passwordToken]: OWNER, [googleToken]: OWNER }, adminEmails: [ADMIN_ADDRESS] }, async ({ call, db }) => {
    // A Supabase user someone made for the address, with a password.
    const refused = await call('POST', '/api/auth/supabase-sync', { body, headers: { Authorization: `Bearer ${passwordToken}` } })
    assert.equal(refused.status, 403)
    assert.deepEqual(refused.body, RESERVED)
    assert.equal(db.users.length, 0)

    const made = await call('POST', '/api/auth/supabase-sync', { body, headers: { Authorization: `Bearer ${googleToken}` } })
    assert.equal(made.status, 200)
    assert.equal(made.body.session.user.isAdmin, true)

    const again = await call('POST', '/api/auth/supabase-sync', { body, headers: { Authorization: `Bearer ${passwordToken}` } })
    assert.equal(again.status, 200)
  })
})

// ── Register ────────────────────────────────────────────────────────────────

test('register refuses a bad email, a short or long password, a bad name and a taken email, starting no session', async () => {
  await withApp({ seed: { users: [STUDENT] } }, async ({ call, authCalls, supabase, sessions }) => {
    const cases = [
      [{ email: 'nope', password: PASSWORD }, 'Please enter a valid email address.'],
      [{ email: 'new@example.com', password: 'short' }, 'Password must be at least 8 characters.'],
      [{ email: 'new@example.com', password: 'x'.repeat(129) }, 'Password must be at most 128 characters.'],
      [{ email: 'new@example.com', password: PASSWORD, name: 42 }, 'Display name must be text up to 80 characters.'],
    ]
    for (const [body, message] of cases) {
      const res = await call('POST', '/api/auth/register-supabase', { body })
      assert.equal(res.status, 400)
      assert.deepEqual(res.body, { error: { message, status: 400 } })
    }
    assert.equal(supabase.queries.length, 0)
    const taken = await call('POST', '/api/auth/register-supabase', { body: { email: ' PETE@example.com ', password: PASSWORD } })
    assert.equal(taken.status, 400)
    assert.deepEqual(taken.body, { error: { message: 'An account with that email already exists.', status: 400 } })
    assert.ok(hasCall(supabase.queries[0].chain, 'eq', 'email', 'pete@example.com'))
    assert.deepEqual(authCalls, [])
    assert.deepEqual(await sessions(), [])
  })
})

test('register maps GoTrue refusals: an existing address to its message, anything else to one generic line', async () => {
  await withApp({ gotrue: { 'new@example.com': { id: U3, password: 'x' } } }, async ({ call }) => {
    const res = await call('POST', '/api/auth/register-supabase', { body: { email: 'new@example.com', password: PASSWORD } })
    assert.equal(res.status, 400)
    assert.deepEqual(res.body, { error: { message: 'An account with that email already exists.', status: 400 } })
  })
  const rejected = { code: 'weak_password', message: 'Password should contain new@example.com' }
  await withApp({ authErrors: { createUser: rejected } }, async ({ call, db }) => {
    const lines = await quietly(async () => {
      const res = await call('POST', '/api/auth/register-supabase', { body: { email: 'new@example.com', password: PASSWORD } })
      assert.equal(res.status, 400)
      assert.deepEqual(res.body, {
        error: { message: 'Could not create your account. Check the email and password and try again.', status: 400 },
      })
    })
    assert.ok(lines.some((l) => l.includes('[register] GoTrue rejected sign-up') && l.includes('weak_password')))
    assert.deepEqual(db.users, [])
  })
})

test('register answers 500 when the profile insert fails, starting no session', async () => {
  await withApp({}, async ({ call, failures, sessions }) => {
    failures.users = (chain) => (operation(chain) === 'insert' ? { code: 'XX000', message: 'connection reset' } : null)
    await quietly(async () => {
      const res = await call('POST', '/api/auth/register-supabase', { body: { email: 'new@example.com', password: PASSWORD } })
      assert.equal(res.status, 500)
      assert.deepEqual(res.body, { error: { message: 'Could not create your profile.', status: 500 } })
      assert.equal(res.cookie, null)
    })
    assert.deepEqual(await sessions(), [])
  })
})

test('register creates the Auth user and the profile row, answers 201 with a fresh session, and rememberMe keeps it 30 days', async () => {
  await withApp({}, async ({ call, db, authCalls, sessions, sidOf }) => {
    const res = await call('POST', '/api/auth/register-supabase', {
      body: { email: ' New@Example.com ', password: PASSWORD, name: '  New   Student ' },
    })
    assert.equal(res.status, 201)
    assert.ok(res.cookie)
    assert.equal(res.body.session.user.id, U3)
    assert.equal(res.body.session.user.email, 'new@example.com')
    assert.equal(res.body.session.user.name, 'New Student')
    // No rememberMe: a browser-session cookie.
    assert.equal(res.body.session.expiresAt, null)
    assert.ok(!/Max-Age|Expires/i.test(res.sessionCookie))
    assert.match(res.sessionCookie, /HttpOnly/)
    assert.match(res.sessionCookie, /SameSite=Lax/)
    assert.deepEqual(authCalls, [['createUser', {
      email: 'new@example.com',
      password: PASSWORD,
      email_confirm: true,
      user_metadata: { full_name: 'New Student' },
    }]])
    const [row] = db.users
    assert.equal(row.id, U3)
    assert.equal(row.password_hash, '')
    assert.equal(row.auth_provider, 'email')
    assert.equal(row.display_name, 'New Student')
    assert.ok(isRecent(row.created_at) && row.created_at === row.updated_at)
    const [stored] = await sessions()
    assert.equal(stored.sid, sidOf(res.cookie))
    assert.equal(stored.userId, U3)
    assert.ok(isRecent(stored.authAt))
  })
  await withApp({}, async ({ call }) => {
    const res = await call('POST', '/api/auth/register-supabase', { body: { email: 'new@example.com', password: PASSWORD, rememberMe: true } })
    assert.equal(res.status, 201)
    assert.equal(maxAgeOf(res.sessionCookie), 30 * DAY / 1000)
    assert.ok(Math.abs(Date.parse(res.body.session.expiresAt) - (Date.now() + 30 * DAY)) < 60 * 1000)
  })
})

// ── Sign-in ─────────────────────────────────────────────────────────────────

test('sign-in answers 401 for a wrong password and 503 when Supabase Auth is down, starting no session', async () => {
  const gotrue = { 'pete@example.com': { id: U1, password: PASSWORD } }
  await withApp({ seed: { users: [STUDENT] }, gotrue }, async ({ call, sessions }) => {
    const res = await call('POST', '/api/auth/sign-in', { body: { email: 'pete@example.com', password: 'wrong password' } })
    assert.equal(res.status, 401)
    assert.deepEqual(res.body, { error: { message: 'Invalid email or password.', status: 401 } })
    assert.deepEqual(await sessions(), [])
  })
  await withApp({ seed: { users: [STUDENT] }, gotrue, verifyError: new UpstreamError('Supabase Auth', 'timeout') }, async ({ call, sessions }) => {
    await quietly(async () => {
      const res = await call('POST', '/api/auth/sign-in', { body: { email: 'pete@example.com', password: PASSWORD } })
      assert.equal(res.status, 503)
      assert.deepEqual(res.body, {
        error: { message: 'Sign-in is temporarily unavailable. Please try again in a moment.', status: 503 },
      })
    })
    assert.deepEqual(await sessions(), [])
  })
})

test('sign-in regenerates the session: a pre-existing session id is dropped, never reused (no fixation)', async () => {
  const gotrue = { 'pete@example.com': { id: U1, password: PASSWORD, metadata: { full_name: 'Purdue Pete' } } }
  await withApp({ seed: { users: [STUDENT] }, gotrue }, async ({ call, sessionFor, sessions, sidOf, db }) => {
    const planted = await sessionFor({ planted: true })
    const res = await call('POST', '/api/auth/sign-in', { cookie: planted, body: { email: ' PETE@example.com', password: PASSWORD } })
    assert.equal(res.status, 200)
    assert.ok(res.cookie)
    assert.notEqual(sidOf(res.cookie), sidOf(planted))
    const all = await sessions()
    assert.deepEqual(all.map((s) => s.sid), [sidOf(res.cookie)])
    assert.equal(all[0].userId, U1)
    assert.equal(all[0].planted, undefined)
    assert.ok(isRecent(all[0].authAt))
    assert.equal(res.body.session.user.id, U1)
    // A name already stored on the row wins over Auth metadata.
    assert.equal(db.users[0].display_name, 'Pete')
    assert.equal(res.body.session.expiresAt, null)
    const remembered = await call('POST', '/api/auth/sign-in', { body: { email: 'pete@example.com', password: PASSWORD, rememberMe: true } })
    assert.equal(maxAgeOf(remembered.sessionCookie), 30 * DAY / 1000)
  })
})

test('sign-in migrates a legacy scrypt account into Supabase Auth and clears the legacy hash', async () => {
  const legacy = { ...STUDENT, password_hash: hashPassword(PASSWORD) }
  await withApp({ seed: { users: [legacy] }, newAuthId: U1 }, async ({ call, db, authCalls, supabase }) => {
    const res = await call('POST', '/api/auth/sign-in', { body: { email: 'pete@example.com', password: PASSWORD } })
    assert.equal(res.status, 200)
    assert.equal(authCalls[0][0], 'createUser')
    assert.equal(authCalls[0][1].email, 'pete@example.com')
    assert.equal(db.users[0].password_hash, '')
    const clear = supabase.queriesOf('users').find((q) => operation(q.chain) === 'update')
    assert.equal(clear.chain.find((c) => c.method === 'update').args[0].password_hash, '')
    assert.ok(hasCall(clear.chain, 'eq', 'id', U1))
  })
})

// ── Supabase session sync ───────────────────────────────────────────────────

const TOKEN_USER = { id: U1, email: 'pete@example.com' }
const SYNC = { supabaseUserId: U1, email: 'pete@example.com', name: 'Pete Google', avatarUrl: 'https://img.example/p.png', provider: 'google' }

test('supabase-sync answers 401 without a token, for a bad token and for a token of another user', async () => {
  await withApp({ tokens: { good: TOKEN_USER } }, async ({ call, supabase, sessions }) => {
    const none = await call('POST', '/api/auth/supabase-sync', { body: SYNC })
    assert.deepEqual(none.body, { error: { message: 'Missing access token.', status: 401 } })
    const bad = await call('POST', '/api/auth/supabase-sync', { body: SYNC, headers: { Authorization: 'Bearer bad' } })
    assert.deepEqual(bad.body, { error: { message: 'Invalid or expired access token.', status: 401 } })
    for (const body of [{ ...SYNC, supabaseUserId: U2 }, { ...SYNC, email: 'other@example.com' }]) {
      const res = await call('POST', '/api/auth/supabase-sync', { body, headers: { Authorization: 'Bearer good' } })
      assert.equal(res.status, 401)
      assert.deepEqual(res.body, { error: { message: 'Token does not match the requested user.', status: 401 } })
    }
    // A token in the body is ignored: only the Authorization header counts,
    // which a form on another site cannot set.
    const inBody = await call('POST', '/api/auth/supabase-sync', { body: { ...SYNC, accessToken: 'good' } })
    assert.deepEqual(inBody.body, { error: { message: 'Missing access token.', status: 401 } })
    assert.equal(supabase.queries.length, 0)
    assert.deepEqual(await sessions(), [])
  })
})

test('supabase-sync answers 400 for missing fields, a non-string name and a non-https avatar', async () => {
  await withApp({ tokens: { good: TOKEN_USER } }, async ({ call, supabase }) => {
    const auth = { Authorization: 'Bearer good' }
    const missing = await call('POST', '/api/auth/supabase-sync', { body: { email: 'pete@example.com' }, headers: auth })
    assert.deepEqual(missing.body, { error: { message: 'Missing required fields', status: 400 } })
    const name = await call('POST', '/api/auth/supabase-sync', { body: { ...SYNC, name: ['x'] }, headers: auth })
    assert.deepEqual(name.body, { error: { message: 'Display name must be text up to 80 characters.', status: 400 } })
    const avatar = await call('POST', '/api/auth/supabase-sync', { body: { ...SYNC, avatarUrl: 'http://img.example/p.png' }, headers: auth })
    assert.deepEqual(avatar.body, { error: { message: 'Avatar URL must be an https link up to 2048 characters.', status: 400 } })
    assert.equal(supabase.queries.length, 0)
  })
})

test('supabase-sync inserts a new profile and signs it in', async () => {
  await withApp({ tokens: { good: TOKEN_USER } }, async ({ call, db, sessions, sidOf }) => {
    const res = await call('POST', '/api/auth/supabase-sync', { body: SYNC, headers: { Authorization: 'Bearer good' } })
    assert.equal(res.status, 200)
    assert.equal(res.body.reused, undefined)
    assert.equal(res.body.session.user.id, U1)
    const [row] = db.users
    assert.deepEqual(
      { id: row.id, email: row.email, display_name: row.display_name, auth_provider: row.auth_provider, avatar_url: row.avatar_url, password_hash: row.password_hash },
      { id: U1, email: 'pete@example.com', display_name: 'Pete Google', auth_provider: 'google', avatar_url: 'https://img.example/p.png', password_hash: '' },
    )
    const [stored] = await sessions()
    assert.equal(stored.sid, sidOf(res.cookie))
    assert.equal(stored.userId, U1)
    assert.ok(isRecent(stored.authAt))
  })
})

test('supabase-sync keeps a display name the student already saved', async () => {
  const seed = { users: [{ ...STUDENT, display_name: 'Campus Name' }] }
  await withApp({ seed, tokens: { good: TOKEN_USER } }, async ({ call, db }) => {
    const res = await call('POST', '/api/auth/supabase-sync', { body: SYNC, headers: { Authorization: 'Bearer good' } })
    assert.equal(res.status, 200)
    assert.equal(db.users[0].display_name, 'Campus Name')
    assert.equal(res.body.session.user.name, 'Campus Name')
    assert.equal(db.users[0].avatar_url, 'https://img.example/p.png')
  })
})

test('supabase-sync uses the Google name when the account has none yet', async () => {
  const seed = { users: [{ ...STUDENT, display_name: '' }] }
  await withApp({ seed, tokens: { good: TOKEN_USER } }, async ({ call, db }) => {
    const res = await call('POST', '/api/auth/supabase-sync', { body: SYNC, headers: { Authorization: 'Bearer good' } })
    assert.equal(res.status, 200)
    assert.equal(db.users[0].display_name, 'Pete Google')
    assert.equal(res.body.session.user.name, 'Pete Google')
  })
})

test('supabase-sync updates an existing profile with only the fields sent', async () => {
  const seed = { users: [{ ...STUDENT, avatar_url: 'https://img.example/old.png' }] }
  await withApp({ seed, tokens: { good: TOKEN_USER } }, async ({ call, db, supabase }) => {
    const res = await call('POST', '/api/auth/supabase-sync', {
      body: { supabaseUserId: U1, email: 'pete@example.com', provider: 'google' },
      headers: { Authorization: 'Bearer good' },
    })
    assert.equal(res.status, 200)
    const update = supabase.queriesOf('users').find((q) => operation(q.chain) === 'update')
    const patch = update.chain.find((c) => c.method === 'update').args[0]
    assert.deepEqual(Object.keys(patch).sort(), ['auth_provider', 'updated_at'])
    assert.ok(hasCall(update.chain, 'eq', 'id', U1))
    assert.equal(db.users[0].display_name, 'Pete')
    assert.equal(db.users[0].avatar_url, 'https://img.example/old.png')
    assert.equal(db.users[0].auth_provider, 'google')
  })
})

// A Supabase token whose session signed in by `method` at `atMs`, as its amr records it.
function signedInToken(method, atMs) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${encode({ alg: 'HS256' })}.${encode({ amr: [{ method, timestamp: Math.floor(atMs / 1000) }] })}.sig`
}
const PASSWORD_CHANGED = { error: { message: 'Your password was changed. Sign in again.', status: 401, code: 'password-changed' } }

test('supabase-sync opens no new session for a token that signed in before the password changed; a later sign-in and the session already held still sync', async () => {
  // A stolen access or refresh token used to get a fresh cookie after the
  // owner changed the password; the cookie sessions themselves ended (#132).
  const changedAt = Date.now() - 10 * 60 * 1000
  const before = signedInToken('password', changedAt - 60 * 60 * 1000)
  const googleBefore = signedInToken('oauth', changedAt - 60 * 60 * 1000)
  const after = signedInToken('password', changedAt + 60 * 1000)
  const seed = { users: [{ ...STUDENT, password_changed_at: new Date(changedAt).toISOString() }] }
  const tokens = { [before]: TOKEN_USER, [googleBefore]: TOKEN_USER, [after]: TOKEN_USER }
  await withApp({ seed, tokens }, async ({ call, sessions, sessionFor }) => {
    for (const token of [before, googleBefore]) {
      const res = await call('POST', '/api/auth/supabase-sync', { body: SYNC, headers: { Authorization: `Bearer ${token}` } })
      assert.equal(res.status, 401)
      assert.deepEqual(res.body, PASSWORD_CHANGED)
    }
    assert.deepEqual(await sessions(), [])

    const fresh = await call('POST', '/api/auth/supabase-sync', { body: SYNC, headers: { Authorization: `Bearer ${after}` } })
    assert.equal(fresh.status, 200)
    assert.equal(fresh.body.session.user.id, U1)

    // A session this browser holds since the change is answered from, as before.
    const cookie = await sessionFor({ userId: U1, authAt: new Date().toISOString() })
    const held = await call('POST', '/api/auth/supabase-sync', { cookie, body: SYNC, headers: { Authorization: `Bearer ${before}` } })
    assert.equal(held.status, 200)
    assert.equal(held.body.reused, true)
  })
})

test('a session supabase-sync opens is dated from before the token check, so a password change during the check leaves it stale', async () => {
  await withApp({ seed: { users: [STUDENT] }, tokens: { good: TOKEN_USER } }, async ({ call, supabase, db }) => {
    const getUser = supabase.auth.getUser
    supabase.auth.getUser = async (token) => {
      const answer = await getUser(token)
      // The owner's password change lands while Supabase checks the token.
      await new Promise((resolve) => setTimeout(resolve, 5))
      db.users[0].password_changed_at = new Date().toISOString()
      return answer
    }
    const res = await call('POST', '/api/auth/supabase-sync', { body: SYNC, headers: { Authorization: 'Bearer good' } })
    assert.equal(res.status, 200)
    assert.equal((await call('GET', '/api/me/profile', { cookie: res.cookie })).status, 401)
  })
})

test('password-reset-complete signs in the browser that reset, and only that browser keeps syncing with the recovery token', async () => {
  const recovery = signedInToken('recovery', Date.now() - 60 * 1000)
  await withApp({ seed: { users: [STUDENT] }, tokens: { [recovery]: TOKEN_USER } }, async ({ call, sessions, sidOf, db }) => {
    const reset = await call('POST', '/api/auth/password-reset-complete', { headers: { Authorization: `Bearer ${recovery}` } })
    assert.equal(reset.status, 200)
    const [stored] = await sessions()
    assert.equal(stored.sid, sidOf(reset.cookie))
    assert.equal(stored.userId, U1)
    assert.equal(stored.authAt, db.users[0].password_changed_at)

    // The sync ResetPassword posts next is answered from that session.
    const here = await call('POST', '/api/auth/supabase-sync', { cookie: reset.cookie, body: SYNC, headers: { Authorization: `Bearer ${recovery}` } })
    assert.equal(here.status, 200)
    assert.equal(here.body.reused, true)
    assert.equal((await call('GET', '/api/me/profile', { cookie: reset.cookie })).status, 200)

    // The same recovery token signed in before the stamp, so it opens no
    // session anywhere else.
    const elsewhere = await call('POST', '/api/auth/supabase-sync', { body: SYNC, headers: { Authorization: `Bearer ${recovery}` } })
    assert.deepEqual(elsewhere.body, PASSWORD_CHANGED)
  })
})

test('supabase-sync reuses the session the same user already holds, and regenerates it for another user', async () => {
  const seed = { users: [STUDENT, OTHER] }
  await withApp({ seed, tokens: { good: TOKEN_USER, other: { id: U2, email: 'other@example.com' } } }, async ({ call, sessionFor, sessions, sidOf }) => {
    const cookie = await sessionFor({ userId: U1, authAt: '2026-01-01T00:00:00.000Z' })
    const reused = await call('POST', '/api/auth/supabase-sync', { cookie, body: SYNC, headers: { Authorization: 'Bearer good' } })
    assert.equal(reused.status, 200)
    assert.equal(reused.body.reused, true)
    assert.equal(reused.body.session.user.id, U1)
    // Same session id, and the session was not re-established.
    assert.equal(sidOf(reused.cookie), sidOf(cookie))
    let all = await sessions()
    assert.equal(all.length, 1)
    assert.equal(all[0].authAt, '2026-01-01T00:00:00.000Z')

    const other = await call('POST', '/api/auth/supabase-sync', {
      cookie,
      body: { supabaseUserId: U2, email: 'other@example.com' },
      headers: { Authorization: 'Bearer other' },
    })
    assert.equal(other.status, 200)
    assert.equal(other.body.reused, undefined)
    assert.notEqual(sidOf(other.cookie), sidOf(cookie))
    all = await sessions()
    assert.deepEqual(all.map((s) => [s.sid, s.userId]), [[sidOf(other.cookie), U2]])
  })
})

// ── Sign-up source (users.signup_ref) ───────────────────────────────────────

const updatePatch = (chain) => chain.find((c) => c.method === 'update').args[0]
const setsSignupRef = (chain) => operation(chain) === 'update' && 'signup_ref' in updatePatch(chain)
// The writes that touch signup_ref, as { patch, chain }.
const signupRefWrites = (supabase) =>
  supabase
    .queriesOf('users')
    .filter((q) => setsSignupRef(q.chain))
    .map((q) => ({ patch: updatePatch(q.chain), chain: q.chain }))

test('register saves the sign-up source, sanitized, once the row exists, and only while it is still empty', async () => {
  await withApp({}, async ({ call, db, supabase }) => {
    const res = await call('POST', '/api/auth/register-supabase', {
      body: { email: 'new@example.com', password: PASSWORD, name: 'New', signupRef: '  Flyer_A ' },
    })
    assert.equal(res.status, 201)
    assert.equal(db.users[0].signup_ref, 'flyer-a')
    const [write] = signupRefWrites(supabase)
    assert.deepEqual(write.patch, { signup_ref: 'flyer-a' })
    assert.ok(hasCall(write.chain, 'eq', 'id', U3))
    assert.ok(hasCall(write.chain, 'is', 'signup_ref', null), 'never overwrites a saved source')
    // The insert itself is unchanged, and the session payload does not carry it.
    const insert = supabase.queriesOf('users').find((q) => operation(q.chain) === 'insert')
    assert.ok(!('signup_ref' in insert.chain.find((c) => c.method === 'insert').args[0]))
    assert.equal(JSON.stringify(res.body).includes('flyer'), false)
  })
  // No ref, or one that sanitizes to nothing: no write at all.
  for (const signupRef of [undefined, '', '@@@', 'jane@purdue.edu', ['flyer-a'], 42]) {
    await withApp({}, async ({ call, db, supabase }) => {
      const res = await call('POST', '/api/auth/register-supabase', { body: { email: 'new@example.com', password: PASSWORD, signupRef } })
      assert.equal(res.status, 201)
      assert.equal(db.users[0].signup_ref, undefined)
      assert.deepEqual(signupRefWrites(supabase), [], String(signupRef))
    })
  }
})

test('register with two-step on saves the source when it creates the account, before the code step', async () => {
  await withApp({ twoFactor: true }, async ({ call, db }) => {
    const res = await call('POST', '/api/auth/register-supabase', {
      body: { email: 'new@example.com', password: PASSWORD, name: 'New', signupRef: 'amb-jane' },
    })
    assert.equal(res.status, 201)
    assert.equal(res.body.twoFactorRequired, true)
    assert.equal(db.users[0].signup_ref, 'amb-jane')
  })
})

test('a sign-up still succeeds when the source cannot be saved, and a missing column names README step 45 once', async () => {
  await withApp({}, async ({ call, db, failures }) => {
    failures.users = (chain) =>
      setsSignupRef(chain) ? { code: 'PGRST204', message: "Could not find the 'signup_ref' column of 'users' in the schema cache" } : null
    const lines = await quietly(async () => {
      for (const email of ['one@example.com', 'two@example.com']) {
        const res = await call('POST', '/api/auth/register-supabase', { body: { email, password: PASSWORD, signupRef: 'flyer-a' } })
        assert.equal(res.status, 201)
        assert.ok(res.cookie)
      }
    })
    assert.equal(db.users.length, 2)
    const named = lines.filter((l) => l.includes('db/supabase-signup-ref.sql'))
    assert.equal(named.length, 1, lines.join('\n'))
    assert.match(named[0], /\[signup_ref\] schema missing/)
  })
  await withApp({ tokens: { good: TOKEN_USER } }, async ({ call, db, failures }) => {
    failures.users = (chain) => (setsSignupRef(chain) ? { code: 'XX000', message: 'connection reset' } : null)
    const lines = await quietly(async () => {
      const res = await call('POST', '/api/auth/supabase-sync', { body: { ...SYNC, signupRef: 'flyer-a' }, headers: { Authorization: 'Bearer good' } })
      assert.equal(res.status, 200)
      assert.equal(res.body.session.user.id, U1)
    })
    assert.equal(db.users[0].signup_ref, undefined)
    assert.ok(lines.some((l) => l.includes('[signup-ref] could not save the sign-up source') && l.includes('XX000')), lines.join('\n'))
  })
})

test('supabase-sync saves the source of an account it creates, as after the Google round trip', async () => {
  await withApp({ tokens: { good: TOKEN_USER } }, async ({ call, db, supabase }) => {
    const res = await call('POST', '/api/auth/supabase-sync', {
      body: { ...SYNC, signupRef: 'IG Bio' },
      headers: { Authorization: 'Bearer good' },
    })
    assert.equal(res.status, 200)
    assert.equal(db.users[0].signup_ref, 'ig-bio')
    const [write] = signupRefWrites(supabase)
    assert.ok(hasCall(write.chain, 'eq', 'id', U1))
    assert.ok(hasCall(write.chain, 'is', 'signup_ref', null))
  })
})

test('supabase-sync never overwrites a saved source, and gives none to an account that existed before', async () => {
  const seed = { users: [{ ...STUDENT, signup_ref: 'flyer-a' }, { ...OTHER, signup_ref: null }] }
  const tokens = { pete: TOKEN_USER, other: { id: U2, email: 'other@example.com' } }
  await withApp({ seed, tokens }, async ({ call, db, supabase }) => {
    for (const [token, body] of [['pete', SYNC], ['other', { supabaseUserId: U2, email: 'other@example.com' }]]) {
      const res = await call('POST', '/api/auth/supabase-sync', { body: { ...body, signupRef: 'amb-jane' }, headers: { Authorization: `Bearer ${token}` } })
      assert.equal(res.status, 200)
    }
    assert.equal(db.users.find((u) => u.id === U1).signup_ref, 'flyer-a')
    // Signing in later through a tagged link does not make that link the source.
    assert.equal(db.users.find((u) => u.id === U2).signup_ref, null)
    assert.deepEqual(signupRefWrites(supabase), [])
  })
})

test('supabase-sync that loses the race to create the account leaves the source to the request that won', async () => {
  const created = { ...STUDENT, signup_ref: 'flyer-a' }
  await withApp({ seed: { users: [created] }, tokens: { good: TOKEN_USER } }, async ({ call, db, supabase, failures }) => {
    // The first read misses (the other request has not committed yet) and the
    // insert then hits the unique email.
    let reads = 0
    failures.users = (chain) => {
      if (operation(chain) === 'select' && (reads += 1) === 1) return { code: 'PGRST116', message: 'no rows' }
      if (operation(chain) === 'insert') return { code: '23505', message: 'duplicate key value violates unique constraint "users_email_key"' }
      return null
    }
    const res = await call('POST', '/api/auth/supabase-sync', { body: { ...SYNC, signupRef: 'amb-jane' }, headers: { Authorization: 'Bearer good' } })
    assert.equal(res.status, 200)
    assert.equal(res.body.session.user.id, U1)
    assert.equal(db.users[0].signup_ref, 'flyer-a')
    assert.deepEqual(signupRefWrites(supabase), [])
  })
})

// ── Two-step sign-in ────────────────────────────────────────────────────────

const PETE_AUTH = { 'pete@example.com': { id: U1, password: PASSWORD } }
const trustedCookieOf = (res) => res.setCookies.map((c) => c.split(';')[0]).find((p) => p.startsWith('pih.td=')) ?? null
function fakeJwt(methods) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${encode({ alg: 'HS256' })}.${encode({ amr: methods.map((method) => ({ method, timestamp: 1 })) })}.sig`
}

// The pending sign-in's row, as the router left it, and a code that is not the one mailed.
const challengeRow = (db) => db.sign_in_challenges[0]
const wrongFor = (code) => (code === '000000' ? '111111' : '000000')
const minutesAgo = (minutes) => new Date(Date.now() - minutes * 60 * 1000).toISOString()

test('two-step: a correct password mails a code and holds a short session with no user until it is entered', async () => {
  await withApp({ seed: { users: [STUDENT] }, gotrue: PETE_AUTH, twoFactor: true }, async ({ call, db, sessions, mail, codes, limiterHits, mailWindowHits }) => {
    const res = await call('POST', '/api/auth/sign-in', { body: { email: 'pete@example.com', password: PASSWORD, rememberMe: true } })
    assert.equal(res.status, 200)
    assert.deepEqual(Object.keys(res.body).sort(), ['email', 'expiresAt', 'twoFactorRequired'])
    assert.equal(res.body.twoFactorRequired, true)
    assert.equal(res.body.email, 'p***@example.com')
    assert.equal(mail.length, 1)
    assert.equal(mail[0].to, 'pete@example.com')
    assert.equal(mail[0].subject, 'Your BoilerIndy sign-in code')
    assert.deepEqual(mailWindowHits, [U1])
    assert.equal(minutesLeftOf(res.sessionCookie), 30, 'the pending session lives exactly as long as the pending sign-in')

    const [stored] = await sessions()
    assert.equal(stored.userId, undefined)
    assert.deepEqual(Object.keys(stored.pendingLogin).sort(), ['challengeId', 'rememberMe', 'subject'])
    assert.equal(stored.pendingLogin.subject, U1)
    assert.equal(db.sign_in_challenges.length, 1)
    assert.equal(challengeRow(db).id, stored.pendingLogin.challengeId)
    assert.equal(challengeRow(db).user_id, U1)
    assert.ok(!JSON.stringify([stored, db.sign_in_challenges]).includes(codes[0]), 'only a hash of the code is stored')

    // Signed out until the code is entered.
    assert.equal((await call('GET', '/api/me/profile', { cookie: res.cookie })).status, 401)

    const wrong = await call('POST', '/api/auth/sign-in/verify', { cookie: res.cookie, body: { code: wrongFor(codes[0]) } })
    assert.equal(wrong.status, 400)
    assert.equal(wrong.body.error.code, 'invalid')
    assert.equal(wrong.body.error.restart, false)
    assert.equal(wrong.body.error.message, 'That code is not right. 4 tries left.')
    assert.equal(wrong.body.error.remaining, 4)
    assert.equal(challengeRow(db).attempts, 1)

    const right = await call('POST', '/api/auth/sign-in/verify', { cookie: res.cookie, body: { code: codes[0] } })
    assert.equal(right.status, 200)
    assert.equal(right.body.session.user.id, U1)
    assert.notEqual(right.cookie, res.cookie, 'the session id is regenerated on success')
    assert.equal(maxAgeOf(right.sessionCookie), 30 * DAY / 1000, 'rememberMe survives the code step')
    assert.equal(trustedCookieOf(right), null, 'no trusted device unless asked')
    assert.deepEqual((await sessions()).map((s) => [s.userId, s.pendingLogin]), [[U1, undefined]])
    assert.deepEqual(db.sign_in_challenges, [], 'the right code spent the row')

    // The code was spent with the pending sign-in.
    const replay = await call('POST', '/api/auth/sign-in/verify', { cookie: right.cookie, body: { code: codes[0] } })
    assert.equal(replay.body.error.code, 'missing')
    const ipHit = limiterHits.indexOf('login-code POST /api/auth/sign-in/verify')
    const accountHit = limiterHits.indexOf('login-code-account POST /api/auth/sign-in/verify')
    assert.ok(ipHit >= 0 && accountHit > ipHit, 'the IP bucket runs first, as the outer cap, then the account bucket')
  })
})

test('two-step: the fifth wrong code ends the pending sign-in and removes its row', async () => {
  await withApp({ seed: { users: [STUDENT] }, gotrue: PETE_AUTH, twoFactor: true }, async ({ call, codes, db }) => {
    const res = await call('POST', '/api/auth/sign-in', { body: { email: 'pete@example.com', password: PASSWORD } })
    const answers = []
    for (let i = 0; i < 5; i += 1) {
      answers.push((await call('POST', '/api/auth/sign-in/verify', { cookie: res.cookie, body: { code: wrongFor(codes[0]) } })).body.error)
    }
    assert.deepEqual(answers.map((e) => [e.code, e.restart]), [
      ['invalid', false],
      ['invalid', false],
      ['invalid', false],
      ['invalid', false],
      ['too-many-attempts', true],
    ])
    assert.deepEqual(db.sign_in_challenges, [])
    const late = await call('POST', '/api/auth/sign-in/verify', { cookie: res.cookie, body: { code: codes[0] } })
    assert.equal(late.status, 400)
    assert.equal(late.body.error.code, 'missing')
  })
})

test('two-step: forty wrong codes at once share the five guesses, and the right code then fails', async () => {
  // A slow session store, so every request loads the pending session before
  // any of them saves (the copy each one holds says no guess was used yet), and
  // a slow database, so their reads and counts interleave.
  await withApp({ seed: { users: [STUDENT] }, gotrue: PETE_AUTH, twoFactor: true, storeDelayMs: 30, dbDelayMs: 10 }, async ({ call, codes, db }) => {
    const res = await call('POST', '/api/auth/sign-in', { body: { email: 'pete@example.com', password: PASSWORD } })
    const burst = await Promise.all(
      Array.from({ length: 40 }, () => call('POST', '/api/auth/sign-in/verify', { cookie: res.cookie, body: { code: wrongFor(codes[0]) } })),
    )
    // Four guesses were told "not right" with 4, 3, 2 and 1 tries left, the
    // fifth ended the sign-in, and the other 35 found no guess left to count.
    const notRight = burst.filter((answer) => answer.body.error.code === 'invalid').map((answer) => answer.body.error.message)
    assert.deepEqual(notRight.sort(), [1, 2, 3, 4].map((n) => `That code is not right. ${n} ${n === 1 ? 'try' : 'tries'} left.`))
    const left = burst.filter((answer) => answer.body.error.code === 'invalid').map((answer) => answer.body.error.remaining)
    assert.deepEqual(left.sort(), [1, 2, 3, 4])
    // Only a wrong code carries a count.
    assert.ok(burst.every((answer) => answer.body.error.code === 'invalid' || !('remaining' in answer.body.error)))
    assert.ok(burst.every((answer) => answer.body.error.code === 'invalid' || answer.body.error.restart === true))
    assert.deepEqual(db.sign_in_challenges, [])

    const right = await call('POST', '/api/auth/sign-in/verify', { cookie: res.cookie, body: { code: codes[0] } })
    assert.equal(right.status, 400)
    assert.equal(right.body.error.restart, true)
  })
})

test('two-step: the right code sent three times at once signs in one session', async () => {
  // Spending is slow here, so all three count a guess and match the code
  // before the first spend lands: only the spend can tell them apart.
  const dbDelayMs = (table, chain) => (table === 'sign_in_challenges' && operation(chain) === 'delete' ? 60 : 10)
  await withApp({ seed: { users: [STUDENT] }, gotrue: PETE_AUTH, twoFactor: true, storeDelayMs: 30, dbDelayMs }, async ({ call, codes, sessions }) => {
    const res = await call('POST', '/api/auth/sign-in', { body: { email: 'pete@example.com', password: PASSWORD } })
    const burst = await Promise.all(
      Array.from({ length: 3 }, () => call('POST', '/api/auth/sign-in/verify', { cookie: res.cookie, body: { code: codes[0] } })),
    )
    assert.deepEqual(burst.map((answer) => answer.status).sort(), [200, 400, 400])
    assert.ok(burst.filter((answer) => answer.status === 400).every((answer) => answer.body.error.restart === true))
    assert.equal((await sessions()).filter((s) => s.userId === U1).length, 1)
  })
})

test('two-step: a right code read before the last guess is counted is never compared', async () => {
  // One guess left. A wrong code takes it, and the right code reads the row
  // while that count is still landing (counts are slow here, reads are not), so
  // the row it read still shows a guess left. Only a guess counted before its
  // code is compared keeps it from signing in.
  const dbDelayMs = (table, chain) => (table === 'sign_in_challenges' && operation(chain) === 'update' ? 40 : 1)
  await withApp({ seed: { users: [STUDENT] }, gotrue: PETE_AUTH, twoFactor: true, dbDelayMs }, async ({ call, codes, db, sessions }) => {
    const res = await call('POST', '/api/auth/sign-in', { body: { email: 'pete@example.com', password: PASSWORD } })
    challengeRow(db).attempts = 4
    const wrong = call('POST', '/api/auth/sign-in/verify', { cookie: res.cookie, body: { code: wrongFor(codes[0]) } })
    await new Promise((resolve) => setTimeout(resolve, 10))
    const right = await call('POST', '/api/auth/sign-in/verify', { cookie: res.cookie, body: { code: codes[0] } })
    assert.equal((await wrong).body.error.code, 'too-many-attempts')
    assert.equal(right.status, 400)
    assert.equal(right.body.error.restart, true)
    assert.ok((await sessions()).every((s) => !s.userId), 'nobody was signed in')
  })
})

test('two-step: two resends at once mail one new code', async () => {
  await withApp({ seed: { users: [STUDENT] }, gotrue: PETE_AUTH, twoFactor: true, dbDelayMs: 10 }, async ({ call, db, mail }) => {
    const res = await call('POST', '/api/auth/sign-in', { body: { email: 'pete@example.com', password: PASSWORD } })
    challengeRow(db).sent_at = minutesAgo(1)
    const both = await Promise.all([1, 2].map(() => call('POST', '/api/auth/sign-in/resend', { cookie: res.cookie })))
    assert.deepEqual(both.map((answer) => answer.status).sort(), [200, 400])
    assert.equal(both.find((answer) => answer.status === 400).body.error.code, 'cooldown')
    assert.equal(mail.length, 2, 'the first code and one resend')
    assert.equal(challengeRow(db).sends, 2)
  })
})

test('two-step: a resend whose email fails leaves the code already mailed working', async () => {
  await withApp({ seed: { users: [STUDENT] }, gotrue: PETE_AUTH, twoFactor: true }, async ({ call, db, codes, failNextSends }) => {
    const res = await call('POST', '/api/auth/sign-in', { body: { email: 'pete@example.com', password: PASSWORD } })
    challengeRow(db).sent_at = minutesAgo(1)
    failNextSends(1)
    await quietly(async () => {
      const resend = await call('POST', '/api/auth/sign-in/resend', { cookie: res.cookie })
      assert.equal(resend.status, 503)
    })
    assert.equal(challengeRow(db).sends, 2, 'the failed send still counts toward the cap')
    const verified = await call('POST', '/api/auth/sign-in/verify', { cookie: res.cookie, body: { code: codes[0] } })
    assert.equal(verified.status, 200)
    assert.equal(verified.body.session.user.id, U1)
  })
})

test('two-step: a code with no pending sign-in is refused without writing a session', async () => {
  await withApp({ twoFactor: true }, async ({ call, sessions, supabase }) => {
    const res = await call('POST', '/api/auth/sign-in/verify', { body: { code: '123456' } })
    assert.equal(res.status, 400)
    assert.equal(res.body.error.code, 'missing')
    assert.equal(res.body.error.restart, true)
    assert.equal(res.sessionCookie, null)
    assert.deepEqual(await sessions(), [])
    assert.equal(supabase.queriesOf('sign_in_challenges').length, 0)
  })
})

test('two-step: a pending sign-in ends 30 minutes after the password, and a resend cannot revive it', async () => {
  await withApp({ seed: { users: [STUDENT] }, gotrue: PETE_AUTH, twoFactor: true }, async ({ call, codes, db, mail }) => {
    const first = await call('POST', '/api/auth/sign-in', { body: { email: 'pete@example.com', password: PASSWORD } })
    Object.assign(challengeRow(db), { created_at: minutesAgo(31), sent_at: minutesAgo(31) })
    const resend = await call('POST', '/api/auth/sign-in/resend', { cookie: first.cookie })
    assert.equal(resend.body.error.code, 'timed-out')
    assert.equal(resend.body.error.restart, true)
    assert.equal(mail.length, 1, 'no new code went out')
    assert.deepEqual(db.sign_in_challenges, [])
    assert.equal((await call('POST', '/api/auth/sign-in/verify', { cookie: first.cookie, body: { code: codes[0] } })).body.error.code, 'missing')

    const second = await call('POST', '/api/auth/sign-in', { body: { email: 'pete@example.com', password: PASSWORD } })
    // A resend renews the code, never the sign-in around it.
    Object.assign(challengeRow(db), { created_at: minutesAgo(31), expires_at: new Date(Date.now() + 60 * 1000).toISOString() })
    const verify = await call('POST', '/api/auth/sign-in/verify', { cookie: second.cookie, body: { code: codes[1] } })
    assert.equal(verify.body.error.code, 'timed-out')
    assert.equal(verify.body.error.restart, true)
    assert.deepEqual(db.sign_in_challenges, [])
  })
})

test('two-step: an expired code keeps the sign-in, and a resend after the cooldown replaces it', async () => {
  await withApp({ seed: { users: [STUDENT] }, gotrue: PETE_AUTH, twoFactor: true }, async ({ call, codes, db, mail, limiterHits, mailWindowHits }) => {
    const none = await call('POST', '/api/auth/sign-in/resend')
    assert.equal(none.body.error.code, 'missing')
    const res = await call('POST', '/api/auth/sign-in', { body: { email: 'pete@example.com', password: PASSWORD } })
    const early = await call('POST', '/api/auth/sign-in/resend', { cookie: res.cookie })
    assert.equal(early.body.error.code, 'cooldown')
    assert.equal(early.body.error.restart, false)
    assert.equal(mail.length, 1)
    assert.ok(limiterHits.includes('login-code-send POST /api/auth/sign-in/resend'))

    Object.assign(challengeRow(db), { sent_at: minutesAgo(11), expires_at: minutesAgo(1), attempts: 2 })
    const expired = await call('POST', '/api/auth/sign-in/verify', { cookie: res.cookie, body: { code: codes[0] } })
    assert.equal(expired.body.error.code, 'expired')
    assert.equal(expired.body.error.restart, false)
    assert.equal(challengeRow(db).attempts, 2, 'an expired code costs no guess')

    const resent = await call('POST', '/api/auth/sign-in/resend', { cookie: res.cookie })
    assert.equal(resent.status, 200)
    assert.ok(Date.parse(resent.body.expiresAt) > Date.now() + 9 * 60 * 1000, 'the new code gets its own 10 minutes')
    assert.equal(mail.length, 2)
    assert.equal(mail[1].to, 'pete@example.com')
    assert.deepEqual(mailWindowHits, [U1, U1])
    assert.deepEqual([challengeRow(db).sends, challengeRow(db).attempts], [2, 0])

    if (codes[0] !== codes[1]) {
      const old = await call('POST', '/api/auth/sign-in/verify', { cookie: res.cookie, body: { code: codes[0] } })
      assert.equal(old.body.error.code, 'invalid', 'the resend voided the first code')
    }
    const fresh = await call('POST', '/api/auth/sign-in/verify', { cookie: res.cookie, body: { code: codes[1] } })
    assert.equal(fresh.status, 200)
    assert.equal(fresh.body.session.user.id, U1)
  })
})

test('two-step: a password change between the two steps voids the code', async () => {
  await withApp({ seed: { users: [STUDENT] }, gotrue: PETE_AUTH, twoFactor: true }, async ({ call, codes, db, sessions }) => {
    const res = await call('POST', '/api/auth/sign-in', { body: { email: 'pete@example.com', password: PASSWORD } })
    // The code went out two minutes ago and the password changed one minute
    // ago: after the code, before this verify. Only a check against the code's
    // time catches it.
    challengeRow(db).created_at = minutesAgo(2)
    db.users[0].password_changed_at = minutesAgo(1)
    const verify = await call('POST', '/api/auth/sign-in/verify', { cookie: res.cookie, body: { code: codes[0] } })
    assert.equal(verify.status, 400)
    assert.equal(verify.body.error.code, 'password-changed')
    assert.equal(verify.body.error.restart, true)
    assert.ok((await sessions()).every((s) => !s.userId))
  })
})

test('two-step: the account\'s mail cap counts only after the password, and over it no code goes out', async () => {
  await withApp({ seed: { users: [STUDENT] }, gotrue: PETE_AUTH, twoFactor: true, block: ['login-code-mail'] }, async ({ call, mail, db, sessions, mailWindowHits }) => {
    const wrongPassword = await call('POST', '/api/auth/sign-in', { body: { email: 'pete@example.com', password: 'not the password' } })
    assert.equal(wrongPassword.status, 401)
    assert.deepEqual(mailWindowHits, [], 'a wrong password costs the account nothing')

    const res = await call('POST', '/api/auth/sign-in', { body: { email: 'pete@example.com', password: PASSWORD } })
    assert.equal(res.status, 429)
    assert.ok(res.body.error.retryAfterSeconds > 0)
    assert.deepEqual(mailWindowHits, [U1])
    assert.equal(mail.length, 0)
    assert.deepEqual(db.sign_in_challenges, [])
    assert.deepEqual(await sessions(), [])
  })
})

test('two-step: "trust this device" lets the next sign-in skip the code, until the password changes', async () => {
  const seed = { users: [STUDENT] }
  await withApp({ seed, gotrue: PETE_AUTH, twoFactor: true }, async ({ call, codes, mail, db }) => {
    const first = await call('POST', '/api/auth/sign-in', { body: { email: 'pete@example.com', password: PASSWORD } })
    const verified = await call('POST', '/api/auth/sign-in/verify', { cookie: first.cookie, body: { code: codes[0], trustDevice: true } })
    const trusted = trustedCookieOf(verified)
    assert.ok(trusted)
    const setCookie = verified.setCookies.find((c) => c.startsWith('pih.td='))
    assert.match(setCookie, /HttpOnly/)
    assert.equal(maxAgeOf(setCookie), 30 * DAY / 1000)

    const again = await call('POST', '/api/auth/sign-in', { cookie: trusted, body: { email: 'pete@example.com', password: PASSWORD } })
    assert.equal(again.body.session.user.id, U1)
    assert.equal(mail.length, 1, 'no second code was mailed')

    db.users[0].password_changed_at = new Date().toISOString()
    const afterChange = await call('POST', '/api/auth/sign-in', { cookie: trusted, body: { email: 'pete@example.com', password: PASSWORD } })
    assert.equal(afterChange.body.twoFactorRequired, true)
  })
})

test('two-step: sign-up confirms the address with a code before any session', async () => {
  await withApp({ twoFactor: true }, async ({ call, sessions, mail, codes }) => {
    const res = await call('POST', '/api/auth/register-supabase', { body: { email: 'new@example.com', password: PASSWORD, name: 'New' } })
    assert.equal(res.status, 201)
    assert.equal(res.body.twoFactorRequired, true)
    assert.equal(mail[0].to, 'new@example.com')
    assert.equal((await sessions())[0].userId, undefined)
    const verified = await call('POST', '/api/auth/sign-in/verify', { cookie: res.cookie, body: { code: codes[0] } })
    assert.equal(verified.body.session.user.id, U3)
  })
})

test('two-step: production without Resend refuses a sign-up before the account exists and a sign-in before any row; dev logs the code', async () => {
  await withApp({ seed: { users: [STUDENT] }, gotrue: PETE_AUTH, twoFactor: true, production: true, emailConfigured: false }, async ({ call, sessions, authCalls, db, gotrue, mail }) => {
    await quietly(async () => {
      const signUp = await call('POST', '/api/auth/register-supabase', { body: { email: 'new@example.com', password: PASSWORD, name: 'New' } })
      assert.equal(signUp.status, 503)
      assert.ok(!authCalls.some(([name]) => name === 'createUser'), 'no Auth user was created')
      assert.equal(gotrue['new@example.com'], undefined)
      assert.deepEqual(db.users.map((u) => u.email), ['pete@example.com'])

      const signIn = await call('POST', '/api/auth/sign-in', { body: { email: 'pete@example.com', password: PASSWORD } })
      assert.equal(signIn.status, 503)
      assert.equal(mail.length, 0)
      assert.deepEqual(db.sign_in_challenges, [])
      assert.deepEqual(await sessions(), [])
    })
  })
  await withApp({ seed: { users: [STUDENT] }, gotrue: PETE_AUTH, twoFactor: true, emailConfigured: false }, async ({ call, codes }) => {
    const lines = await quietly(async () => {
      const res = await call('POST', '/api/auth/sign-in', { body: { email: 'pete@example.com', password: PASSWORD } })
      assert.equal(res.body.twoFactorRequired, true)
    })
    assert.ok(lines.some((line) => line.includes(`dev code for p***@example.com: ${codes[0]}`)))
  })
})

test('two-step: a sign-up whose code email failed still lands on the code step, and a resend finishes it', async () => {
  await withApp({ twoFactor: true, production: true, failedSends: 1 }, async ({ call, db, codes }) => {
    await quietly(async () => {
      const res = await call('POST', '/api/auth/register-supabase', { body: { email: 'new@example.com', password: PASSWORD, name: 'New' } })
      assert.equal(res.status, 201)
      assert.equal(res.body.twoFactorRequired, true)
      assert.equal(res.body.codeSent, false)
      assert.equal(challengeRow(db).user_id, U3)

      challengeRow(db).sent_at = minutesAgo(1)
      const resent = await call('POST', '/api/auth/sign-in/resend', { cookie: res.cookie })
      assert.equal(resent.status, 200)
      const verified = await call('POST', '/api/auth/sign-in/verify', { cookie: res.cookie, body: { code: codes[0] } })
      assert.equal(verified.body.session.user.id, U3)
    })
  })
})

test('two-step: an unsent sign-in code answers 503 and leaves nothing pending', async () => {
  await withApp({ seed: { users: [STUDENT] }, gotrue: PETE_AUTH, twoFactor: true, production: true, failedSends: 1 }, async ({ call, db, sessions }) => {
    await quietly(async () => {
      const res = await call('POST', '/api/auth/sign-in', { body: { email: 'pete@example.com', password: PASSWORD } })
      assert.equal(res.status, 503)
    })
    assert.deepEqual(db.sign_in_challenges, [])
    assert.deepEqual(await sessions(), [])
  })
})

test('two-step: sign_in_codes_schema_missing until README step 41 has run', async () => {
  await withApp({ seed: { users: [STUDENT] }, gotrue: PETE_AUTH, twoFactor: true }, async ({ call, failures, sessions, mail }) => {
    failures.sign_in_challenges = () => ({ code: 'PGRST205', message: "Could not find the table 'public.sign_in_challenges' in the schema cache" })
    await quietly(async () => {
      const res = await call('POST', '/api/auth/sign-in', { body: { email: 'pete@example.com', password: PASSWORD } })
      assert.equal(res.status, 503)
      assert.equal(res.body.error.code, 'sign_in_codes_schema_missing')
    })
    assert.equal(mail.length, 0)
    assert.deepEqual(await sessions(), [])
  })
})

test('sync gate: off, a password token still signs in; on, it is refused unless resuming or trusted', async () => {
  const password = fakeJwt(['password'])
  const google = fakeJwt(['oauth'])
  const tokens = { [password]: TOKEN_USER, [google]: TOKEN_USER }
  const body = { supabaseUserId: U1, email: 'pete@example.com' }
  await withApp({ seed: { users: [STUDENT] }, tokens, twoFactor: true }, async ({ call }) => {
    const res = await call('POST', '/api/auth/supabase-sync', { body, headers: { Authorization: `Bearer ${password}` } })
    assert.equal(res.status, 200)
  })
  await withApp({ seed: { users: [STUDENT] }, tokens, twoFactor: true, syncGate: true }, async ({ call, sessionFor, supabase }) => {
    const refused = await call('POST', '/api/auth/supabase-sync', { body: { ...body, name: 'Renamed' }, headers: { Authorization: `Bearer ${password}` } })
    assert.equal(refused.status, 401)
    assert.equal(refused.body.error.code, 'two-factor-required')
    assert.ok(!supabase.queriesOf('users').some((q) => operation(q.chain) === 'update'), 'a refused sync changes nothing')

    const viaGoogle = await call('POST', '/api/auth/supabase-sync', { body, headers: { Authorization: `Bearer ${google}` } })
    assert.equal(viaGoogle.status, 200)

    const cookie = await sessionFor({ userId: U1, authAt: new Date().toISOString() })
    const resumed = await call('POST', '/api/auth/supabase-sync', { cookie, body, headers: { Authorization: `Bearer ${password}` } })
    assert.equal(resumed.body.reused, true)
  })
})

test('sync gate: a passkey token passes it only while PASSKEY_SIGN_IN is on', async () => {
  const passkey = fakeJwt(['passkey'])
  const tokens = { [passkey]: TOKEN_USER }
  const sync = { body: { supabaseUserId: U1, email: 'pete@example.com' }, headers: { Authorization: `Bearer ${passkey}` } }
  await withApp({ seed: { users: [STUDENT] }, tokens, twoFactor: true, syncGate: true }, async ({ call }) => {
    const refused = await call('POST', '/api/auth/supabase-sync', sync)
    assert.equal(refused.status, 401)
    assert.equal(refused.body.error.code, 'two-factor-required')
  })
  await withApp({ seed: { users: [STUDENT] }, tokens, twoFactor: true, syncGate: true, passkeys: true }, async ({ call }) => {
    const res = await call('POST', '/api/auth/supabase-sync', sync)
    assert.equal(res.status, 200)
    assert.ok(res.sessionCookie, 'the passkey sign-in got a session')
  })
})

// ── Sign-out and account deletion ───────────────────────────────────────────

test('a form posted from another site can neither sign a browser in nor sign it out', async () => {
  await withApp({ seed: { users: [STUDENT] }, gotrue: { 'pete@example.com': { id: U1, password: PASSWORD } }, tokens: { good: TOKEN_USER } }, async ({ call, sessionFor, sessions }) => {
    const crossSite = { 'Sec-Fetch-Site': 'cross-site', Origin: 'https://other.example' }
    const refused = { error: { message: 'Cross-site request refused.', status: 403, code: 'cross_site_request' } }
    const cookie = await sessionFor({ userId: U1 })
    const logged = await quietly(async () => {
      const sync = await call('POST', '/api/auth/supabase-sync', { form: { ...SYNC, accessToken: 'good' }, headers: crossSite })
      const signIn = await call('POST', '/api/auth/sign-in', { form: { email: 'pete@example.com', password: PASSWORD }, headers: crossSite })
      // A browser too old to send Sec-Fetch-Site is judged by Origin instead.
      const signOuts = []
      for (const headers of [crossSite, { Origin: 'https://other.example' }]) {
        signOuts.push(await call('POST', '/api/sign-out', { cookie, headers }))
      }
      for (const res of [sync, signIn, ...signOuts]) {
        assert.equal(res.status, 403)
        assert.deepEqual(res.body, refused)
        assert.equal(res.sessionCookie, null)
      }
    })
    assert.equal(logged.filter((line) => line.startsWith('[cross-site] refused POST')).length, 4)
    assert.equal((await sessions()).length, 1, 'only the test session exists')
    assert.equal((await call('GET', '/api/session', { cookie })).body.authenticated, true)

    // Even with no browser headers, a form body reaches no route: only JSON is
    // parsed, so these credentials never get to the password check.
    const formSignIn = await call('POST', '/api/auth/sign-in', { form: { email: 'pete@example.com', password: PASSWORD } })
    assert.notEqual(formSignIn.status, 200)
    assert.equal(formSignIn.cookie, null)

    // The site's own pages still sign in and out.
    const sameOrigin = { 'Sec-Fetch-Site': 'same-origin', Origin: CLIENT }
    const ok = await call('POST', '/api/sign-out', { cookie, headers: sameOrigin })
    assert.equal(ok.status, 200)
    assert.ok(ok.cleared)
  })
})

test('sign-out destroys the session and clears the cookie', async () => {
  await withApp({ seed: { users: [STUDENT] } }, async ({ call, sessionFor, sessions }) => {
    const cookie = await sessionFor({ userId: U1 })
    assert.equal((await call('GET', '/api/session', { cookie })).body.authenticated, true)
    const res = await call('POST', '/api/sign-out', { cookie })
    assert.equal(res.status, 200)
    assert.deepEqual(res.body, { ok: true })
    assert.ok(res.cleared)
    assert.deepEqual(await sessions(), [])
    assert.deepEqual((await call('GET', '/api/session', { cookie })).body, { authenticated: false, session: null })
  })
})

test('delete-account needs DELETE typed and the password, then removes the Auth user and the profile and signs out', async () => {
  const gotrue = { 'pete@example.com': { id: U1, password: PASSWORD } }
  await withApp({ seed: { users: [STUDENT, OTHER] }, gotrue }, async ({ call, sessionFor, sessions, authCalls, db, supabase, invalidated }) => {
    const cookie = await sessionFor({ userId: U1 })
    const unconfirmed = await call('POST', '/api/me/delete-account', { cookie, body: { password: PASSWORD, confirmation: 'delete' } })
    assert.equal(unconfirmed.status, 400)
    assert.deepEqual(unconfirmed.body, {
      error: { message: 'Type DELETE in the confirmation box to permanently delete your account.', status: 400 },
    })
    const noPassword = await call('POST', '/api/me/delete-account', { cookie, body: { confirmation: 'DELETE' } })
    assert.deepEqual(noPassword.body, {
      error: { message: 'Enter your password, or confirm with Google, to delete your account.', status: 400, code: 'reauth-required' },
    })
    const wrong = await call('POST', '/api/me/delete-account', { cookie, body: { password: 'wrong password', confirmation: 'DELETE' } })
    assert.deepEqual(wrong.body, { error: { message: 'Password is incorrect.', status: 400 } })
    assert.deepEqual(authCalls, [])
    assert.equal(supabase.queries.length, 0)
    assert.deepEqual(invalidated, [])

    const res = await call('POST', '/api/me/delete-account', { cookie, body: { password: PASSWORD, confirmation: 'DELETE' } })
    assert.equal(res.status, 200)
    assert.deepEqual(res.body, { ok: true })
    assert.ok(res.cleared)
    assert.deepEqual(authCalls, [['deleteUser', U1]])
    const [del] = supabase.queriesOf('users')
    assert.equal(operation(del.chain), 'delete')
    assert.ok(hasCall(del.chain, 'eq', 'id', U1))
    assert.deepEqual(db.users.map((u) => u.id), [U2])
    assert.deepEqual(invalidated, [U1])
    assert.deepEqual(await sessions(), [])
    assert.deepEqual((await call('GET', '/api/session', { cookie })).body, { authenticated: false, session: null })
  })
})

test('delete-account takes an asked-for Google sign-in in place of a password, never the one that opened the session', async () => {
  const googleToken = (secondsAgo) => {
    const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
    const timestamp = Math.floor(Date.now() / 1000) - secondsAgo
    return `${encode({ alg: 'HS256' })}.${encode({ amr: [{ method: 'oauth', timestamp }] })}.sig`
  }
  const login = googleToken(30)
  const unasked = googleToken(20)
  const again = googleToken(0)
  const tokens = { [login]: TOKEN_USER, [unasked]: TOKEN_USER, [again]: TOKEN_USER }
  const body = { supabaseUserId: U1, email: 'pete@example.com', provider: 'google' }
  const google = { ...STUDENT, auth_provider: 'google' }
  await withApp({ seed: { users: [google] }, tokens }, async ({ call, db, authCalls }) => {
    // Just signed in with Google: the cookie alone must not be enough.
    const signedIn = await call('POST', '/api/auth/supabase-sync', { body, headers: { Authorization: `Bearer ${login}` } })
    const cookie = signedIn.cookie
    const refused = await call('POST', '/api/me/delete-account', { cookie, body: { confirmation: 'DELETE' } })
    assert.equal(refused.status, 400)
    assert.equal(refused.body.error.code, 'reauth-required')

    // A newer Google sign-in nobody asked for does not count either.
    await call('POST', '/api/auth/supabase-sync', { cookie, body, headers: { Authorization: `Bearer ${unasked}` } })
    assert.equal((await call('POST', '/api/me/delete-account', { cookie, body: { confirmation: 'DELETE' } })).status, 400)

    // Asked for, a token refresh still carries the old sign-in and changes nothing.
    assert.equal((await call('POST', '/api/me/provider-confirm')).status, 401)
    assert.deepEqual((await call('POST', '/api/me/provider-confirm', { cookie })).body, { ok: true })
    await call('POST', '/api/auth/supabase-sync', { cookie, body, headers: { Authorization: `Bearer ${unasked}` } })
    assert.equal((await call('POST', '/api/me/delete-account', { cookie, body: { confirmation: 'DELETE' } })).status, 400)
    assert.equal(db.users.length, 1)

    // Signing in with Google again after asking confirms it.
    const confirmed = await call('POST', '/api/auth/supabase-sync', { cookie, body, headers: { Authorization: `Bearer ${again}` } })
    assert.equal(confirmed.body.reused, true)
    const res = await call('POST', '/api/me/delete-account', { cookie, body: { confirmation: 'DELETE' } })
    assert.equal(res.status, 200)
    assert.deepEqual(authCalls.filter(([method]) => method === 'deleteUser'), [['deleteUser', U1]])
    assert.deepEqual(db.users, [])
  })
})

test('a Confirm with Google ask expires: a Google sign-in long after it does not count', async () => {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const fresh = `${encode({ alg: 'HS256' })}.${encode({ amr: [{ method: 'oauth', timestamp: Math.floor(Date.now() / 1000) }] })}.sig`
  const body = { supabaseUserId: U1, email: 'pete@example.com', provider: 'google' }
  const google = { ...STUDENT, auth_provider: 'google' }
  await withApp({ seed: { users: [google] }, tokens: { [fresh]: TOKEN_USER } }, async ({ call, sessionFor, sessions, db }) => {
    const longAgo = Date.now() - 11 * 60 * 1000
    const cookie = await sessionFor({ userId: U1, providerSignInAt: longAgo - 60 * 1000, providerConfirmAskedAt: longAgo })
    const synced = await call('POST', '/api/auth/supabase-sync', { cookie, body, headers: { Authorization: `Bearer ${fresh}` } })
    assert.equal(synced.body.reused, true)
    const [stored] = await sessions()
    assert.equal(stored.providerConfirmedAt, undefined)
    assert.equal(stored.providerConfirmAskedAt, undefined, 'the abandoned ask is used up')
    const refused = await call('POST', '/api/me/delete-account', { cookie, body: { confirmation: 'DELETE' } })
    assert.equal(refused.body.error.code, 'reauth-required')
    assert.equal(db.users.length, 1)
  })
})

// Google can return any account signed in to the browser. Picking another one
// while confirming switched this browser to it, or created it.
test('while a Confirm with Google is pending, a sign-in as another account is refused, switching and creating nothing', async () => {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const googleToken = (who) =>
    `${encode({ alg: 'HS256' })}.${encode({ amr: [{ method: 'oauth', timestamp: Math.floor(Date.now() / 1000) }], who })}.sig`
  const otherToken = googleToken('other')
  const strangerToken = googleToken('stranger')
  const tokens = { [otherToken]: { id: U2, email: 'other@example.com' }, [strangerToken]: { id: U3, email: 'new@example.com' } }
  const asOther = { supabaseUserId: U2, email: 'other@example.com', provider: 'google' }
  const asStranger = { supabaseUserId: U3, email: 'new@example.com', provider: 'google' }
  const users = [{ ...STUDENT, auth_provider: 'google' }, { ...OTHER, auth_provider: 'google' }]
  await withApp({ seed: { users }, tokens }, async ({ call, sessionFor, sessions, db }) => {
    const cookie = await sessionFor({ userId: U1, providerConfirmAskedAt: Date.now() })
    for (const [token, body] of [[otherToken, asOther], [strangerToken, asStranger]]) {
      const res = await call('POST', '/api/auth/supabase-sync', { cookie, body, headers: { Authorization: `Bearer ${token}` } })
      assert.equal(res.status, 409)
      assert.deepEqual(res.body, {
        error: {
          message: 'That Google account is not the one signed in here, so nothing was confirmed.',
          status: 409,
          code: 'provider-confirm-mismatch',
        },
      })
    }
    // Nobody was created, and this browser is still Pete's, still waiting.
    assert.deepEqual(db.users.map((u) => u.id), [U1, U2])
    const [stored] = await sessions()
    assert.equal(stored.userId, U1)
    assert.equal(typeof stored.providerConfirmAskedAt, 'number')

    // With no confirmation waiting, signing in as someone else works as before.
    const plain = await sessionFor({ userId: U1 })
    const switched = await call('POST', '/api/auth/supabase-sync', { cookie: plain, body: asOther, headers: { Authorization: `Bearer ${otherToken}` } })
    assert.equal(switched.status, 200)
    assert.equal(switched.body.session.user.id, U2)
  })
})

test('delete-account accepts a legacy password, tolerates an Auth user already gone, and stops on an Auth failure', async () => {
  const legacy = { ...STUDENT, password_hash: hashPassword(PASSWORD) }
  await withApp({ seed: { users: [legacy] }, authErrors: { deleteUser: { code: 'user_not_found', message: 'gone' } } }, async ({ call, sessionFor, db }) => {
    const cookie = await sessionFor({ userId: U1 })
    const res = await call('POST', '/api/me/delete-account', { cookie, body: { password: PASSWORD, confirmation: 'DELETE' } })
    assert.equal(res.status, 200)
    assert.deepEqual(db.users, [])
  })
  const gotrue = { 'pete@example.com': { id: U1, password: PASSWORD } }
  await withApp({ seed: { users: [STUDENT] }, gotrue, authErrors: { deleteUser: { code: 'unexpected_failure', message: 'boom' } } }, async ({ call, sessionFor, db, sessions, invalidated }) => {
    const cookie = await sessionFor({ userId: U1 })
    await quietly(async () => {
      const res = await call('POST', '/api/me/delete-account', { cookie, body: { password: PASSWORD, confirmation: 'DELETE' } })
      assert.equal(res.status, 400)
      assert.deepEqual(res.body, {
        error: { message: 'Could not delete your authentication account. Try again or contact support.', status: 400 },
      })
    })
    assert.equal(db.users.length, 1)
    assert.deepEqual(invalidated, [])
    assert.equal((await sessions()).length, 1)
  })
})

// Apple asks an app with Sign in with Apple to revoke the user's tokens when the
// account is deleted. The native app sends the token from its fresh Apple
// confirmation; the route revokes it first and deletes the account whatever
// Apple, or a missing configuration, says.
const APPLE_TOKEN = 'r1a2b3c4d5.0.sxyz.apple-refresh-token-from-the-confirmation'
const APPLE_STUDENT = { ...STUDENT, auth_provider: 'apple' }

/** A revoker that records what it was asked and answers `outcome` (or throws it). */
function fakeRevoker(outcome = { revoked: true }, events = []) {
  const calls = []
  return {
    calls,
    configured: true,
    problem: null,
    async revoke(request) {
      calls.push(request)
      events.push('revoke')
      if (outcome instanceof Error) throw outcome
      return outcome
    },
  }
}

test('delete-account revokes the Apple token the app sends, before it deletes the account, and says so', async () => {
  const events = []
  const revoker = fakeRevoker({ revoked: true }, events)
  await withApp({ seed: { users: [APPLE_STUDENT, OTHER] }, appleTokenRevoker: revoker }, async ({ call, sessionFor, db, supabase }) => {
    const deleteUser = supabase.auth.admin.deleteUser
    supabase.auth.admin.deleteUser = async (id) => {
      events.push('deleteUser')
      return deleteUser(id)
    }
    // A fresh Confirm with Apple stands in for the password, as for Google.
    const cookie = await sessionFor({ userId: U1, providerConfirmedAt: Date.now() - 30 * 1000 })
    let res
    const lines = await quietly(async () => {
      res = await call('POST', '/api/me/delete-account', { cookie, body: { confirmation: 'DELETE', appleToken: APPLE_TOKEN } })
    })
    assert.equal(res.status, 200)
    assert.deepEqual(res.body, { ok: true, appleRevocation: { revoked: true } })
    assert.ok(res.cleared)
    assert.deepEqual(revoker.calls, [{ token: APPLE_TOKEN, tokenType: 'refresh_token' }])
    assert.deepEqual(events, ['revoke', 'deleteUser'])
    assert.deepEqual(db.users.map((u) => u.id), [U2])
    assert.deepEqual(lines, ['[deleteUserAccount] Sign in with Apple token revoked'])

    // An access token is passed on with its type.
    db.users.push(structuredClone(APPLE_STUDENT))
    const again = await sessionFor({ userId: U1, providerConfirmedAt: Date.now() })
    await quietly(() =>
      call('POST', '/api/me/delete-account', { cookie: again, body: { confirmation: 'DELETE', appleToken: 'an-access-token', appleTokenType: 'access_token' } }),
    )
    assert.deepEqual(revoker.calls[1], { token: 'an-access-token', tokenType: 'access_token' })
  })
})

test('an unconfigured, refused, stalled or broken revoke still deletes the account, and the answer and the log say so without the token', async () => {
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const settings = {
    teamId: 'TEAM123456',
    keyId: 'KEYID12345',
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    servicesId: 'com.example.app.web',
  }
  // Never answers but honours the abort signal, like real fetch.
  const stalled = (_url, init) =>
    new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason))
    })
  const cases = [
    // The real revoker with no APPLE_* settings, the default.
    [undefined, 'not-configured', ''],
    [fakeRevoker({ revoked: false, reason: 'rejected', status: 400, appleError: 'invalid_client' }), 'rejected', ', Apple answered 400 invalid_client'],
    // The real revoker, configured with a throwaway key, against an Apple that never answers.
    [createAppleTokenRevoker(settings, { fetchImpl: stalled, timeoutMs: 30 }), 'timeout', ''],
    [fakeRevoker(new Error('revoker bug')), 'error', ''],
  ]
  for (const [appleTokenRevoker, reason, answered] of cases) {
    await withApp({ seed: { users: [APPLE_STUDENT] }, appleTokenRevoker }, async ({ call, sessionFor, db, authCalls, sessions }) => {
      const cookie = await sessionFor({ userId: U1, providerConfirmedAt: Date.now() })
      // AbortSignal.timeout's timer is unref'd and the stalled fake holds no
      // socket, so keep the event loop alive until the deadline fires.
      const keepAlive = setTimeout(() => {}, 5000)
      let res
      const lines = await quietly(async () => {
        res = await call('POST', '/api/me/delete-account', { cookie, body: { confirmation: 'DELETE', appleToken: APPLE_TOKEN } })
      }).finally(() => clearTimeout(keepAlive))
      assert.equal(res.status, 200, reason)
      assert.deepEqual(res.body, { ok: true, appleRevocation: { revoked: false, reason } })
      assert.deepEqual(authCalls, [['deleteUser', U1]])
      assert.deepEqual(db.users, [])
      assert.deepEqual(await sessions(), [])
      assert.deepEqual(lines, [
        `[deleteUserAccount] Sign in with Apple token not revoked (${reason}${answered}); deleting the account anyway`,
      ])
      assert.ok(!lines.join('\n').includes(APPLE_TOKEN), 'the token is never logged')
    })
  }
})

test('an Apple account deleted with its password and no token is reported as not revoked; a Google or email account answer is unchanged', async () => {
  const gotrue = { 'pete@example.com': { id: U1, password: PASSWORD } }
  const revoker = fakeRevoker()
  await withApp({ seed: { users: [APPLE_STUDENT] }, gotrue, appleTokenRevoker: revoker }, async ({ call, sessionFor, db }) => {
    const cookie = await sessionFor({ userId: U1 })
    let res
    const lines = await quietly(async () => {
      res = await call('POST', '/api/me/delete-account', { cookie, body: { confirmation: 'DELETE', password: PASSWORD } })
    })
    assert.equal(res.status, 200)
    assert.deepEqual(res.body, { ok: true, appleRevocation: { revoked: false, reason: 'no-token' } })
    assert.deepEqual(revoker.calls, [])
    assert.deepEqual(db.users, [])
    assert.deepEqual(lines, ['[deleteUserAccount] Sign in with Apple token not revoked (no-token); deleting the account anyway'])
  })
  for (const authProvider of ['google', 'email']) {
    await withApp({ seed: { users: [{ ...STUDENT, auth_provider: authProvider }] }, gotrue, appleTokenRevoker: revoker }, async ({ call, sessionFor }) => {
      const cookie = await sessionFor({ userId: U1 })
      const lines = await quietly(async () => {
        const res = await call('POST', '/api/me/delete-account', { cookie, body: { confirmation: 'DELETE', password: PASSWORD } })
        assert.deepEqual(res.body, { ok: true })
      })
      assert.deepEqual(lines, [])
    })
  }
  assert.deepEqual(revoker.calls, [])
})

test('a refused delete never reaches Apple, and a malformed token is not sent but does not keep the account', async () => {
  const gotrue = { 'pete@example.com': { id: U1, password: PASSWORD } }
  const revoker = fakeRevoker()
  await withApp({ seed: { users: [APPLE_STUDENT] }, gotrue, appleTokenRevoker: revoker }, async ({ call, sessionFor, db, authCalls }) => {
    const cookie = await sessionFor({ userId: U1 })
    for (const body of [
      { confirmation: 'delete', password: PASSWORD, appleToken: APPLE_TOKEN },
      { confirmation: 'DELETE', appleToken: APPLE_TOKEN },
      { confirmation: 'DELETE', password: 'wrong password', appleToken: APPLE_TOKEN },
    ]) {
      assert.equal((await call('POST', '/api/me/delete-account', { cookie, body })).status, 400)
    }
    assert.equal((await call('POST', '/api/me/delete-account', { body: { confirmation: 'DELETE', appleToken: APPLE_TOKEN } })).status, 401)
    assert.deepEqual(revoker.calls, [])
    assert.deepEqual(authCalls, [])
    assert.equal(db.users.length, 1)

    let res
    const lines = await quietly(async () => {
      res = await call('POST', '/api/me/delete-account', { cookie, body: { confirmation: 'DELETE', password: PASSWORD, appleToken: 42 } })
    })
    assert.equal(res.status, 200)
    assert.deepEqual(res.body, { ok: true, appleRevocation: { revoked: false, reason: 'bad-token' } })
    assert.deepEqual(revoker.calls, [])
    assert.deepEqual(db.users, [])
    assert.deepEqual(lines, ['[deleteUserAccount] Sign in with Apple token not revoked (bad-token); deleting the account anyway'])
  })
})

// ── The profile ─────────────────────────────────────────────────────────────

test('PATCH profile refuses a bad name and an email or password change without the current password', async () => {
  const gotrue = { 'pete@example.com': { id: U1, password: PASSWORD } }
  await withApp({ seed: { users: [STUDENT] }, gotrue }, async ({ call, sessionFor, authCalls, db }) => {
    const cookie = await sessionFor({ userId: U1 })
    const name = await call('PATCH', '/api/me/profile', { cookie, body: { name: { first: 'Pete' } } })
    assert.equal(name.status, 400)
    assert.deepEqual(name.body, { error: { message: 'Display name must be text up to 80 characters.', status: 400 } })
    for (const body of [{ email: 'new@example.com' }, { newPassword: NEW_PASSWORD }]) {
      const res = await call('PATCH', '/api/me/profile', { cookie, body })
      assert.equal(res.status, 400)
      assert.deepEqual(res.body, {
        error: {
          message: 'Enter your current password, or confirm with Google, to change your email or password.',
          status: 400,
          code: 'reauth-required',
        },
      })
    }
    const wrong = await call('PATCH', '/api/me/profile', { cookie, body: { newPassword: NEW_PASSWORD, currentPassword: 'nope nope' } })
    assert.deepEqual(wrong.body, { error: { message: 'Current password is incorrect.', status: 400 } })
    assert.deepEqual(authCalls, [])
    assert.equal(db.users[0].email, 'pete@example.com')
  })
})

// AI suggestions are opt-in (db/supabase-ai-opt-in.sql): off for every account
// until the student turns them on, and only a boolean changes the choice.
test('PATCH profile turns AI suggestions on and off, and the session says so', async () => {
  await withApp({ seed: { users: [STUDENT] } }, async ({ call, sessionFor, db }) => {
    const cookie = await sessionFor({ userId: U1 })
    assert.equal((await call('GET', '/api/me/profile', { cookie })).body.user.aiOptIn, false)

    const on = await call('PATCH', '/api/me/profile', { cookie, body: { aiOptIn: true } })
    assert.equal(on.status, 200)
    assert.equal(on.body.user.aiOptIn, true)
    assert.equal(db.users[0].ai_opt_in, true)

    const rename = await call('PATCH', '/api/me/profile', { cookie, body: { name: 'Purdue Pete', aiOptIn: 'yes' } })
    assert.equal(rename.status, 200)
    assert.equal(rename.body.user.aiOptIn, true)

    const off = await call('PATCH', '/api/me/profile', { cookie, body: { aiOptIn: false } })
    assert.equal(off.body.user.aiOptIn, false)
    assert.equal(db.users[0].ai_opt_in, false)
  })
})

test('turning AI suggestions on before README step 52 runs answers 503 ai_opt_in_schema_missing and names the file once', async () => {
  await withApp({ seed: { users: [STUDENT] } }, async ({ call, sessionFor, db, failures }) => {
    const cookie = await sessionFor({ userId: U1 })
    failures.users = (chain) =>
      operation(chain) === 'update' && 'ai_opt_in' in updatePatch(chain)
        ? { code: 'PGRST204', message: "Could not find the 'ai_opt_in' column of 'users' in the schema cache" }
        : null
    const lines = await quietly(async () => {
      for (let i = 0; i < 2; i += 1) {
        const res = await call('PATCH', '/api/me/profile', { cookie, body: { aiOptIn: true } })
        assert.equal(res.status, 503)
        assert.deepEqual(res.body, {
          error: {
            message: 'The AI suggestions setting is not set up yet. Please try again later.',
            code: 'ai_opt_in_schema_missing',
            status: 503,
          },
        })
      }
    })
    const named = lines.filter((l) => l.includes('db/supabase-ai-opt-in.sql'))
    assert.equal(named.length, 1, lines.join('\n'))
    assert.match(named[0], /\[ai_opt_in\] schema missing/)

    // A save that leaves the switch alone never touches the column.
    const rename = await call('PATCH', '/api/me/profile', { cookie, body: { name: 'Purdue Pete' } })
    assert.equal(rename.status, 200)
    assert.equal(rename.body.user.aiOptIn, false)
    assert.equal(db.users[0].display_name, 'Purdue Pete')
  })
})

// Calendar reminders (db/supabase-calendar-reminders.sql,
// Antoniodeoliveirasegura/boilerindy-app#150): on for every account until the
// student turns them off, on the website or in the app, and only a boolean
// changes the choice.
test('PATCH profile turns calendar reminders off and on, and the session says so', async () => {
  await withApp({ seed: { users: [STUDENT] } }, async ({ call, sessionFor, db }) => {
    const cookie = await sessionFor({ userId: U1 })
    assert.equal((await call('GET', '/api/me/profile', { cookie })).body.user.calendarRemindersOff, false)

    const off = await call('PATCH', '/api/me/profile', { cookie, body: { calendarRemindersOff: true } })
    assert.equal(off.status, 200)
    assert.equal(off.body.user.calendarRemindersOff, true)
    assert.equal(db.users[0].calendar_reminders_off, true)
    assert.equal((await call('GET', '/api/session', { cookie })).body.session.user.calendarRemindersOff, true)

    const rename = await call('PATCH', '/api/me/profile', { cookie, body: { name: 'Purdue Pete', calendarRemindersOff: 'no' } })
    assert.equal(rename.status, 200)
    assert.equal(rename.body.user.calendarRemindersOff, true)

    const on = await call('PATCH', '/api/me/profile', { cookie, body: { calendarRemindersOff: false } })
    assert.equal(on.body.user.calendarRemindersOff, false)
    assert.equal(db.users[0].calendar_reminders_off, false)
  })
})

test('turning calendar reminders off before db/supabase-calendar-reminders.sql runs answers 503 calendar_reminders_schema_missing and names the file once', async () => {
  await withApp({ seed: { users: [STUDENT] } }, async ({ call, sessionFor, db, failures }) => {
    const cookie = await sessionFor({ userId: U1 })
    failures.users = (chain) =>
      operation(chain) === 'update' && 'calendar_reminders_off' in updatePatch(chain)
        ? { code: 'PGRST204', message: "Could not find the 'calendar_reminders_off' column of 'users' in the schema cache" }
        : null
    const lines = await quietly(async () => {
      for (let i = 0; i < 2; i += 1) {
        const res = await call('PATCH', '/api/me/profile', { cookie, body: { calendarRemindersOff: true } })
        assert.equal(res.status, 503)
        assert.deepEqual(res.body, {
          error: {
            message: 'The calendar reminders setting is not set up yet. Please try again later.',
            code: 'calendar_reminders_schema_missing',
            status: 503,
          },
        })
      }
    })
    const named = lines.filter((l) => l.includes('db/supabase-calendar-reminders.sql'))
    assert.equal(named.length, 1, lines.join('\n'))
    assert.match(named[0], /\[calendar_reminders\] schema missing/)

    // Every account reads reminders on, and a save that leaves the switch
    // alone never touches the column.
    const rename = await call('PATCH', '/api/me/profile', { cookie, body: { name: 'Purdue Pete' } })
    assert.equal(rename.status, 200)
    assert.equal(rename.body.user.calendarRemindersOff, false)
    assert.equal(db.users[0].display_name, 'Purdue Pete')
  })
})

test('with both switches in one save, the 503 names the switch whose column is missing', async () => {
  await withApp({ seed: { users: [STUDENT] } }, async ({ call, sessionFor, failures }) => {
    const cookie = await sessionFor({ userId: U1 })
    const both = { aiOptIn: true, calendarRemindersOff: true }
    await quietly(async () => {
      for (const [column, code] of [
        ['calendar_reminders_off', 'calendar_reminders_schema_missing'],
        ['ai_opt_in', 'ai_opt_in_schema_missing'],
      ]) {
        failures.users = (chain) =>
          operation(chain) === 'update'
            ? { code: 'PGRST204', message: `Could not find the '${column}' column of 'users' in the schema cache` }
            : null
        const res = await call('PATCH', '/api/me/profile', { cookie, body: both })
        assert.equal(res.status, 503)
        assert.equal(res.body.error.code, code)
      }
    })
  })
})

test('PATCH profile with a new password sets it in Auth, stamps the change and moves this session\'s authAt only then', async () => {
  const gotrue = { 'pete@example.com': { id: U1, password: PASSWORD } }
  const OLD_AUTH_AT = '2026-01-01T00:00:00.000Z'
  await withApp({ seed: { users: [STUDENT] }, gotrue }, async ({ call, sessionFor, sessions, authCalls, db, supabase }) => {
    const cookie = await sessionFor({ userId: U1, authAt: OLD_AUTH_AT })
    const rename = await call('PATCH', '/api/me/profile', { cookie, body: { name: 'Purdue Pete', analyticsOptOut: true } })
    assert.equal(rename.status, 200)
    assert.equal(rename.body.user.name, 'Purdue Pete')
    assert.equal(rename.body.user.analyticsOptOut, true)
    assert.equal((await sessions())[0].authAt, OLD_AUTH_AT)
    assert.equal(db.users[0].password_changed_at, null)

    const res = await call('PATCH', '/api/me/profile', { cookie, body: { currentPassword: PASSWORD, newPassword: NEW_PASSWORD } })
    assert.equal(res.status, 200)
    assert.deepEqual(authCalls, [['updateUserById', U1, { password: NEW_PASSWORD }]])
    const updates = supabase.queriesOf('users').filter((q) => operation(q.chain) === 'update')
    const stamp = updates.at(-1).chain.find((c) => c.method === 'update').args[0]
    assert.deepEqual(Object.keys(stamp), ['password_changed_at'])
    assert.ok(isRecent(db.users[0].password_changed_at))
    assert.equal(db.users[0].password_hash, '')
    const [stored] = await sessions()
    assert.ok(isRecent(stored.authAt))
    assert.ok(Date.parse(stored.authAt) >= Date.parse(db.users[0].password_changed_at))
    // This session survives its own change; one established before it does not.
    assert.equal((await call('GET', '/api/me/profile', { cookie })).status, 200)
    const older = await sessionFor({ userId: U1, authAt: OLD_AUTH_AT })
    assert.equal((await call('GET', '/api/me/profile', { cookie: older })).status, 401)
  })
})

test('PATCH profile changes the login email in Auth too, after checking the current password', async () => {
  const gotrue = { 'pete@example.com': { id: U1, password: PASSWORD } }
  await withApp({ seed: { users: [STUDENT, OTHER] }, gotrue }, async ({ call, sessionFor, authCalls, db }) => {
    const cookie = await sessionFor({ userId: U1 })
    const taken = await call('PATCH', '/api/me/profile', { cookie, body: { email: 'other@example.com', currentPassword: PASSWORD } })
    assert.deepEqual(taken.body, { error: { message: 'That email address is already in use.', status: 400 } })
    const res = await call('PATCH', '/api/me/profile', { cookie, body: { email: 'Pete2@Example.com', currentPassword: PASSWORD } })
    assert.equal(res.status, 200)
    assert.equal(res.body.user.email, 'pete2@example.com')
    assert.deepEqual(authCalls, [['updateUserById', U1, { email: 'pete2@example.com', email_confirm: true }]])
    assert.equal(db.users[0].email, 'pete2@example.com')
  })
})

test('PATCH profile lets a Google account set a first password and change its email after confirming with Google', async () => {
  const google = { ...STUDENT, auth_provider: 'google' }
  await withApp({ seed: { users: [google] } }, async ({ call, sessionFor, authCalls, db }) => {
    const loginOnly = await sessionFor({ userId: U1, providerSignInAt: Date.now() - 60 * 1000 })
    const stale = await sessionFor({ userId: U1, providerConfirmedAt: Date.now() - 11 * 60 * 1000 })
    for (const before of [loginOnly, stale]) {
      const refused = await call('PATCH', '/api/me/profile', { cookie: before, body: { newPassword: NEW_PASSWORD } })
      assert.equal(refused.body.error.code, 'reauth-required')
    }
    assert.deepEqual(authCalls, [])

    const cookie = await sessionFor({ userId: U1, providerConfirmedAt: Date.now() - 60 * 1000 })
    const short = await call('PATCH', '/api/me/profile', { cookie, body: { newPassword: 'short' } })
    assert.deepEqual(short.body, { error: { message: 'New password must be at least 8 characters.', status: 400 } })
    const set = await call('PATCH', '/api/me/profile', { cookie, body: { newPassword: NEW_PASSWORD } })
    assert.equal(set.status, 200)
    assert.deepEqual(authCalls, [['updateUserById', U1, { password: NEW_PASSWORD }]])
    assert.ok(isRecent(db.users[0].password_changed_at))

    const moved = await call('PATCH', '/api/me/profile', { cookie, body: { email: 'pete2@example.com' } })
    assert.equal(moved.status, 200)
    assert.equal(db.users[0].email, 'pete2@example.com')

    // An autofilled current password does not override the Google confirmation.
    const autofilled = await call('PATCH', '/api/me/profile', {
      cookie,
      body: { email: 'pete3@example.com', currentPassword: 'autofilled', newPassword: 'another-password' },
    })
    assert.equal(autofilled.status, 200)
    assert.equal(db.users[0].email, 'pete3@example.com')
    assert.deepEqual(authCalls.at(-2), ['updateUserById', U1, { password: 'another-password' }])
  })
})

test('password-reset-complete stamps the change, keeps this session and ends older ones; only a recent reset link may ask', async () => {
  const tokenWith = (method, secondsAgo) => {
    const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
    const timestamp = Math.floor(Date.now() / 1000) - secondsAgo
    return `${encode({ alg: 'HS256' })}.${encode({ amr: [{ method, timestamp }] })}.sig`
  }
  const recent = tokenWith('recovery', 60)
  const old = tokenWith('recovery', 2 * 60 * 60)
  const password = tokenWith('password', 60)
  const tokens = { [recent]: TOKEN_USER, [old]: TOKEN_USER, [password]: TOKEN_USER }
  const OLD_AUTH_AT = '2026-01-01T00:00:00.000Z'
  await withApp({ seed: { users: [STUDENT] }, tokens }, async ({ call, sessionFor, db }) => {
    const none = await call('POST', '/api/auth/password-reset-complete')
    assert.equal(none.status, 401)
    for (const token of [old, password]) {
      const refused = await call('POST', '/api/auth/password-reset-complete', { headers: { Authorization: `Bearer ${token}` } })
      assert.equal(refused.status, 403)
    }
    assert.equal(db.users[0].password_changed_at, null)

    const here = await sessionFor({ userId: U1, authAt: OLD_AUTH_AT })
    const elsewhere = await sessionFor({ userId: U1, authAt: OLD_AUTH_AT })
    const res = await call('POST', '/api/auth/password-reset-complete', { cookie: here, headers: { Authorization: `Bearer ${recent}` } })
    assert.equal(res.status, 200)
    assert.ok(isRecent(db.users[0].password_changed_at))
    assert.equal((await call('GET', '/api/me/profile', { cookie: here })).status, 200)
    assert.equal((await call('GET', '/api/me/profile', { cookie: elsewhere })).status, 401)
  })
})

test('a password change, from Settings or a reset link, ends every push channel of the account and only that account', async () => {
  // A browser endpoint or phone token belongs to the account, not the session
  // that registered it, so one planted through a stolen session kept getting
  // the student's reminders after the password changed.
  const channels = () => ({
    push_subscriptions: [
      { id: 'sub-mine', user_id: U1, endpoint: 'https://fcm.googleapis.com/fcm/send/mine' },
      { id: 'sub-planted', user_id: U1, endpoint: 'https://fcm.googleapis.com/fcm/send/planted' },
      { id: 'sub-other', user_id: U2, endpoint: 'https://fcm.googleapis.com/fcm/send/other' },
    ],
    push_devices: [
      { id: 'dev-planted', user_id: U1, token: 'ExponentPushToken[planted]' },
      { id: 'dev-other', user_id: U2, token: 'ExponentPushToken[other]' },
    ],
  })
  const left = (db) => [...db.push_subscriptions, ...db.push_devices].map((row) => row.id)

  const gotrue = { 'pete@example.com': { id: U1, password: PASSWORD } }
  await withApp({ seed: { users: [STUDENT, OTHER], ...channels() }, gotrue }, async ({ call, sessionFor, db }) => {
    const cookie = await sessionFor({ userId: U1 })
    // A save without a new password leaves them.
    assert.equal((await call('PATCH', '/api/me/profile', { cookie, body: { name: 'Purdue Pete' } })).status, 200)
    assert.equal(left(db).length, 5)
    const res = await call('PATCH', '/api/me/profile', { cookie, body: { currentPassword: PASSWORD, newPassword: NEW_PASSWORD } })
    assert.equal(res.status, 200)
    assert.deepEqual(left(db), ['sub-other', 'dev-other'])
  })

  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const recent = `${encode({ alg: 'HS256' })}.${encode({ amr: [{ method: 'recovery', timestamp: Math.floor(Date.now() / 1000) - 60 }] })}.sig`
  await withApp({ seed: { users: [STUDENT, OTHER], ...channels() }, tokens: { [recent]: TOKEN_USER } }, async ({ call, db }) => {
    const res = await call('POST', '/api/auth/password-reset-complete', { headers: { Authorization: `Bearer ${recent}` } })
    assert.equal(res.status, 200)
    assert.deepEqual(left(db), ['sub-other', 'dev-other'])
  })
})

// ── The Purdue link: connect ────────────────────────────────────────────────

test('connect with linking off sends the website to settings and the app to its return URL', async () => {
  await withApp({ seed: { users: [STUDENT] }, purdueAuthMode: 'off' }, async ({ call, sessionFor, purdueLinkHandoff }) => {
    const cookie = await sessionFor({ userId: U1 })
    const web = await call('GET', '/auth/purdue/connect', { cookie })
    assert.equal(web.status, 302)
    assert.equal(web.location, `${CLIENT}/settings`)
    const { token } = purdueLinkHandoff.issue(U1)
    const app = await call('GET', `/auth/purdue/connect?t=${encodeURIComponent(token)}`)
    const url = new URL(app.location)
    assert.equal(`${url.protocol}//${url.host}`, 'boilerindyapp://purdue-linked')
    assert.equal(url.searchParams.get('status'), 'error')
    assert.equal(url.searchParams.get('reason'), 'disabled')
  })
})

test('connect in mock mode renders the escaped link form, carrying next and the handoff token', async () => {
  const seed = { users: [{ ...STUDENT, purdue_email: '"><script>x</script>@purdue.edu' }] }
  await withApp({ seed }, async ({ call, sessionFor, purdueLinkHandoff }) => {
    const cookie = await sessionFor({ userId: U1 })
    const res = await call('GET', '/auth/purdue/connect?next=/calendar?a=1%26b=%22', { cookie })
    assert.equal(res.status, 200)
    assert.match(res.type, /text\/html/)
    assert.ok(res.text.includes('<form class="card" method="post" action="/auth/purdue/dev/link">'))
    assert.ok(res.text.includes('<input type="hidden" name="next" value="/calendar?a=1&amp;b=&quot;" />'))
    assert.ok(res.text.includes('value="&quot;&gt;&lt;script&gt;x&lt;/script&gt;@purdue.edu"'))
    assert.ok(!res.text.includes('<script>'))
    assert.ok(!res.text.includes('name="t"'))
    const { token } = purdueLinkHandoff.issue(U1)
    const app = await call('GET', `/auth/purdue/connect?t=${encodeURIComponent(token)}`)
    assert.ok(app.text.includes(`<input type="hidden" name="t" value="${token}" />`))
    assert.ok(app.text.includes('<input type="hidden" name="next" value="/setup" />'))
    assert.equal(app.sessionCookie, null)
  })
})

test('connect in CAS mode without the CAS URLs reports cas-config', async () => {
  await withApp({ seed: { users: [STUDENT] }, purdueAuthMode: 'cas' }, async ({ call, sessionFor, purdueLinkHandoff }) => {
    const cookie = await sessionFor({ userId: U1 })
    assert.equal((await call('GET', '/auth/purdue/connect', { cookie })).location, `${CLIENT}/settings?error=cas-config`)
    const { token } = purdueLinkHandoff.issue(U1)
    const app = new URL((await call('GET', `/auth/purdue/connect?t=${encodeURIComponent(token)}`)).location)
    assert.equal(app.searchParams.get('reason'), 'cas-config')
  })
})

test('connect in CAS mode stores a fresh state and sends the browser to CAS with it in the service URL; the app flow uses its token', async () => {
  await withApp({ seed: { users: [STUDENT] }, purdueAuthMode: 'cas', cas: { user: 'pete' } }, async ({ call, sessionFor, sessions, purdueLinkHandoff }) => {
    const cookie = await sessionFor({ userId: U1 })
    const res = await call('GET', '/auth/purdue/connect?next=/calendar', { cookie })
    assert.equal(res.status, 302)
    const login = new URL(res.location)
    assert.equal(`${login.origin}${login.pathname}`, CAS_LOGIN)
    const service = new URL(login.searchParams.get('service'))
    assert.equal(`${service.origin}${service.pathname}`, `${BACKEND}/auth/purdue/callback`)
    assert.equal(service.searchParams.get('next'), '/calendar')
    const state = service.searchParams.get('state')
    assert.match(state, /^[0-9a-f]{32}$/)
    assert.equal((await sessions())[0].casState, state)
    // A second attempt replaces the state.
    const again = new URL(new URL((await call('GET', '/auth/purdue/connect', { cookie })).location).searchParams.get('service'))
    assert.notEqual(again.searchParams.get('state'), state)
    assert.equal(again.searchParams.get('next'), '/setup')

    const { token } = purdueLinkHandoff.issue(U1)
    const app = await call('GET', `/auth/purdue/connect?t=${encodeURIComponent(token)}`)
    const appService = new URL(new URL(app.location).searchParams.get('service'))
    assert.equal(appService.searchParams.get('t'), token)
    assert.equal(appService.searchParams.get('state'), null)
    assert.equal(app.sessionCookie, null)
  })
})

// ── The Purdue link: the mock form post ─────────────────────────────────────

test('dev/link links and redirects to the sanitized next path, and never off-site', async () => {
  await withApp({ seed: { users: [STUDENT] } }, async ({ call, sessionFor, linkCalls }) => {
    const cookie = await sessionFor({ userId: U1 })
    const ok = await call('POST', '/auth/purdue/dev/link', { cookie, form: { email: 'pete@purdue.edu', next: '/calendar' } })
    assert.equal(ok.status, 302)
    assert.equal(ok.location, `${CLIENT}/calendar`)
    assert.deepEqual(linkCalls, [[U1, 'pete@purdue.edu']])
    for (const next of ['//evil.example', '/\\evil.example', 'https://evil.example', '']) {
      const res = await call('POST', '/auth/purdue/dev/link', { cookie, form: { email: 'pete@purdue.edu', next } })
      assert.equal(res.location, `${CLIENT}/setup`, next)
    }
  })
})

test('dev/link shows a refused link on the form, escaped', async () => {
  await withApp({ seed: { users: [STUDENT] }, linkError: new Error('Nope <b>bold</b>') }, async ({ call, sessionFor }) => {
    const cookie = await sessionFor({ userId: U1 })
    const res = await call('POST', '/auth/purdue/dev/link', { cookie, form: { email: 'x"@purdue.edu', next: '/calendar' } })
    assert.equal(res.status, 200)
    assert.ok(res.text.includes('<div class="msg">Nope &lt;b&gt;bold&lt;/b&gt;</div>'))
    assert.ok(res.text.includes('value="x&quot;@purdue.edu"'))
    assert.ok(res.text.includes('name="next" value="/calendar"'))
  })
})

test('dev/link answers 404 when linking is off or CAS is active', async () => {
  for (const [mode, text] of [['off', 'Purdue linking is currently disabled.'], ['cas', 'Mock Purdue linking is disabled while CAS mode is active.']]) {
    await withApp({ seed: { users: [STUDENT] }, purdueAuthMode: mode }, async ({ call, sessionFor, linkCalls }) => {
      const cookie = await sessionFor({ userId: U1 })
      const res = await call('POST', '/auth/purdue/dev/link', { cookie, form: { email: 'pete@purdue.edu' } })
      assert.equal(res.status, 404)
      assert.equal(res.text, text)
      assert.deepEqual(linkCalls, [])
    })
  }
})

test('dev/link with a handoff token links without a session and spends the token; a replay is refused as used', async () => {
  await withApp({ seed: { users: [STUDENT] } }, async ({ call, purdueLinkHandoff, linkCalls, sessions }) => {
    const { token } = purdueLinkHandoff.issue(U1)
    const res = await call('POST', '/auth/purdue/dev/link', { form: { email: 'pete@purdue.edu', t: token } })
    assert.equal(res.location, 'boilerindyapp://purdue-linked?status=ok')
    assert.equal(res.sessionCookie, null)
    const replay = new URL((await call('POST', '/auth/purdue/dev/link', { form: { email: 'pete@purdue.edu', t: token } })).location)
    assert.equal(replay.searchParams.get('reason'), 'used')
    assert.deepEqual(linkCalls, [[U1, 'pete@purdue.edu']])
    assert.deepEqual(await sessions(), [])
    // A forged token is refused before any lookup.
    const forged = new URL((await call('POST', '/auth/purdue/dev/link', { form: { email: 'pete@purdue.edu', t: 'abc.def' } })).location)
    assert.equal(forged.searchParams.get('reason'), 'invalid')
  })
})

// ── The Purdue link: the CAS callback ───────────────────────────────────────

/** Runs connect for the cookie's session and returns the service URL CAS would be given. */
async function connectService(call, cookie, next = '/calendar') {
  const res = await call('GET', `/auth/purdue/connect?next=${encodeURIComponent(next)}`, { cookie })
  return new URL(new URL(res.location).searchParams.get('service'))
}

test('the callback refuses a missing or wrong state before calling CAS, and spends the state either way', async () => {
  await withApp({ seed: { users: [STUDENT] }, purdueAuthMode: 'cas', cas: { user: 'pete' } }, async ({ call, sessionFor, sessions, cas, linkCalls }) => {
    const cookie = await sessionFor({ userId: U1 })
    const STATE_ERROR = `${CLIENT}/settings?error=purdue-link-state`
    await connectService(call, cookie)
    assert.equal((await call('GET', '/auth/purdue/callback?ticket=ST-1', { cookie })).location, STATE_ERROR)
    assert.equal((await sessions())[0].casState, undefined)

    const service = await connectService(call, cookie)
    const state = service.searchParams.get('state')
    assert.equal((await call('GET', `/auth/purdue/callback?ticket=ST-1&state=${'0'.repeat(32)}`, { cookie })).location, STATE_ERROR)
    // The right state after a wrong one: already spent.
    assert.equal((await call('GET', `/auth/purdue/callback?ticket=ST-1&state=${state}`, { cookie })).location, STATE_ERROR)
    assert.deepEqual(cas.requests, [])
    assert.deepEqual(linkCalls, [])
  })
})

test('the callback without a ticket reports missing-ticket after spending the state', async () => {
  await withApp({ seed: { users: [STUDENT] }, purdueAuthMode: 'cas', cas: { user: 'pete' } }, async ({ call, sessionFor, sessions, cas }) => {
    const cookie = await sessionFor({ userId: U1 })
    const state = (await connectService(call, cookie)).searchParams.get('state')
    const res = await call('GET', `/auth/purdue/callback?state=${state}`, { cookie })
    assert.equal(res.location, `${CLIENT}/settings?error=missing-ticket`)
    assert.equal((await sessions())[0].casState, undefined)
    assert.deepEqual(cas.requests, [])
  })
})

test('the callback validates the ticket against the service URL connect sent, links the CAS identity and redirects; a replay is refused', async () => {
  await withApp({ seed: { users: [STUDENT] }, purdueAuthMode: 'cas', cas: { user: 'ppete', mail: 'ppete@purdue.edu' } }, async ({ call, sessionFor, cas, linkCalls }) => {
    const cookie = await sessionFor({ userId: U1 })
    const service = await connectService(call, cookie, '/calendar')
    const state = service.searchParams.get('state')
    const res = await call('GET', `/auth/purdue/callback?next=%2Fcalendar&state=${state}&ticket=ST-42`, { cookie })
    assert.equal(res.location, `${CLIENT}/calendar`)
    assert.deepEqual(cas.requests, [{ service: service.toString(), ticket: 'ST-42' }])
    assert.deepEqual(linkCalls, [[U1, 'ppete@purdue.edu']])
    const replay = await call('GET', `/auth/purdue/callback?next=%2Fcalendar&state=${state}&ticket=ST-42`, { cookie })
    assert.equal(replay.location, `${CLIENT}/settings?error=purdue-link-state`)
    assert.equal(cas.requests.length, 1)
  })
  // No mail attribute: the username at purdue.edu.
  await withApp({ seed: { users: [STUDENT] }, purdueAuthMode: 'cas', cas: { user: 'ppete' } }, async ({ call, sessionFor, linkCalls }) => {
    const cookie = await sessionFor({ userId: U1 })
    const state = (await connectService(call, cookie)).searchParams.get('state')
    await call('GET', `/auth/purdue/callback?next=%2Fcalendar&state=${state}&ticket=ST-1`, { cookie })
    assert.deepEqual(linkCalls, [[U1, 'ppete@purdue.edu']])
  })
})

test('a CAS outage gives the student a plain message, and a refused ticket its own', async () => {
  await withApp({ seed: { users: [STUDENT] }, purdueAuthMode: 'cas', cas: { status: 500 } }, async ({ call, sessionFor, linkCalls }) => {
    const cookie = await sessionFor({ userId: U1 })
    const state = (await connectService(call, cookie)).searchParams.get('state')
    await quietly(async () => {
      const res = await call('GET', `/auth/purdue/callback?next=%2Fcalendar&state=${state}&ticket=ST-1`, { cookie })
      const url = new URL(res.location)
      assert.equal(`${url.origin}${url.pathname}`, `${CLIENT}/setup`)
      assert.equal(url.searchParams.get('error'), 'purdue-link')
      assert.equal(url.searchParams.get('message'), 'Purdue login is not responding right now. Please try again in a few minutes.')
    })
    assert.deepEqual(linkCalls, [])
  })
  await withApp({ seed: { users: [STUDENT] }, purdueAuthMode: 'cas', cas: { user: null } }, async ({ call, sessionFor }) => {
    const cookie = await sessionFor({ userId: U1 })
    const state = (await connectService(call, cookie)).searchParams.get('state')
    await quietly(async () => {
      const res = await call('GET', `/auth/purdue/callback?next=%2Fcalendar&state=${state}&ticket=ST-1`, { cookie })
      assert.equal(new URL(res.location).searchParams.get('message'), 'CAS ticket validation failed.')
    })
  })
})

test('the native callback needs no session, spends its token once CAS vouches, and a replay is refused as used', async () => {
  await withApp({ seed: { users: [STUDENT] }, purdueAuthMode: 'cas', cas: { user: 'ppete' } }, async ({ call, purdueLinkHandoff, cas, linkCalls, sessions }) => {
    const { token } = purdueLinkHandoff.issue(U1)
    const res = await call('GET', `/auth/purdue/callback?t=${encodeURIComponent(token)}&ticket=ST-7`)
    assert.equal(res.location, 'boilerindyapp://purdue-linked?status=ok')
    assert.deepEqual(cas.requests, [{ service: `${BACKEND}/auth/purdue/callback?t=${encodeURIComponent(token)}`, ticket: 'ST-7' }])
    assert.deepEqual(linkCalls, [[U1, 'ppete@purdue.edu']])
    const replay = new URL((await call('GET', `/auth/purdue/callback?t=${encodeURIComponent(token)}&ticket=ST-7`)).location)
    assert.equal(replay.searchParams.get('reason'), 'used')
    assert.equal(linkCalls.length, 1)
    assert.deepEqual(await sessions(), [])
    const { token: second } = purdueLinkHandoff.issue(U1)
    const noTicket = new URL((await call('GET', `/auth/purdue/callback?t=${encodeURIComponent(second)}`)).location)
    assert.equal(noTicket.searchParams.get('reason'), 'missing-ticket')
  })
})

// ── The Purdue link: JSON routes ────────────────────────────────────────────

test('mock-link links and answers the fresh session payload, per mode', async () => {
  await withApp({ seed: { users: [STUDENT] } }, async ({ call, sessionFor, linkCalls }) => {
    const cookie = await sessionFor({ userId: U1 })
    const res = await call('POST', '/api/purdue/mock-link', { cookie, body: { email: 'pete@purdue.edu' } })
    assert.equal(res.status, 200)
    assert.equal(res.body.ok, true)
    assert.equal(res.body.session.user.purdueEmail, 'pete@purdue.edu')
    assert.equal(res.body.session.user.hasPurdueLinked, true)
    assert.deepEqual(linkCalls, [[U1, 'pete@purdue.edu']])
  })
  await withApp({ seed: { users: [STUDENT] }, linkError: new Error('Please use a valid @purdue.edu account.') }, async ({ call, sessionFor }) => {
    const cookie = await sessionFor({ userId: U1 })
    const res = await call('POST', '/api/purdue/mock-link', { cookie, body: { email: 'pete@gmail.com' } })
    assert.equal(res.status, 400)
    assert.deepEqual(res.body, { error: { message: 'Please use a valid @purdue.edu account.', status: 400 } })
  })
  for (const [mode, message] of [['off', 'Purdue linking is currently disabled.'], ['cas', 'Mock Purdue linking is disabled while CAS mode is active.']]) {
    await withApp({ seed: { users: [STUDENT] }, purdueAuthMode: mode }, async ({ call, sessionFor, linkCalls }) => {
      const cookie = await sessionFor({ userId: U1 })
      const res = await call('POST', '/api/purdue/mock-link', { cookie, body: { email: 'pete@purdue.edu' } })
      assert.equal(res.status, 400)
      assert.deepEqual(res.body, { error: { message, status: 400 } })
      assert.deepEqual(linkCalls, [])
    })
  }
})

test('link-token issues a handoff token with the connect and return URLs, and refuses when linking is off', async () => {
  await withApp({ seed: { users: [STUDENT] } }, async ({ call, sessionFor, purdueLinkHandoff }) => {
    const cookie = await sessionFor({ userId: U1 })
    const res = await call('POST', '/api/purdue/link-token', { cookie })
    assert.equal(res.status, 200)
    assert.equal(purdueLinkHandoff.verify(res.body.token).userId, U1)
    assert.equal(res.body.connectUrl, `${BACKEND}/auth/purdue/connect?t=${encodeURIComponent(res.body.token)}`)
    assert.equal(res.body.returnUrl, 'boilerindyapp://purdue-linked')
    assert.ok(Date.parse(res.body.expiresAt) > Date.now())
  })
  await withApp({ seed: { users: [STUDENT] }, purdueAuthMode: 'off' }, async ({ call, sessionFor }) => {
    const cookie = await sessionFor({ userId: U1 })
    const res = await call('POST', '/api/purdue/link-token', { cookie })
    assert.equal(res.status, 400)
    assert.deepEqual(res.body, { error: { message: 'Purdue linking is currently disabled.', status: 400, code: 'purdue_linking_disabled' } })
  })
})
