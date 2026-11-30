import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createDataApiFetch, createServerClient, dataApiFromEnv, restBaseOf } from '../src/dataApi.mjs'
import { createDatabaseHealth } from '../src/databaseHealth.mjs'
import { PHOTO_BUCKET, cleanupMarketplacePhotos } from '../src/marketplacePhotos.mjs'
import { createPurdueIdentity } from '../src/purdueIdentity.mjs'

// The data API (DATA_API_URL and DATA_API_SERVICE_KEY): the real supabase-js
// client the server builds, with a recording fetch in place of the network, so
// each test sees where every call goes and with which key. A supabase-js
// upgrade that moved PostgREST, Auth or Storage to other paths fails here
// rather than in production.

const SUPABASE_URL = 'https://abcdefghijkl.supabase.co'
const SERVICE_KEY = 'supabase-service-role-key-for-tests'
const DATA_URL = 'https://data.example.com'
const DATA_KEY = 'data-api-service-key-for-tests'
const DATA_API = dataApiFromEnv({ DATA_API_URL: DATA_URL, DATA_API_SERVICE_KEY: DATA_KEY })
const USER_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_ID = '22222222-2222-4222-8222-222222222222'

// Records each request and answers it: `respond` may return { status, body }
// for a request it knows, and anything else gets an empty success.
function recorder(respond = () => null) {
  const calls = []
  const fetchImpl = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const headers = new Headers(init.headers)
    const call = {
      url,
      method: init.method ?? 'GET',
      apikey: headers.get('apikey'),
      authorization: headers.get('authorization'),
      headers: [...headers.values()].join('\n'),
      body: typeof init.body === 'string' ? init.body : null,
    }
    calls.push(call)
    const answer = respond(call) ?? { status: 200, body: url.includes('/rest/v1/') ? [] : {} }
    return new Response(answer.body === null ? null : JSON.stringify(answer.body), {
      status: answer.status,
      headers: { 'content-type': 'application/json' },
    })
  }
  return { calls, fetchImpl }
}

// Where a call went: the data API's PostgREST, or one of Supabase's services.
function where({ url }) {
  if (url.startsWith(`${DATA_URL}/rest/v1/`)) return 'data api'
  if (url.startsWith(`${SUPABASE_URL}/rest/v1/`)) return 'supabase rest'
  if (url.startsWith(`${SUPABASE_URL}/auth/v1/`)) return 'supabase auth'
  if (url.startsWith(`${SUPABASE_URL}/storage/v1/`)) return 'supabase storage'
  return `elsewhere: ${url}`
}

// Every kind of call the API makes: tables and RPCs as the routers make them,
// Auth as src/routes/auth.mjs and src/purdueIdentity.mjs do, and Storage as
// src/marketplacePhotos.mjs does. Errors from the empty answers are ignored:
// only where each request went matters here.
async function callEverything(client) {
  const photo = `managed/${USER_ID}/1767225600000-${OTHER_ID}.jpg`
  await client.from('users').select('id').eq('id', USER_ID).limit(1)
  await client.from('linked_sources').update({ status: 'ready' }).eq('id', OTHER_ID)
  await client.rpc('calendar_category_counts', { p_user_id: USER_ID })
  await client.auth.admin.getUserById(USER_ID)
  await client.auth.admin.updateUserById(USER_ID, { password: 'a-new-password-for-tests' })
  await client.auth.admin.createUser({ email: 'student@example.com', password: 'a-password-for-tests', email_confirm: true })
  await client.auth.admin.deleteUser(USER_ID)
  await client.auth.getUser('a-student-access-token')
  await client.storage.getBucket(PHOTO_BUCKET)
  await client.storage.from(PHOTO_BUCKET).createSignedUploadUrl(photo, { upsert: false })
  await client.storage.from(PHOTO_BUCKET).list('managed', { limit: 100, offset: 0 })
  await client.storage.from(PHOTO_BUCKET).remove([photo])
}

// Five Auth calls make six requests: deleteUser reads the user before it
// deletes it (supabase-js 2.119). Then the four Storage calls.
const AUTH_AND_STORAGE = [...Array(6).fill('supabase auth'), ...Array(4).fill('supabase storage')]

test('with the variables unset, every call goes to SUPABASE_URL with the service key, as before', async () => {
  const { calls, fetchImpl } = recorder()
  await callEverything(createServerClient({ supabaseUrl: SUPABASE_URL, serviceKey: SERVICE_KEY, dataApi: dataApiFromEnv({}), fetchImpl }))
  assert.deepEqual(calls.map(where), ['supabase rest', 'supabase rest', 'supabase rest', ...AUTH_AND_STORAGE])
  assert.equal(calls[0].url, `${SUPABASE_URL}/rest/v1/users?select=id&id=eq.${USER_ID}&limit=1`)
  for (const call of calls.slice(0, 3)) {
    assert.deepEqual([call.apikey, call.authorization], [SERVICE_KEY, `Bearer ${SERVICE_KEY}`])
  }
})

test('with them set, .from() and .rpc() go to DATA_API_URL with the data key, and .auth and .storage still go to SUPABASE_URL', async () => {
  const { calls, fetchImpl } = recorder()
  await callEverything(createServerClient({ supabaseUrl: SUPABASE_URL, serviceKey: SERVICE_KEY, dataApi: DATA_API, fetchImpl }))
  assert.deepEqual(calls.map(where), ['data api', 'data api', 'data api', ...AUTH_AND_STORAGE])
  // Only the origin changes: the path, the filters and the method stay.
  assert.deepEqual(
    calls.slice(0, 3).map((c) => [c.method, c.url]),
    [
      ['GET', `${DATA_URL}/rest/v1/users?select=id&id=eq.${USER_ID}&limit=1`],
      ['PATCH', `${DATA_URL}/rest/v1/linked_sources?id=eq.${OTHER_ID}`],
      ['POST', `${DATA_URL}/rest/v1/rpc/calendar_category_counts`],
    ],
  )
  assert.equal(calls[1].body, JSON.stringify({ status: 'ready' }))
  for (const call of calls.slice(0, 3)) {
    assert.deepEqual([call.apikey, call.authorization], [DATA_KEY, `Bearer ${DATA_KEY}`])
    assert.ok(!call.headers.includes(SERVICE_KEY), 'the Supabase key never reaches the data API')
  }
  for (const call of calls.slice(3)) {
    assert.ok(!call.headers.includes(DATA_KEY), `the data key never reaches Supabase: ${call.url}`)
  }
  assert.equal(calls[3].apikey, SERVICE_KEY)
})

test('GET /api/health/db reads through the data API, so the outage alarm watches the database the tables are in', async () => {
  const { calls, fetchImpl } = recorder()
  const check = createDatabaseHealth({ supabase: createServerClient({ supabaseUrl: SUPABASE_URL, serviceKey: SERVICE_KEY, dataApi: DATA_API, fetchImpl }) })
  assert.deepEqual(await check(), { ok: true, status: 200, body: { ok: true } })
  assert.deepEqual(calls.map((c) => c.url), [`${DATA_URL}/rest/v1/users?select=id&limit=1`])
  assert.equal(calls[0].authorization, `Bearer ${DATA_KEY}`)
})

test('a module that uses Auth and tables keeps Auth on Supabase and reads and writes its tables through the data API', async () => {
  // Linking a Purdue email that an orphan profile still holds: its Auth user
  // is gone, so the link is cleared from that row and set on the student's.
  const { calls, fetchImpl } = recorder(({ url, method }) => {
    if (method === 'GET' && url.includes('/rest/v1/users?')) return { status: 200, body: [{ id: OTHER_ID, email: 'old@example.com' }] }
    if (url.endsWith(`/auth/v1/admin/users/${OTHER_ID}`)) return { status: 404, body: { code: 404, error_code: 'user_not_found', msg: 'User not found' } }
    if (method === 'PATCH' && url.includes(`id=eq.${USER_ID}`)) return { status: 200, body: { id: USER_ID, purdue_email: 'student@purdue.edu' } }
    return null
  })
  const supabase = createServerClient({ supabaseUrl: SUPABASE_URL, serviceKey: SERVICE_KEY, dataApi: DATA_API, fetchImpl })
  const { linkPurdueIdentity } = createPurdueIdentity({ supabase, getUserById: async (id) => ({ id, email: 'student@example.com', purdue_email: null }) })
  const row = await linkPurdueIdentity(USER_ID, { email: 'Student@Purdue.edu' })
  assert.equal(row.purdue_email, 'student@purdue.edu')
  assert.deepEqual(
    calls.map((c) => [where(c), c.method]),
    [
      ['data api', 'GET'], // who holds the Purdue email
      ['supabase auth', 'GET'], // does that profile's Auth user exist
      ['data api', 'PATCH'], // clear the orphan's link
      ['data api', 'PATCH'], // link the student
    ],
  )
})

test('the photo cleanup lists Storage on Supabase and checks the listings through the data API', async () => {
  const folder = { name: USER_ID, id: null }
  const old = { name: `1767225600000-${OTHER_ID}.jpg`, id: 'object-1' }
  const { calls, fetchImpl } = recorder(({ url, body }) => {
    if (!url.includes('/storage/v1/object/list/')) return null
    const { prefix } = JSON.parse(body)
    return { status: 200, body: prefix === 'managed' ? [folder] : [old] }
  })
  const supabase = createServerClient({ supabaseUrl: SUPABASE_URL, serviceKey: SERVICE_KEY, dataApi: DATA_API, fetchImpl })
  assert.deepEqual(await cleanupMarketplacePhotos(supabase, { dryRun: true }), { candidates: 1, removed: 0 })
  assert.deepEqual(calls.map(where), ['supabase storage', 'supabase storage', 'data api', 'data api'])
  // The listings keep Storage's public URLs, which stay on Supabase.
  const publicUrl = `${SUPABASE_URL}/storage/v1/object/public/${PHOTO_BUCKET}/managed/${USER_ID}/${old.name}`
  assert.equal(calls[2].url, `${DATA_URL}/rest/v1/marketplace_listings?select=id&image_url=eq.${encodeURIComponent(publicUrl)}&limit=1`)
})

test('DATA_API_URL and DATA_API_SERVICE_KEY go together, and the URL must be https unless it is this machine', () => {
  assert.equal(dataApiFromEnv({}), null)
  assert.equal(dataApiFromEnv({ DATA_API_URL: '  ', DATA_API_SERVICE_KEY: '' }), null)
  assert.deepEqual(dataApiFromEnv({ DATA_API_URL: ' https://data.example.com/base ', DATA_API_SERVICE_KEY: ' key ' }), { url: 'https://data.example.com/base', key: 'key' })
  for (const local of ['http://localhost:3001', 'http://127.0.0.1:3001', 'http://[::1]:3001']) {
    assert.equal(dataApiFromEnv({ DATA_API_URL: local, DATA_API_SERVICE_KEY: 'key' }).url, `${local}/`)
  }
  const refused = [
    [{ DATA_API_URL: DATA_URL }, /DATA_API_SERVICE_KEY is not set/],
    [{ DATA_API_SERVICE_KEY: 'secret-key-value' }, /DATA_API_URL is not set/],
    [{ DATA_API_URL: 'data.example.com', DATA_API_SERVICE_KEY: 'secret-key-value' }, /not a valid URL/],
    [{ DATA_API_URL: 'http://data.example.com', DATA_API_SERVICE_KEY: 'secret-key-value' }, /must start with https/],
    [{ DATA_API_URL: 'ftp://data.example.com', DATA_API_SERVICE_KEY: 'secret-key-value' }, /must start with https/],
  ]
  for (const [env, message] of refused) {
    assert.throws(() => dataApiFromEnv(env), (error) => message.test(error.message) && !error.message.includes('secret-key-value'))
  }
})

test("PostgREST's base is found the way supabase-js finds it, and only requests under it move", async () => {
  assert.equal(restBaseOf('https://abc.supabase.co'), 'https://abc.supabase.co/rest/v1/')
  assert.equal(restBaseOf(' https://abc.supabase.co/ '), 'https://abc.supabase.co/rest/v1/')
  assert.equal(restBaseOf('https://data.example.com/base'), 'https://data.example.com/base/rest/v1/')
  const { calls, fetchImpl } = recorder()
  const wrapped = createDataApiFetch({ supabaseUrl: `${SUPABASE_URL}/`, dataApi: DATA_API, fetchImpl })
  await wrapped(new URL(`${SUPABASE_URL}/rest/v1/users?select=id`), { headers: { apikey: SERVICE_KEY } })
  // A Storage object whose name happens to hold the same words stays put.
  await wrapped(`${SUPABASE_URL}/storage/v1/object/public/${PHOTO_BUCKET}/rest/v1/photo.jpg`, { headers: { apikey: SERVICE_KEY } })
  await wrapped(`https://other.example.com/rest/v1/users`, {})
  assert.deepEqual(calls.map((c) => [c.url, c.apikey]), [
    [`${DATA_URL}/rest/v1/users?select=id`, DATA_KEY],
    [`${SUPABASE_URL}/storage/v1/object/public/${PHOTO_BUCKET}/rest/v1/photo.jpg`, SERVICE_KEY],
    ['https://other.example.com/rest/v1/users', null],
  ])
})

test('server.mjs builds its one client through the data API settings, stops the boot on half of them, and .env.example lists both, unset', () => {
  const server = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8')
  assert.ok(server.includes('dataApi = dataApiFromEnv(process.env)'))
  assert.ok(server.includes('const supabase = createServerClient({ supabaseUrl, serviceKey: supabaseServiceKey, dataApi })'))
  assert.ok(!server.includes('createClient('), 'no other client is made')
  const example = readFileSync(new URL('../.env.example', import.meta.url), 'utf8')
  assert.match(example, /^# DATA_API_URL=$/m)
  assert.match(example, /^# DATA_API_SERVICE_KEY=$/m)
})
