import { test as base, expect } from '@playwright/test'
import { defaultLayout, normalizeLayout } from '../../src/dashboardLayout.mjs'
import {
  defaultLayout as defaultServicesLayout,
  normalizeLayout as normalizeServicesLayout,
} from '../../src/servicesLayout.mjs'
import { mapManualTaskRow, parseManualTaskCreate, parseManualTaskUpdate } from '../../src/manualTasks.mjs'
import { normalizePurdueEmail, parseVerificationCode } from '../../src/purdueEmailVerification.mjs'

// Stateful, in-memory mock of the BoilerIndy backend. Each test gets a fresh
// `mockApi` controller that intercepts every `/api/**` call (and the Supabase
// SDK's `**/auth/v1/**` calls) so flows are deterministic and offline. The
// payload shapes mirror server.mjs: see buildSessionPayload, listCalendarItems
// and getClassItemsForUser. Manual task rows use the real mapManualTaskRow from
// src/manualTasks.mjs.

const DEFAULT_USER = {
  id: 'e2e-user-1',
  email: 'student@purdue.edu',
  name: 'Test Student',
  authProvider: 'local',
  purdueEmail: 'student@purdue.edu',
  purdueUsername: null,
  hasPurdueLinked: true,
  // Calendar reminders on, as for every account until the student turns them
  // off (Antoniodeoliveirasegura/boilerindy-app#150).
  calendarRemindersOff: false,
}

const DEFAULT_CREDENTIALS = { email: 'student@purdue.edu', password: 'correct-horse-battery' }
export const LOGIN_CODE = '246810'

// The Google round trip (enableGoogleSignIn): the code the mocked /authorize
// sends back to /auth/callback, and the access token its PKCE exchange answers,
// which supabase-sync then accepts for the Google account.
const GOOGLE_CODE = 'e2e-google-code'
const GOOGLE_ACCESS_TOKEN = 'e2e-google-access-token'

function googleSession(googleUser) {
  return {
    access_token: GOOGLE_ACCESS_TOKEN,
    token_type: 'bearer',
    expires_in: 3600,
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    refresh_token: 'e2e-google-refresh-token',
    user: {
      id: googleUser.id,
      aud: 'authenticated',
      role: 'authenticated',
      email: googleUser.email,
      app_metadata: { provider: 'google', providers: ['google'] },
      user_metadata: { full_name: googleUser.name },
      created_at: new Date().toISOString(),
    },
  }
}

// The emailed code (enableEmailCode, issue #638): the code the mocked /verify
// takes, and the access token it answers, which supabase-sync then accepts.
// Eight digits, as production's Email OTP Length sent on 2026-12-11.
export const EMAIL_CODE = '13579246'
const EMAIL_CODE_ACCESS_TOKEN = 'e2e-email-code-access-token'

function emailCodeSession(codeUser) {
  return {
    access_token: EMAIL_CODE_ACCESS_TOKEN,
    token_type: 'bearer',
    expires_in: 3600,
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    refresh_token: 'e2e-email-code-refresh-token',
    user: {
      id: codeUser.id,
      aud: 'authenticated',
      role: 'authenticated',
      email: codeUser.email,
      app_metadata: { provider: 'email', providers: ['email'] },
      user_metadata: codeUser.name ? { full_name: codeUser.name } : {},
      created_at: new Date().toISOString(),
    },
  }
}

// Passkey sign-in (enablePasskeys, issue #446): the access token the mocked
// /passkeys/authentication/verify answers, which supabase-sync then accepts
// for the signed-in test user, as the server does for a passkey `amr`.
const PASSKEY_ACCESS_TOKEN = 'e2e-passkey-access-token'

function passkeySession(user) {
  return {
    access_token: PASSKEY_ACCESS_TOKEN,
    token_type: 'bearer',
    expires_in: 3600,
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    refresh_token: 'e2e-passkey-refresh-token',
    user: {
      id: user.id,
      aud: 'authenticated',
      role: 'authenticated',
      email: user.email,
      app_metadata: { provider: 'email', providers: ['email'] },
      user_metadata: { full_name: user.name },
      created_at: new Date().toISOString(),
    },
  }
}

function defaultOnboarding(overrides = {}) {
  return {
    linkedSourceCount: 1,
    classCount: 5,
    hasPurdueLinked: true,
    needsPurdueConnection: false,
    needsScheduleSource: false,
    ...overrides,
  }
}

// Web Push (#9). config mirrors GET /api/push/config; notConfigured makes
// GET /api/push/settings answer the 503 the server sends before the push
// tables exist. Subscriptions keep their endpoint so DELETE can match them.
function defaultPush(overrides = {}) {
  return {
    config: { enabled: true, publicKey: 'BNo-real-key-just-for-tests', ...(overrides.config || {}) },
    settings: {
      deadlineReminders: true,
      leadMinutes: 60,
      diningFavoriteAlerts: false,
      // The choices by kind (#550), as GET /api/push/settings answers them.
      classReminders: false,
      classLeadMinutes: 15,
      digestMinute: 1080,
      deadlineItems: true,
      quietStart: 1380,
      quietEnd: 480,
      campusAlerts: true,
      kindsMigrated: false,
      ...(overrides.settings || {}),
    },
    // False mirrors a server before db/supabase-dining-favorite-alerts.sql (#469).
    diningAlertsAvailable: overrides.diningAlertsAvailable !== false,
    // True mirrors a server after db/supabase-push-kinds.sql (README step 53, #550).
    kindsAvailable: overrides.kindsAvailable === true,
    subscriptions: (overrides.subscriptions || []).map((s, i) => ({
      id: s.id || `push-seed-${i + 1}`,
      endpoint: s.endpoint || `https://push.example/seed/${i + 1}`,
      createdAt: s.createdAt || new Date().toISOString(),
      userAgent: s.userAgent ?? null,
      lastUsedAt: s.lastUsedAt ?? null,
    })),
    notConfigured: overrides.notConfigured === true,
  }
}

// Club directory (#16): six organizations, three of them Indianapolis groups,
// in the club shape src/boilerlinkClubs.mjs produces. searchSampleClubs applies
// the same scope / category / q / paging rules as GET /api/clubs.
function sampleClub(overrides) {
  return {
    id: '1',
    name: 'Chess Club Purdue Indianapolis',
    shortName: 'Chess Club',
    slug: 'indychess',
    url: 'https://boilerlink.purdue.edu/organization/indychess',
    imageUrl: null,
    blurb: 'Weekly meetings for players of every level, plus a casual ladder and trips to regional tournaments.',
    categories: ['Athletic and Recreation', 'Club Sports', 'Hobby'],
    indianapolis: true,
    ...overrides,
  }
}

const TINY_GIF = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'

export function sampleClubs() {
  return [
    sampleClub(),
    sampleClub({
      id: '2',
      name: 'Computer Science Club (Indianapolis)',
      shortName: 'CS Club',
      slug: 'computerscienceclub',
      url: 'https://boilerlink.purdue.edu/organization/computerscienceclub',
      imageUrl: TINY_GIF,
      blurb: 'Talks, hackathons and study jams for anyone who writes code.',
      categories: ['Computer and Technical-Based Interest', 'Pre-Professional'],
    }),
    sampleClub({
      id: '3',
      name: 'Run Club of Purdue in Indianapolis',
      shortName: null,
      slug: 'runclubindianapolis',
      url: 'https://boilerlink.purdue.edu/organization/runclubindianapolis',
      blurb: 'Easy group runs along the canal three mornings a week.',
      categories: ['Athletic and Recreation', 'Club Sports'],
    }),
    sampleClub({
      id: '4',
      name: 'Boiler Robotics Club',
      shortName: 'BRC',
      slug: 'boilerrobotics',
      url: 'https://boilerlink.purdue.edu/organization/boilerrobotics',
      imageUrl: TINY_GIF,
      blurb: 'Build and compete with autonomous robots.',
      categories: ['Computer and Technical-Based Interest', 'Hobby'],
      indianapolis: false,
    }),
    sampleClub({
      id: '5',
      name: 'Dance Marathon',
      shortName: 'PUDM',
      slug: 'dancemarathon',
      url: 'https://boilerlink.purdue.edu/organization/dancemarathon',
      blurb: 'A year of fundraising for Riley Hospital for Children, ending in an 18-hour marathon.',
      categories: ['Community Service & Civic Engagement', 'Dance'],
      indianapolis: false,
    }),
    sampleClub({
      id: '6',
      name: 'Purdue Sailing Club',
      shortName: null,
      slug: 'sailing',
      url: 'https://boilerlink.purdue.edu/organization/sailing',
      blurb: 'Learn to sail at Eagle Creek, no experience needed.',
      categories: ['Athletic and Recreation', 'Club Sports'],
      indianapolis: false,
    }),
  ]
}

const CLUBS_SOURCE_URL = 'https://boilerlink.purdue.edu/api/discovery/search/organizations'

function searchSampleClubs(clubs, searchParams) {
  const q = (searchParams.get('q') || '').trim().toLowerCase()
  const category = (searchParams.get('category') || '').trim()
  const scope = searchParams.get('scope') === 'indianapolis' ? 'indianapolis' : 'all'
  const pageSize = Math.min(100, Math.max(1, Number(searchParams.get('pageSize')) || 24))
  const sorted = [...clubs].sort((a, b) => a.name.localeCompare(b.name))
  const matches = sorted.filter((c) => {
    if (scope === 'indianapolis' && !c.indianapolis) return false
    if (category && !c.categories.some((name) => name.toLowerCase() === category.toLowerCase())) return false
    if (q && !`${c.name} ${c.shortName || ''} ${c.blurb} ${c.categories.join(' ')}`.toLowerCase().includes(q)) return false
    return true
  })
  const pages = Math.max(1, Math.ceil(matches.length / pageSize))
  const page = Math.min(pages, Math.max(1, Number(searchParams.get('page')) || 1))
  const counts = new Map()
  for (const c of sorted) {
    for (const name of c.categories) {
      const row = counts.get(name) || { name, count: 0, indianapolisCount: 0 }
      row.count += 1
      if (c.indianapolis) row.indianapolisCount += 1
      counts.set(name, row)
    }
  }
  return {
    ok: true,
    source: 'boilerlink-organizations',
    sourceUrl: CLUBS_SOURCE_URL,
    fetchedAt: '2026-09-08T12:00:00.000Z',
    stale: false,
    directoryTotal: sorted.length,
    indianapolisTotal: sorted.filter((c) => c.indianapolis).length,
    q,
    category,
    scope,
    page,
    pageSize,
    pages,
    total: matches.length,
    clubs: matches.slice((page - 1) * pageSize, page * pageSize),
    categories: [...counts.values()].sort((a, b) => a.name.localeCompare(b.name)),
  }
}

function degradedSampleClubs(searchParams) {
  return {
    ok: false,
    error: 'timeout',
    source: 'boilerlink-organizations',
    sourceUrl: CLUBS_SOURCE_URL,
    fetchedAt: '2026-09-08T12:00:00.000Z',
    stale: false,
    directoryTotal: 0,
    indianapolisTotal: 0,
    q: (searchParams.get('q') || '').trim(),
    category: (searchParams.get('category') || '').trim(),
    scope: searchParams.get('scope') === 'indianapolis' ? 'indianapolis' : 'all',
    page: 1,
    pageSize: 24,
    pages: 1,
    total: 0,
    clubs: [],
    categories: [],
  }
}

// Marketplace (#32) with listing photos (#171): three listings in the
// mapListingRow shape, one of them the test user's own and one with a photo.
// The seeded photo is an opaque 1x1 PNG so it visibly covers the category tile.
const SAMPLE_PHOTO = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mPcrLvzPwAFrAK6Ojz5GwAAAABJRU5ErkJggg=='

function sampleListing(overrides) {
  return {
    id: 'listing-1',
    title: 'Calculus textbook, 9th edition',
    description: 'Barely used, no highlights.',
    category: 'textbooks',
    priceCents: 4500,
    priceMode: 'fixed',
    imageUrl: SAMPLE_PHOTO,
    images: [SAMPLE_PHOTO],
    status: 'active',
    createdAt: '2026-09-07T12:00:00.000Z',
    isMine: false,
    ...overrides,
  }
}

export function sampleListings() {
  return [
    sampleListing(),
    sampleListing({ id: 'listing-2', title: 'Desk lamp', description: 'Warm white LED.', category: 'furniture', priceCents: 1250, imageUrl: null, images: [], isMine: true }),
    sampleListing({ id: 'listing-3', title: 'Bus pass, spring', description: '', category: 'rideshare', priceCents: 0, priceMode: 'free', imageUrl: null, images: [] }),
  ]
}

// Where the mock "bucket" serves uploaded photos from; the context-level Storage
// routes below answer the signed PUT and the public GET for this prefix.
const STORAGE_PUBLIC_BASE = 'https://e2e.supabase.test/storage/v1/object/public/marketplace-images'

function defaultMarketplace() {
  return {
    listings: sampleListings(),
    listingSeq: 3,
    photoSeq: 0,
    // receipt -> { path, byteSize, listingId }, issued by the authorize route.
    receipts: new Map(),
    // path -> byte count, recorded by the mocked signed PUT.
    uploads: new Map(),
    photosUnavailable: false,
    failNextUpload: false,
    // Every create / edit body the page sent, for assertions on the wire shape.
    bodies: [],
    // Photo review (#504): every approve or reject the admin page sent, as
    // { id, decision, updatedAt }. A listing waits while its photosReview is
    // 'pending' (seedPhotoReview).
    photoDecisions: [],
  }
}

// Same rule as mapListingRow on the server (#504): photos that wait for an
// admin, or that an admin rejected, reach only their owner and admins, and
// photosPending tells everyone they wait. A listing seeded without a
// photosReview is passed through untouched, as before the feature.
function viewListing(listing, user) {
  if (!listing.photosReview) return listing
  const shown = { ...listing, photosPending: listing.photosReview === 'pending' }
  // The queue's version and the state itself, which other students never get.
  for (const key of ['updatedAt', 'photosReview']) delete shown[key]
  if (listing.isMine || user.isAdmin === true) shown.photosReview = listing.photosReview
  else if (listing.photosReview !== 'approved') Object.assign(shown, { images: [], imageUrl: null })
  return shown
}

// One row of GET /api/admin/photo-review, as mapPhotoReviewRow shapes it.
function photoReviewRow(listing) {
  return {
    id: listing.id,
    title: listing.title,
    description: listing.description || '',
    category: listing.category,
    status: listing.status,
    hidden: Boolean(listing.hidden),
    createdAt: listing.createdAt,
    updatedAt: listing.updatedAt,
    images: listing.images?.length ? listing.images : listing.imageUrl ? [listing.imageUrl] : [],
    // The same seller the listing detail names.
    seller: listing.isMine ? { id: DEFAULT_USER.id, displayName: DEFAULT_USER.name } : { id: 'e2e-user-riley', displayName: 'Riley Boilermaker' },
  }
}

// Same rules as marketplacePhotos.resolve() on the server. The ordered
// `photos` list (#177) mixes { url } and { receipt } entries, at most six, the
// first being the cover; a receipt must match the seller's listing and a
// finished upload; a bucket URL can only be kept if the listing already had it.
// The legacy single-image fields still work for older clients.
function resolveMockReceipt(m, value, listingId) {
  const receipt = m.receipts.get(value)
  if (!receipt || receipt.listingId !== (listingId || null)) return { error: 'This photo belongs to another seller or listing.' }
  if (!m.uploads.has(receipt.path)) return { error: 'The uploaded photo is missing or incomplete. Choose it again and retry.' }
  return { url: `${STORAGE_PUBLIC_BASE}/${receipt.path}` }
}

function resolveMockPhoto(m, body, listingId, existingImages = []) {
  if (body.photos !== undefined) {
    if (body.imageUrl !== undefined || body.imageUploadReceipt !== undefined) return { error: 'Choose one photo format.' }
    if (!Array.isArray(body.photos) || body.photos.length > 6) return { error: 'Choose up to 6 photos.' }
    const urls = []
    for (const photo of body.photos) {
      if (!photo || typeof photo !== 'object') return { error: 'Each photo needs one image link or upload receipt.' }
      if (typeof photo.receipt === 'string') {
        const resolved = resolveMockReceipt(m, photo.receipt, listingId)
        if (resolved.error) return resolved
        urls.push(resolved.url)
      } else if (typeof photo.url === 'string') {
        const value = photo.url.trim()
        if (value.startsWith(STORAGE_PUBLIC_BASE) && !existingImages.includes(value)) return { error: 'Select the photo to upload it to this listing.' }
        urls.push(value)
      } else {
        return { error: 'Each photo needs one image link or upload receipt.' }
      }
    }
    if (new Set(urls).size !== urls.length) return { error: 'Choose each photo only once.' }
    return { imageUrl: urls[0] || null, images: urls }
  }
  if (body.imageUploadReceipt !== undefined) {
    if (body.imageUrl) return { error: 'Choose either an uploaded photo or an image link.' }
    const resolved = resolveMockReceipt(m, body.imageUploadReceipt, listingId)
    if (resolved.error) return resolved
    return { imageUrl: resolved.url, images: [resolved.url] }
  }
  if (body.imageUrl !== undefined) {
    const value = String(body.imageUrl || '').trim()
    return { imageUrl: value || null, images: value ? [value] : [] }
  }
  return {}
}

// Price modes (#177): Free is zero, Best offer is null, a set price is cents or
// unspecified; older clients that send only priceCents get a mode inferred.
function applyMockPricing(listing, body) {
  if (body.priceMode !== undefined) {
    if (!['fixed', 'free', 'best_offer'].includes(body.priceMode)) return 'Choose a valid price option'
    listing.priceMode = body.priceMode
    if (body.priceMode === 'free') listing.priceCents = 0
    else if (body.priceMode === 'best_offer') listing.priceCents = null
    else listing.priceCents = body.priceCents == null ? null : Number(body.priceCents)
  } else if (body.priceCents !== undefined) {
    listing.priceCents = body.priceCents == null ? null : Number(body.priceCents)
    listing.priceMode = listing.priceCents === 0 ? 'free' : 'fixed'
  }
  if (listing.priceCents === 0) listing.priceMode = 'free'
  return null
}

// Dining (#119): the snapshot renderSnapshot() in src/nutrisliceDining.mjs
// produces. Tower Dining is a dining hall with two stations; the Campus Center
// is the retail food court (hours only, no menu), currently before opening.
// The feed flags both halls closed at weekends, but Tower publishes weekend
// menus, so its weekend days read "Hours not listed" (issue #465), while the
// Campus Center, which posts no menu, keeps Closed.
const WEEKDAY_HOURS = {
  Monday: '7:00 AM - 9:00 PM',
  Tuesday: '7:00 AM - 9:00 PM',
  Wednesday: '7:00 AM - 9:00 PM',
  Thursday: '7:00 AM - 9:00 PM',
  Friday: '7:00 AM - 9:00 PM',
  Saturday: 'Closed',
  Sunday: 'Closed',
}
const TOWER_WEEK_HOURS = { ...WEEKDAY_HOURS, Saturday: 'Hours not listed', Sunday: 'Hours not listed' }

const SAMPLE_STATIONS = [
  {
    name: 'Daily Grill',
    items: [
      { name: 'Silver Star Burger', calories: 190, icons: ['Avoiding Gluten', 'Good Source of Protein'] },
      { name: 'Veggie Burger', calories: 160, icons: ['Vegetarian'] },
    ],
  },
  { name: 'Salad Bar', items: [{ name: 'Baby Spinach', calories: 7, icons: ['Vegan'] }] },
]
// The per-meal items carry the compact facts of #468; the merged list does not.
const SAMPLE_FACTS = {
  'Silver Star Burger': { id: 1929009, serving: '1 each', protein: 17, carbs: 0, fat: 13, sodium: 53 },
  'Veggie Burger': { id: 2801765, serving: '1 serving', protein: 12, carbs: 14, fat: 6, sodium: 320 },
  'Baby Spinach': { id: 1925501, serving: '1 cup', protein: 1, carbs: 1, fat: 0, sodium: 24 },
}
const SAMPLE_MEAL_STATIONS = SAMPLE_STATIONS.map((st) => ({
  ...st,
  everyday: false,
  items: st.items.map((item) => ({ ...item, ...SAMPLE_FACTS[item.name] })),
}))
// GET /api/dining/foods/:id answers for these.
export const SAMPLE_DISHES = {
  1929009: {
    id: 1929009,
    name: 'Silver Star Burger',
    description: null,
    image: null,
    thumb: null,
    serving: '1 each',
    ingredients: 'Beef Patty',
    icons: ['Avoiding Gluten', 'Good Source of Protein'],
    nutrition: { calories: 190, g_fat: 13, g_saturated_fat: 4.9, mg_sodium: 53, g_carbs: 0, g_protein: 17 },
  },
}

export function sampleDiningLocation(overrides = {}) {
  return {
    id: 'tower-dining',
    slug: 'tower-dining',
    name: 'Tower Dining',
    kind: 'dining-hall',
    address: 'University Tower, 911 W North St, Indianapolis, IN 46202',
    is_open: true,
    hours: '7:00 AM - 9:00 PM',
    closes_at: '9:00 PM',
    opens_at: null,
    open24h: false,
    weekly_hours: { ...TOWER_WEEK_HOURS },
    timezone: 'America/Indiana/Indianapolis',
    meal: 'Menus: breakfast, lunch, dinner',
    menusPublished: true,
    // One menu per meal (issue #466). Each carries the same two stations, as
    // specials, so a spec sees them whatever meal the clock opens on; the meal
    // tab specs seed their own menus and fix the clock.
    menus: ['breakfast', 'lunch', 'dinner'].map((meal) => ({ meal, stations: SAMPLE_MEAL_STATIONS })),
    stations: SAMPLE_STATIONS,
    // A feed republished a week before the sample date (issue #467).
    menu_source: { last_updated: '2026-09-02T04:26:22Z', stale: false, reason: null },
    ...overrides,
  }
}

export function sampleCampusNews(overrides = {}) {
  return {
    ok: true,
    source: 'The Circuit',
    site: 'https://circuitpress.org/',
    fetchedAt: '2026-09-09T11:00:00.000Z',
    posts: [
      {
        title: 'A Look Inside The Academic Success Building',
        url: 'https://circuitpress.org/a-look-inside-the-academic-success-building/',
        publishedAt: '2026-09-08T16:24:51.000Z',
        author: 'Omkar Govil-Nair',
        tag: 'News',
        excerpt: 'We toured the construction site of the Academic Success Building.',
      },
      { title: 'Fall 2026 Club Guide', url: 'https://circuitpress.org/fall-2026-club-guide/', publishedAt: '2026-08-30T21:00:58.000Z', author: 'Omkar Govil-Nair', tag: 'Student Orgs', excerpt: 'We asked student orgs to tell us what their clubs are about.' },
    ],
    ...overrides,
  }
}

export function sampleDining(overrides = {}) {
  return {
    ok: true,
    date: '2026-09-09',
    weekday: 'Wednesday',
    timezone: 'America/Indiana/Indianapolis',
    apiBase: 'https://iupui.api.nutrislice.com',
    fetchedAt: '2026-09-09T11:00:00.000Z',
    cacheTtlMs: 43200000,
    cached: false,
    stale: false,
    cacheExpiresAt: '2026-09-09T23:00:00.000Z',
    missing: [],
    locations: [
      sampleDiningLocation(),
      sampleDiningLocation({
        id: 'campus-center',
        slug: 'campus-center',
        name: 'Campus Center',
        kind: 'retail',
        address: '420 University Blvd, Indianapolis, IN 46202',
        weekly_hours: { ...WEEKDAY_HOURS },
        is_open: false,
        closes_at: null,
        opens_at: '7:00 AM',
        meal: 'Retail dining, no posted menu',
        menusPublished: false,
        menus: [],
        stations: [],
        menu_source: null,
      }),
    ],
    ...overrides,
  }
}

function unavailableDining() {
  return {
    ok: false,
    error: 'schools_fetch_failed',
    status: 503,
    locations: [],
    date: '2026-09-09',
    weekday: 'Wednesday',
    timezone: 'America/Indiana/Indianapolis',
    cached: false,
  }
}

// Parking (#14): two garages with live counts, one without (sensor offline),
// plus the permit block the page renders. Mirrors buildSnapshot()'s output.
function sampleParkingGarage(overrides) {
  return {
    id: 'blackford',
    name: 'Blackford Garage',
    sourceName: 'Blackford Garage',
    code: 'XF',
    address: '725 W Michigan St',
    type: 'Permit only',
    stRule: 'All ST spaces',
    lat: 39.77511025,
    lng: -86.17058223,
    capacity: 1143,
    occupied: 168,
    available: 975,
    percentFull: 15,
    status: 'open',
    icon: 'icon-10P',
    updatedAt: new Date(Date.now() - 3 * 60_000).toISOString(),
    stale: false,
    ...overrides,
  }
}

export function sampleParkingSnapshot(overrides = {}) {
  return {
    ok: true,
    source: 'iu-parking-lotcount',
    sourceUrl: 'https://v2.aitapps.iu.edu/INPARK_LotCount_V1_Online/IN',
    fetchedAt: new Date().toISOString(),
    garages: [
      sampleParkingGarage(),
      sampleParkingGarage({
        id: 'gateway', name: 'Gateway Garage', sourceName: 'Gateway Garage', code: 'XL', address: '525 N Blackford St',
        type: 'Student permit and visitor', lat: 39.775222, lng: -86.16931,
        capacity: 1333, occupied: 955, available: 378, percentFull: 72, status: 'busy', icon: 'icon-70P',
      }),
      sampleParkingGarage({
        id: 'barnhill', name: 'Barnhill Garage', sourceName: 'Barnhill Garage', code: 'XH', address: '345 Barnhill Dr',
        type: 'Student permit only', lat: 39.772546, lng: -86.178061,
        capacity: 1324, occupied: null, available: null, percentFull: null, status: 'unknown', icon: 'icon-Full', updatedAt: null, stale: true,
      }),
    ],
    permits: {
      reviewedOn: '2026-09-03',
      permits: [
        { code: 'ST', name: 'ST commuter student permit', eligibility: 'Any student not living in campus housing.', valid: 'ST and NC surface spaces plus the student garages.', afterHours: 'EM surface spaces after 4 pm on weekdays and all weekend.' },
        { code: 'NCS', name: 'NCS north campus student permit', eligibility: 'Any student.', valid: 'NC surface spaces on Indiana Avenue.', afterHours: 'ST and EM surface spaces after 4 pm on weekdays and all weekend.' },
      ],
      links: [
        { label: 'Buy or manage a permit (IU Parking Portal)', href: 'https://parkingiu.t2hosted.com/Account/Portal' },
        { label: 'Permit types and rules', href: 'https://parking.indianapolis.iu.edu/parking/permits/index.html' },
      ],
      notes: ['Counts come from IU Parking garage sensors and can lag or drift.'],
    },
    ...overrides,
  }
}

// Campus board (#192): seedBoard posts carry authorId and authorName the way
// board_posts keeps user_id, on the mock's side only. GET /api/board/posts
// answers in the server's shape (a name or "Anonymous", isMine, anon), never
// with the author's id, and leaves out posts and replies by a blocked author.
function boardPost(post, i) {
  return {
    id: post.id || `post-${i + 1}`,
    title: post.title || 'A question',
    body: post.body || '',
    anon: post.anon === true,
    authorId: post.authorId || 'e2e-user-2',
    authorName: post.authorName || 'Riley Boilermaker',
    upvotes: post.upvotes ?? 0,
    pinned: false,
    tags: post.tags || [],
    time: post.time || new Date().toISOString(),
    replies: (post.replies || []).map((r, j) => ({
      id: r.id || `${post.id || `post-${i + 1}`}-reply-${j + 1}`,
      body: r.body || 'A reply',
      anon: r.anon === true,
      authorId: r.authorId || 'e2e-user-2',
      authorName: r.authorName || 'Riley Boilermaker',
      time: r.time || new Date().toISOString(),
    })),
  }
}

function boardListItem(post, viewerId, blocked) {
  const { authorId, authorName, replies, ...rest } = post
  const shown = replies
    .filter((r) => !blocked.has(r.authorId))
    .map(({ authorId: replyAuthor, authorName: replyName, ...reply }) => ({
      ...reply,
      user: reply.anon ? 'Anonymous' : replyName,
      isMine: replyAuthor === viewerId,
    }))
  return {
    ...rest,
    user: post.anon ? 'Anonymous' : authorName,
    isMine: authorId === viewerId,
    upvotedByMe: false,
    editedTime: null,
    replies: shown,
    replyCount: shown.length,
    hasMoreReplies: false,
  }
}

function sessionPayload(state) {
  return {
    expiresAt: null,
    user: { ...state.user },
    onboarding: state.onboarding,
  }
}

export const test = base.extend({
  mockApi: async ({ context }, use) => {
    const state = {
      loggedIn: false,
      user: { ...DEFAULT_USER },
      onboarding: defaultOnboarding(),
      credentials: { ...DEFAULT_CREDENTIALS },
      // Off by default so existing specs sign in in one step (a trusted device).
      requireLoginCode: false,
      pendingLoginCode: false,
      // The next resend answers that the pending sign-in timed out.
      loginCodeTimedOut: false,
      // True mirrors a server before db/supabase-calendar-reminders.sql: a
      // profile save that sets calendarRemindersOff answers 503.
      calendarRemindersMissing: false,
      classes: [],
      classesMeta: { selectedTermKey: null, selectedTermLabel: '', totalInTerm: 0 },
      calendarItems: [],
      // Shared campus events (#30): what the server adds to GET /api/me/calendar
      // with ?shared=1 while CAMPUS_EVENTS_FEED is on, in the client shape of
      // src/campusEventsFeed.mjs (shared: true, sourceLabel, sourceUrl).
      sharedEvents: [],
      categories: [],
      manualTasks: [],
      completions: [],
      // What GET /api/assistant/briefing answers: the panel's greeting line and
      // the suggestion chips that replaced the old hardcoded five.
      assistantBriefing: {
        headline: 'You have CS 30200 at 2:30pm in ET 202.',
        chips: ['What should I work on first?', 'When is my next class?'],
      },
      feedUrl: null,
      // null === never customized; the GET handler then returns the default.
      dashboardLayout: null,
      servicesLayout: null,
      // Grade tracker (#10) + degree planner (#18).
      grades: [],
      gradeSeq: 0,
      major: null,
      // Parking status (#14). null === use the built-in sample snapshot.
      parking: null,
      // Club directory (#16): { clubs, degraded }. null === the built-in sample list.
      clubs: null,
      // The campus alert (#34): GET /api/campus-alert's answer. null === the
      // server's default, CAMPUS_ALERTS off; seedCampusAlert sets one.
      campusAlert: null,
      // Following a club (#16): the organization keys the test user follows,
      // oldest first. null === a server before README step 48, whose follow
      // routes answer 503 club_follows_schema_missing and whose calendar read
      // marks no shared row; seedClubFollows turns following on.
      clubFollows: null,
      // Marketplace (#32) + listing photos (#171): see defaultMarketplace / seedMarketplace.
      marketplace: defaultMarketplace(),
      // Dining (#119): { snapshot, unavailable }. null === the built-in sample snapshot.
      dining: null,
      // Dining favorites (#49): normalized item names the mock user starred.
      diningFavorites: [],
      // Web Push (#9): see defaultPush / seedPush.
      push: defaultPush(),
      pushSeq: 0,
      // Live transit relay (server.mjs proxies TransLoc GetRoutes / GetStops /
      // GetMapVehiclePoints). Plain arrays like the upstream feed: Transit.tsx
      // stores them as-is and would throw on the generic `{ items: [] }`
      // fallback below.
      transit: { routes: [], stops: [], vehicles: [] },
      // Campus board (#192): see boardPost / seedBoard.
      board: { posts: [] },
      // Reporting and blocking (#192): every POST /api/reports body the page
      // sent, and the users the test user blocked, newest first, in the
      // GET /api/me/blocks shape.
      reports: [],
      blocks: [],
      // Purdue email-code verification (#181): the one live code, whose value
      // is always 123456, as { email, expiresAt, attempts, consumed }.
      purdueChallenge: null,
      // Every body sent to the two routes that create an account, POST
      // /api/auth/register-supabase and /api/auth/supabase-sync, oldest first,
      // as { path, body }. The sign-up source rides on them (docs/analytics.md).
      authBodies: [],
      // The Google account for the OAuth round trip; null keeps Supabase Auth
      // disabled, as every other spec expects.
      googleUser: null,
      // The account's passkeys for Supabase Auth's passkey routes, as
      // { id, friendly_name, created_at, credentialId }; null keeps them
      // disabled (enablePasskeys turns them on).
      passkeys: null,
      // When the pretend Render instance is up (coldStart): an /api call made
      // before then waits for it. 0 is a warm server.
      awakeAt: 0,
    }

    // A block by the test user, kept once like the blocked_users primary key.
    const addBlock = (userId, displayName) => {
      if (userId === state.user.id || state.blocks.some((b) => b.userId === userId)) return
      state.blocks.unshift({ userId, displayName: displayName || 'Student', createdAt: new Date().toISOString() })
    }

    const json = (route, status, body) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })

    // Supabase JS SDK token/refresh calls - kept offline so getSession() and the
    // non-blocking signInWithEmail() in Login.jsx resolve fast and predictably.
    // /recover (resetPasswordForEmail) succeeds so the forgot-password flow is
    // testable; everything else stays disabled, unless enableGoogleSignIn()
    // turned on the Google round trip: /authorize stands in for Google and
    // sends the browser straight back to /auth/callback with a code, and the
    // PKCE exchange answers a session for the Google account.
    // Supabase Auth's passkey routes (enablePasskeys, issue #446). The
    // browser runs the real WebAuthn ceremony against Chromium's virtual
    // authenticator; this hands out the options and accepts any credential it
    // registered or was told about, without checking signatures.
    const passkeyRoute = (route, url) => {
      const req = route.request()
      const { pathname } = url
      const method = req.method()
      const body = () => {
        try {
          return req.postDataJSON() || {}
        } catch {
          return {}
        }
      }
      const challenge = () => Buffer.from(crypto.randomUUID()).toString('base64url')
      const expires_at = Math.floor(Date.now() / 1000) + 300
      const signedIn = /^Bearer .+/.test(req.headers().authorization || '')
      const noSession = () => json(route, 401, { code: 401, error_code: 'no_authorization', msg: 'This endpoint requires a valid Bearer token' })
      const visible = () => state.passkeys.map(({ credentialId, ...row }) => row)

      if (pathname.endsWith('/passkeys/authentication/options') && method === 'POST') {
        return json(route, 200, {
          challenge_id: 'e2e-authentication-challenge',
          expires_at,
          options: { challenge: challenge(), rpId: 'localhost', timeout: 60_000, userVerification: 'preferred', allowCredentials: [] },
        })
      }
      if (pathname.endsWith('/passkeys/authentication/verify') && method === 'POST') {
        const row = state.passkeys.find((p) => p.credentialId === body().credential?.id)
        if (!row) return json(route, 400, { code: 400, error_code: 'webauthn_credential_not_found', msg: 'Passkey not found' })
        row.last_used_at = new Date().toISOString()
        return json(route, 200, passkeySession(state.user))
      }
      if (pathname.endsWith('/passkeys/registration/options') && method === 'POST') {
        if (!signedIn) return noSession()
        return json(route, 200, {
          challenge_id: 'e2e-registration-challenge',
          expires_at,
          options: {
            challenge: challenge(),
            rp: { id: 'localhost', name: 'BoilerIndy' },
            user: { id: Buffer.from(state.user.id).toString('base64url'), name: state.user.email, displayName: state.user.name },
            pubKeyCredParams: [
              { type: 'public-key', alg: -7 },
              { type: 'public-key', alg: -257 },
            ],
            timeout: 60_000,
            attestation: 'none',
            authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'preferred' },
            excludeCredentials: [],
          },
        })
      }
      if (pathname.endsWith('/passkeys/registration/verify') && method === 'POST') {
        if (!signedIn) return noSession()
        const row = {
          id: `e2e-passkey-${state.passkeys.length + 1}`,
          friendly_name: 'Chrome on this computer',
          created_at: new Date().toISOString(),
          credentialId: body().credential?.id,
        }
        state.passkeys.push(row)
        return json(route, 200, { id: row.id, friendly_name: row.friendly_name, created_at: row.created_at })
      }
      if (/\/passkeys\/?$/.test(pathname) && method === 'GET') {
        return signedIn ? json(route, 200, visible()) : noSession()
      }
      const one = /\/passkeys\/([^/]+)\/?$/.exec(pathname)
      if (one && method === 'DELETE') {
        if (!signedIn) return noSession()
        state.passkeys = state.passkeys.filter((p) => p.id !== one[1])
        return route.fulfill({ status: 204 })
      }
      return null
    }

    await context.route('**/auth/v1/**', (route) => {
      const url = new URL(route.request().url())
      const { pathname } = url
      if (pathname.endsWith('/auth/v1/recover')) {
        return json(route, 200, {})
      }
      if (state.emailCodeSends && pathname.endsWith('/auth/v1/otp')) {
        state.emailCodeSends.push(route.request().postDataJSON())
        return json(route, 200, {})
      }
      if (state.emailCodeSends && pathname.endsWith('/auth/v1/verify')) {
        const { email, token } = route.request().postDataJSON()
        if (token !== EMAIL_CODE) {
          return json(route, 403, { code: 'otp_expired', error_code: 'otp_expired', msg: 'Token has expired or is invalid' })
        }
        const name = state.emailCodeSends.at(-1)?.data?.full_name || ''
        state.emailCodeUser = { id: 'e2e-email-code-user', email, name }
        return json(route, 200, emailCodeSession(state.emailCodeUser))
      }
      if (state.passkeys) {
        const handled = passkeyRoute(route, url)
        if (handled) return handled
      }
      if (state.googleUser && pathname.endsWith('/auth/v1/authorize')) {
        const back = new URL(url.searchParams.get('redirect_to'))
        back.searchParams.set('code', GOOGLE_CODE)
        return route.fulfill({ status: 302, headers: { location: back.toString() } })
      }
      if (state.googleUser && pathname.endsWith('/auth/v1/token') && url.searchParams.get('grant_type') === 'pkce') {
        return json(route, 200, googleSession(state.googleUser))
      }
      return json(route, 400, { error: 'supabase-disabled-in-e2e' })
    })

    await context.route('**/api/**', async (route) => {
      const req = route.request()
      const { pathname, searchParams } = new URL(req.url())
      const method = req.method()
      const bodyOf = () => {
        try {
          return req.postDataJSON() || {}
        } catch {
          return {}
        }
      }

      if (pathname === '/api/auth-config') {
        return json(route, 200, { authProvider: 'local', purdueAuthMode: 'mock' })
      }

      if (pathname === '/api/session') {
        return json(route, 200, {
          authenticated: state.loggedIn,
          session: state.loggedIn ? sessionPayload(state) : null,
        })
      }

      if (pathname === '/api/auth/sign-in' && method === 'POST') {
        const { email, password } = bodyOf()
        if (email === state.credentials.email && password === state.credentials.password) {
          if (state.requireLoginCode) {
            state.pendingLoginCode = true
            return json(route, 200, { twoFactorRequired: true, email: 's***@purdue.edu' })
          }
          state.loggedIn = true
          return json(route, 200, { session: sessionPayload(state) })
        }
        return json(route, 401, { error: { message: 'Invalid email or password.', status: 401 } })
      }

      if (pathname === '/api/auth/sign-in/verify' && method === 'POST') {
        const { code } = bodyOf()
        if (state.pendingLoginCode && code === LOGIN_CODE) {
          state.pendingLoginCode = false
          state.loggedIn = true
          return json(route, 200, { session: sessionPayload(state) })
        }
        return json(route, 400, {
          error: { message: 'That code is not right. 4 tries left.', status: 400, code: 'invalid', restart: false, remaining: 4 },
        })
      }

      if (pathname === '/api/auth/sign-in/resend' && method === 'POST') {
        if (state.loginCodeTimedOut) {
          state.pendingLoginCode = false
          return json(route, 400, {
            error: { message: 'This sign-in timed out. Start over to get a new code.', status: 400, code: 'timed-out', restart: true },
          })
        }
        return json(route, 200, { ok: true })
      }

      if (pathname === '/api/auth/register-supabase' && method === 'POST') {
        const body = bodyOf()
        state.authBodies.push({ path: pathname, body })
        const { email, name } = body
        state.user = { ...state.user, email: email || state.user.email, name: name || state.user.name }
        state.loggedIn = true
        return json(route, 200, { session: sessionPayload(state) })
      }

      if (pathname === '/api/auth/supabase-sync') {
        state.authBodies.push({ path: pathname, body: bodyOf() })
        // A passkey's token signs the test user in, with no code step, as the
        // server does with PASSKEY_SIGN_IN on.
        if (state.passkeys && req.headers().authorization === `Bearer ${PASSKEY_ACCESS_TOKEN}`) {
          state.loggedIn = true
        }
        // The Google round trip's token signs its account in, as the server
        // does for a first Google sign-in.
        // An emailed code's token signs its address in, and makes the account
        // for a new one, with no second code (amr otp counts as both steps).
        if (state.emailCodeUser && req.headers().authorization === `Bearer ${EMAIL_CODE_ACCESS_TOKEN}`) {
          const { id, email, name } = state.emailCodeUser
          state.user = { ...state.user, id, email, name, authProvider: 'email', purdueEmail: null, hasPurdueLinked: false }
          state.loggedIn = true
        }
        if (state.googleUser && req.headers().authorization === `Bearer ${GOOGLE_ACCESS_TOKEN}`) {
          const { id, email, name } = state.googleUser
          state.user = { ...state.user, id, email, name, authProvider: 'google', purdueEmail: null, hasPurdueLinked: false }
          state.loggedIn = true
        }
        return json(route, 200, { session: state.loggedIn ? sessionPayload(state) : null })
      }

      if (pathname === '/api/sign-out') {
        state.loggedIn = false
        return json(route, 200, { ok: true })
      }

      // Without a session the per-user reads and writes, the assistant and the
      // sponsor rails answer 401, as requireAuth does on the server (issue
      // #366). Answering them 200 hid a signed-out page calling one, which in
      // the real app sends the visitor to /login.
      if (
        !state.loggedIn &&
        (pathname.startsWith('/api/me/') || pathname.startsWith('/api/assistant') || pathname.startsWith('/api/spotlight/'))
      ) {
        return json(route, 401, { error: { message: 'You must sign in to access this resource.', status: 401 } })
      }

      if (pathname === '/api/me/classes') {
        return json(route, 200, { items: state.classes, meta: state.classesMeta })
      }

      if (pathname === '/api/me/calendar') {
        // As listCalendarItems: the shared rows join only a read that asks.
        if (searchParams.get('shared') !== '1') return json(route, 200, { items: state.calendarItems })
        // With following on (#16), every shared row says whether the student
        // follows the club that listed it, as toSharedCalendarItem does.
        const shared = Array.isArray(state.clubFollows)
          ? state.sharedEvents.map((item) => ({ ...item, followed: Boolean(item.organizationKey) && state.clubFollows.includes(item.organizationKey) }))
          : state.sharedEvents
        const merged = [...state.calendarItems, ...shared]
        return json(route, 200, { items: merged.sort((a, b) => Date.parse(a.startTime) - Date.parse(b.startTime)) })
      }

      // The assistant panel pulls its greeting and suggestion chips from here on
      // every open, so without it the panel falls back to the generic chips and
      // any test waiting on a real one hangs.
      if (pathname === '/api/assistant/briefing') {
        return json(route, 200, {
          headline: state.assistantBriefing.headline,
          chips: state.assistantBriefing.chips,
        })
      }

      if (pathname === '/api/me/calendar/categories') {
        return json(route, 200, { categories: state.categories })
      }

      if (pathname === '/api/me/tasks/meta') {
        return json(route, 200, {
          completions: state.completions,
          manualTasks: state.manualTasks.map(mapManualTaskRow),
        })
      }

      // Manual tasks share src/manualTasks.mjs with server.mjs, so the mock
      // accepts, rejects, stores and returns what the real routes do (issue #216).
      if (pathname === '/api/me/tasks/manual' && method === 'POST') {
        const parsed = parseManualTaskCreate(bodyOf())
        if (!parsed.ok) return json(route, 400, { error: { message: parsed.message } })
        const task = {
          id: `task-${state.manualTasks.length + 1}-${Date.now()}`,
          title: parsed.row.title,
          due_at: parsed.row.due_at,
          completed_at: null,
        }
        state.manualTasks.push(task)
        return json(route, 200, { task: mapManualTaskRow(task) })
      }

      const manualMatch = pathname.match(/^\/api\/me\/tasks\/manual\/(.+)$/)
      if (manualMatch && method === 'PATCH') {
        const parsed = parseManualTaskUpdate(bodyOf(), { now: new Date().toISOString() })
        if (!parsed.ok) return json(route, 400, { error: { message: parsed.message } })
        const task = state.manualTasks.find((row) => row.id === manualMatch[1])
        if (!task) return json(route, 404, { error: { message: 'Task not found' } })
        Object.assign(task, parsed.updates)
        return json(route, 200, { task: mapManualTaskRow(task) })
      }
      if (manualMatch && method === 'DELETE') {
        state.manualTasks = state.manualTasks.filter((t) => t.id !== manualMatch[1])
        return json(route, 200, { ok: true })
      }

      if (pathname === '/api/me/tasks/calendar/complete' && method === 'POST') {
        const { calendarItemId, completed } = bodyOf()
        if (completed) {
          state.completions.push({ calendar_item_id: calendarItemId, completed_at: new Date().toISOString() })
        } else {
          state.completions = state.completions.filter((c) => c.calendar_item_id !== calendarItemId)
        }
        return json(route, 200, { ok: true })
      }

      // Customizable home dashboard layout (issue #52). Mirrors server.mjs:
      // GET returns the saved layout (or default), PUT sanitizes + stores it so
      // the change survives a page reload within the test.
      if (pathname === '/api/me/dashboard' && method === 'GET') {
        const layout = state.dashboardLayout == null ? defaultLayout() : normalizeLayout(state.dashboardLayout)
        return json(route, 200, { layout })
      }
      if (pathname === '/api/me/dashboard' && method === 'PUT') {
        state.dashboardLayout = normalizeLayout(bodyOf().layout)
        return json(route, 200, { layout: state.dashboardLayout })
      }

      // Customizable Student Services board layout. Mirrors /api/me/dashboard:
      // GET returns the saved layout (or default), PUT sanitizes + stores it.
      if (pathname === '/api/me/services' && method === 'GET') {
        const layout = state.servicesLayout == null ? defaultServicesLayout() : normalizeServicesLayout(state.servicesLayout)
        return json(route, 200, { layout })
      }
      if (pathname === '/api/me/services' && method === 'PUT') {
        state.servicesLayout = normalizeServicesLayout(bodyOf().layout)
        return json(route, 200, { layout: state.servicesLayout })
      }

      // Grade tracker (#10): user-scoped course CRUD. Shapes mirror
      // server.mjs mapGradeRow / parseGradeBody.
      if (pathname === '/api/me/grades' && method === 'GET') {
        return json(route, 200, { grades: state.grades })
      }
      if (pathname === '/api/me/grades' && method === 'POST') {
        const b = bodyOf()
        const grade = {
          id: `grade-${++state.gradeSeq}`,
          courseName: String(b.courseName || '').trim(),
          term: String(b.term || '').trim() || 'Other',
          creditHours: Number(b.creditHours ?? 3),
          letterGrade: String(b.letterGrade || ''),
        }
        state.grades.push(grade)
        return json(route, 200, { grade })
      }
      const gradeMatch = pathname.match(/^\/api\/me\/grades\/(.+)$/)
      if (gradeMatch && method === 'PATCH') {
        const grade = state.grades.find((g) => g.id === gradeMatch[1])
        if (!grade) return json(route, 404, { error: { message: 'Course not found' } })
        const b = bodyOf()
        if (b.courseName != null) grade.courseName = String(b.courseName).trim()
        if (b.term != null) grade.term = String(b.term).trim() || 'Other'
        if (b.creditHours != null) grade.creditHours = Number(b.creditHours)
        if (b.letterGrade != null) grade.letterGrade = String(b.letterGrade)
        return json(route, 200, { grade })
      }
      if (gradeMatch && method === 'DELETE') {
        state.grades = state.grades.filter((g) => g.id !== gradeMatch[1])
        return json(route, 200, { ok: true })
      }

      // Degree planner (#18): selected major.
      if (pathname === '/api/me/degree' && method === 'GET') {
        return json(route, 200, { major: state.major })
      }
      if (pathname === '/api/me/degree' && method === 'PUT') {
        state.major = bodyOf().major || null
        return json(route, 200, { major: state.major })
      }

      // The account switches Settings and Setup save, answered with the user
      // as server.mjs answers them (buildSessionPayload).
      if (pathname === '/api/me/profile' && method === 'PATCH') {
        const body = bodyOf()
        if (typeof body.calendarRemindersOff === 'boolean' && state.calendarRemindersMissing) {
          return json(route, 503, {
            error: {
              message: 'The calendar reminders setting is not set up yet. Please try again later.',
              code: 'calendar_reminders_schema_missing',
              status: 503,
            },
          })
        }
        for (const key of ['calendarRemindersOff', 'aiOptIn', 'analyticsOptOut']) {
          if (typeof body[key] === 'boolean') state.user[key] = body[key]
        }
        return json(route, 200, { user: { ...state.user } })
      }

      if (pathname === '/api/me/calendar-feed' && method === 'GET') {
        return json(route, 200, { feedUrl: state.feedUrl })
      }
      if (pathname === '/api/me/calendar-feed/token' && method === 'POST') {
        state.feedUrl = 'http://localhost:4173/feeds/calendar/11111111-1111-4111-8111-111111111111.ics'
        return json(route, 200, { feedUrl: state.feedUrl })
      }

      // The signed-out Free Food page's read (#366): the shared campus events
      // with free food, soonest first, with or without a session, as the
      // server answers while CAMPUS_EVENTS_FEED is on.
      if (pathname === '/api/campus-events/free-food') {
        const items = state.sharedEvents
          .filter((item) => item.freeFood === true)
          .sort((a, b) => Date.parse(a.startTime) - Date.parse(b.startTime))
        return json(route, 200, { ok: true, items })
      }
      // Dining (#119): the public snapshot, plus the favorites routes (#49) so
      // starring an item persists across a reload the way the DB does.
      // Campus news (#470): The Circuit's headlines, as src/circuitNews.mjs shapes them.
      if (pathname === '/api/campus-news') {
        return json(route, 200, state.campusNews || sampleCampusNews())
      }
      // The campus alert (#34), session-free like the server's: signed in or out.
      if (pathname === '/api/campus-alert') {
        return json(route, 200, state.campusAlert || { enabled: false, active: false, alert: null, checkedAt: null, stale: false })
      }
      if (pathname === '/api/dining') {
        const seed = state.dining || {}
        if (seed.unavailable) return json(route, 200, unavailableDining())
        return json(route, 200, seed.snapshot || sampleDining())
      }
      // What is coming up (#469): empty unless a spec seeds it.
      if (pathname === '/api/dining/upcoming') {
        return json(route, 200, state.diningUpcoming || { ok: true, today: '2026-09-09', days: [] })
      }
      // One dish's details (#468), for the sample's dishes by id.
      const dishMatch = /^\/api\/dining\/foods\/(\d+)$/.exec(pathname)
      if (dishMatch && method === 'GET') {
        const dish = SAMPLE_DISHES[dishMatch[1]]
        if (!dish) return json(route, 404, { error: { message: 'That dish is not on the menu that day.', status: 404, code: 'dining_food_not_found' } })
        return json(route, 200, { ok: true, date: searchParams.get('date') || '2026-09-09', food: dish })
      }
      if (pathname === '/api/me/dining/favorites') {
        if (method === 'GET') return json(route, 200, { favorites: [...state.diningFavorites] })
        const name = String(bodyOf().itemName || '').trim().toLowerCase()
        if (method === 'POST' && name && !state.diningFavorites.includes(name)) state.diningFavorites.push(name)
        if (method === 'DELETE') state.diningFavorites = state.diningFavorites.filter((n) => n !== name)
        return json(route, 200, { ok: true, favorites: [...state.diningFavorites] })
      }

      // Following a club (#16), as src/routes/clubFollows.mjs answers: the
      // keys oldest first and the followed clubs the directory lists by name;
      // a follow checks the key and the directory, an unfollow only the key.
      const clubFollowMatch = /^\/api\/me\/club-follows(?:\/([^/]+))?$/.exec(pathname)
      if (clubFollowMatch) {
        if (!Array.isArray(state.clubFollows)) {
          return json(route, 503, {
            error: { message: 'Following clubs is not set up yet. Please try again later.', code: 'club_follows_schema_missing', status: 503 },
          })
        }
        const directory = state.clubs?.clubs || sampleClubs()
        const keyOf = (club) => `boilerlink:${club.id}`
        if (!clubFollowMatch[1] && method === 'GET') {
          const clubs = directory
            .filter((club) => state.clubFollows.includes(keyOf(club)))
            .sort((a, b) => a.name.localeCompare(b.name))
            .map((club) => ({ ...club, organizationKey: keyOf(club) }))
          return json(route, 200, { follows: [...state.clubFollows], clubs })
        }
        const key = decodeURIComponent(clubFollowMatch[1] || '')
        if (!/^(boilerlink|thespot):[1-9][0-9]{0,11}$/.test(key)) {
          return json(route, 400, { error: { message: 'That is not a club the app knows.', code: 'club_follows_bad_key', status: 400 } })
        }
        if (method === 'PUT') {
          if (!directory.some((club) => keyOf(club) === key)) {
            return json(route, 404, { error: { message: 'That club is not in the club directory.', code: 'club_follows_unknown_club', status: 404 } })
          }
          if (!state.clubFollows.includes(key)) state.clubFollows.push(key)
          return json(route, 200, { ok: true, organizationKey: key, following: true })
        }
        if (method === 'DELETE') {
          state.clubFollows = state.clubFollows.filter((k) => k !== key)
          return json(route, 200, { ok: true, organizationKey: key, following: false })
        }
      }

      // Marketplace (#32) and listing photos (#171): shapes mirror mapListingRow
      // and the /api/marketplace/* routes in server.mjs, including the receipt
      // flow (authorize here, PUT to the mocked Storage below, receipt instead
      // of imageUrl on create / edit).
      if (pathname === '/api/marketplace/photos/authorize' && method === 'POST') {
        const m = state.marketplace
        if (m.photosUnavailable) {
          return json(route, 503, { error: { message: 'Photo storage settings need attention. Please try again later.', status: 503 } })
        }
        const b = bodyOf()
        if (b.contentType !== 'image/jpeg' || !Number.isInteger(b.byteSize) || b.byteSize < 4 || b.byteSize > 5 * 1024 * 1024) {
          return json(route, 400, { error: { message: 'Choose a JPEG photo no larger than 5 MB.', status: 400 } })
        }
        if (b.listingId && !m.listings.some((l) => l.id === b.listingId && l.isMine)) {
          return json(route, 404, { error: { message: 'Listing not found or not yours.', status: 404 } })
        }
        const n = ++m.photoSeq
        const path = `managed/${DEFAULT_USER.id}/${Date.now()}-photo-${n}.jpg`
        const receipt = `receipt-${n}`
        m.receipts.set(receipt, { path, byteSize: b.byteSize, listingId: b.listingId || null })
        return json(route, 201, {
          upload: { bucket: 'marketplace-images', path, token: `token-${n}`, receipt, expiresAt: Date.now() + 2 * 60 * 60 * 1000 },
        })
      }
      if (pathname === '/api/marketplace' && method === 'GET') {
        const m = state.marketplace
        const category = (searchParams.get('category') || '').trim().toLowerCase()
        const q = (searchParams.get('q') || '').trim().toLowerCase()
        const page = Math.max(0, Number(searchParams.get('page')) || 0)
        const visible = m.listings.filter(
          (l) => l.status === 'active' && (!category || l.category === category) && (!q || l.title.toLowerCase().includes(q)),
        )
        const slice = visible.slice(page * 24, page * 24 + 24)
        return json(route, 200, {
          listings: slice.map((l) => viewListing(l, state.user)),
          page,
          hasMore: slice.length === 24,
          canPost: Boolean(state.onboarding.hasPurdueLinked),
        })
      }
      if (pathname === '/api/marketplace/mine' && method === 'GET') {
        return json(route, 200, { listings: state.marketplace.listings.filter((l) => l.isMine).map((l) => viewListing(l, state.user)) })
      }
      if (pathname === '/api/marketplace/capabilities' && method === 'GET') {
        return json(route, 200, { gallery: true, pricing: true, maxPhotos: 6 })
      }
      if (pathname === '/api/marketplace' && method === 'POST') {
        const m = state.marketplace
        const b = bodyOf()
        m.bodies.push({ method, body: b })
        const title = String(b.title || '').trim()
        if (!title) return json(route, 400, { error: { message: 'Title is required (max 120 characters)', status: 400 } })
        const photo = resolveMockPhoto(m, b, null, [])
        if (photo.error) return json(route, 400, { error: { message: photo.error, status: 400 } })
        const listing = {
          id: `listing-${++m.listingSeq}`,
          title,
          description: String(b.description || '').trim(),
          category: String(b.category || 'misc'),
          priceCents: null,
          priceMode: 'fixed',
          imageUrl: photo.imageUrl ?? null,
          images: photo.images ?? [],
          status: 'active',
          createdAt: new Date().toISOString(),
          isMine: true,
        }
        const priceError = applyMockPricing(listing, b)
        if (priceError) return json(route, 400, { error: { message: priceError, status: 400 } })
        m.listings.unshift(listing)
        return json(route, 201, { listing })
      }
      const listingMatch = pathname.match(/^\/api\/marketplace\/([^/]+)(\/report)?$/)
      if (listingMatch && !['mine', 'photos', 'capabilities'].includes(listingMatch[1])) {
        const m = state.marketplace
        const listing = m.listings.find((l) => l.id === listingMatch[1])
        if (listingMatch[2] && method === 'POST') return json(route, 200, { ok: true })
        if (!listing) return json(route, 404, { error: { message: 'Listing not found.', status: 404 } })
        if (method === 'GET') {
          const seller = listing.isMine
            ? { sellerName: DEFAULT_USER.name, sellerEmail: DEFAULT_USER.email }
            : { sellerName: 'Riley Boilermaker', sellerEmail: 'riley@purdue.edu' }
          return json(route, 200, { listing: { ...viewListing(listing, state.user), ...seller } })
        }
        if (method === 'PATCH') {
          const b = bodyOf()
          m.bodies.push({ method, id: listing.id, body: b })
          if (!listing.isMine) return json(route, 404, { error: { message: 'Listing not found or not yours.', status: 404 } })
          const photo = resolveMockPhoto(m, b, listing.id, listing.images || [])
          if (photo.error) return json(route, 400, { error: { message: photo.error, status: 400 } })
          const priceError = applyMockPricing(listing, b)
          if (priceError) return json(route, 400, { error: { message: priceError, status: 400 } })
          for (const key of ['title', 'description', 'category', 'status']) {
            if (b[key] !== undefined) listing[key] = String(b[key])
          }
          if (photo.imageUrl !== undefined) listing.imageUrl = photo.imageUrl
          if (photo.images !== undefined) listing.images = photo.images
          return json(route, 200, { listing: { ...listing } })
        }
        if (method === 'DELETE') {
          m.listings = m.listings.filter((l) => l.id !== listing.id)
          return route.fulfill({ status: 204, body: '' })
        }
      }

      // The admin photo queue (#504), as src/routes/adminPhotoReview.mjs
      // serves it: waiting listings oldest first, and approve or reject only
      // for the version the queue showed (409 after an edit, 404 once decided).
      // The overview counts the queue. Admins only, like requireAdmin.
      if (pathname === '/api/admin/overview' || pathname.startsWith('/api/admin/photo-review')) {
        if (!state.loggedIn) return json(route, 401, { error: { message: 'You must sign in to access this resource.', status: 401 } })
        if (state.user.isAdmin !== true) return json(route, 403, { error: { message: 'Admin access required.', status: 403 } })
      }
      if (pathname === '/api/admin/overview' && method === 'GET') {
        const pendingPhotos = state.marketplace.listings.filter((l) => l.photosReview === 'pending').length
        return json(route, 200, { overview: { newLeads: 0, pendingCampaigns: 0, activeCampaigns: 0, advertisers: 0, pendingPhotos } })
      }
      if (pathname === '/api/admin/photo-review' && method === 'GET') {
        const waiting = state.marketplace.listings
          .filter((l) => l.photosReview === 'pending')
          .sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt))
        return json(route, 200, { listings: waiting.map(photoReviewRow) })
      }
      const photoDecision = pathname.match(/^\/api\/admin\/photo-review\/([^/]+)\/(approve|reject)$/)
      if (photoDecision && method === 'POST') {
        const [, id, decision] = photoDecision
        const { updatedAt } = bodyOf()
        if (typeof updatedAt !== 'string' || !updatedAt) {
          return json(route, 400, { error: { message: 'Reload the photo queue and try again.', status: 400 } })
        }
        const listing = state.marketplace.listings.find((l) => l.id === id)
        if (!listing || listing.photosReview !== 'pending') {
          return json(route, 404, { error: { message: 'No listing with photos waiting for review.', status: 404 } })
        }
        if (listing.updatedAt !== updatedAt) {
          return json(route, 409, {
            error: { message: 'The seller changed this listing after the queue loaded. Reload to see the latest photos.', status: 409 },
          })
        }
        state.marketplace.photoDecisions.push({ id, decision, updatedAt })
        listing.photosReview = decision === 'approve' ? 'approved' : 'rejected'
        if (decision === 'reject') Object.assign(listing, { images: [], imageUrl: null })
        return json(route, 200, { ok: true, photosReview: listing.photosReview })
      }

      // Club directory (#16): the payload shape mirrors searchClubDirectory()
      // in src/boilerlinkClubs.mjs, filters included.
      if (pathname === '/api/clubs' && method === 'GET') {
        const seed = state.clubs || {}
        if (seed.degraded) return json(route, 200, degradedSampleClubs(searchParams))
        return json(route, 200, searchSampleClubs(seed.clubs || sampleClubs(), searchParams))
      }

      // Parking status (#14): the payload shape mirrors src/parkingStatus.mjs.
      if (pathname === '/api/parking/garages') {
        return json(route, 200, state.parking ?? sampleParkingSnapshot())
      }

      // Web Push (#9): shapes mirror the /api/push/* routes in server.mjs.
      if (pathname === '/api/push/config') {
        return json(route, 200, { ...state.push.config })
      }
      if (pathname === '/api/push/settings' && method === 'GET') {
        if (state.push.notConfigured) {
          return json(route, 503, {
            error: {
              code: 'push_not_configured',
              message: 'Push notifications are not set up on this server yet: the push tables are missing.',
              status: 503,
            },
          })
        }
        return json(route, 200, {
          enabled: state.push.config.enabled,
          settings: { ...state.push.settings },
          diningAlertsAvailable: state.push.diningAlertsAvailable,
          kindsAvailable: state.push.kindsAvailable,
          subscriptions: state.push.subscriptions.map(({ id, createdAt, userAgent, lastUsedAt }) => ({
            id,
            createdAt,
            userAgent,
            lastUsedAt,
          })),
        })
      }
      if (pathname === '/api/push/settings' && method === 'PUT') {
        const b = bodyOf()
        if (b.leadMinutes !== undefined) {
          const lead = Number(b.leadMinutes)
          if (!Number.isInteger(lead) || lead < 5 || lead > 10080) {
            return json(route, 400, {
              error: { code: 'invalid_lead_minutes', message: 'leadMinutes must be a whole number between 5 and 10080.', status: 400 },
            })
          }
          state.push.settings.leadMinutes = lead
        }
        if (b.deadlineReminders !== undefined) state.push.settings.deadlineReminders = Boolean(b.deadlineReminders)
        if (b.diningFavoriteAlerts !== undefined) {
          if (!state.push.diningAlertsAvailable) {
            return json(route, 503, { error: { code: 'dining_alerts_schema_missing', message: 'Favorite dish alerts is not set up yet. Please try again later.', status: 503 } })
          }
          state.push.settings.diningFavoriteAlerts = Boolean(b.diningFavoriteAlerts)
        }
        // The choices by kind (#550): 503 before README step 53, and an
        // evening list inside quiet hours refused, as src/routes/push.mjs does.
        const kindKeys = ['classReminders', 'classLeadMinutes', 'digestMinute', 'deadlineItems', 'quietStart', 'quietEnd', 'campusAlerts']
        if (kindKeys.some((key) => b[key] !== undefined)) {
          if (!state.push.kindsAvailable) {
            return json(route, 503, { error: { code: 'push_kinds_schema_missing', message: 'Notifications by kind is not set up yet. Please try again later.', status: 503 } })
          }
          const next = { ...state.push.settings }
          for (const key of kindKeys) if (b[key] !== undefined) next[key] = b[key]
          const { quietStart: qs, quietEnd: qe, digestMinute: dm } = next
          const quiet = qs !== null && qe !== null && qs !== qe && dm !== null && (qs < qe ? dm >= qs && dm < qe : dm >= qs || dm < qe)
          if (quiet) {
            return json(route, 400, { error: { message: 'The evening list cannot go out during quiet hours. Pick a time outside them.', status: 400 } })
          }
          state.push.settings = next
        }
        return json(route, 200, {
          settings: { ...state.push.settings },
          diningAlertsAvailable: state.push.diningAlertsAvailable,
          kindsAvailable: state.push.kindsAvailable,
        })
      }
      if (pathname === '/api/push/subscriptions' && method === 'POST') {
        const { subscription, userAgent } = bodyOf()
        const endpoint = subscription && subscription.endpoint
        if (!endpoint) {
          return json(route, 400, {
            error: { code: 'invalid_subscription', message: 'A push subscription with an endpoint is required.', status: 400 },
          })
        }
        // Upsert by endpoint, like the real table's unique index.
        let existing = state.push.subscriptions.find((s) => s.endpoint === endpoint)
        if (!existing) {
          existing = {
            id: `push-${++state.pushSeq}`,
            endpoint,
            createdAt: new Date().toISOString(),
            userAgent: userAgent || null,
            lastUsedAt: null,
          }
          state.push.subscriptions.push(existing)
        } else if (userAgent) {
          existing.userAgent = userAgent
        }
        return json(route, 201, { subscription: { id: existing.id, createdAt: existing.createdAt } })
      }
      if (pathname === '/api/push/subscriptions' && method === 'DELETE') {
        const { endpoint } = bodyOf()
        const before = state.push.subscriptions.length
        state.push.subscriptions = state.push.subscriptions.filter((s) => s.endpoint !== endpoint)
        return json(route, 200, { removed: state.push.subscriptions.length < before })
      }
      if (pathname === '/api/push/test' && method === 'POST') {
        return json(route, 200, { sent: state.push.subscriptions.length, failed: 0, removed: 0 })
      }

      // Campus board and moderation (#192): shapes mirror the board list route,
      // src/routes/reports.mjs and src/routes/blocks.mjs.
      if (pathname === '/api/board/posts' && method === 'GET') {
        const blocked = new Set(state.blocks.map((b) => b.userId))
        const posts = state.board.posts
          .filter((p) => !blocked.has(p.authorId))
          .map((p) => boardListItem(p, state.user.id, blocked))
        return json(route, 200, { posts, page: 0, hasMore: false })
      }
      if (pathname === '/api/reports' && method === 'POST') {
        state.reports.push(bodyOf())
        return json(route, 200, { ok: true })
      }
      if (pathname === '/api/me/blocks' && method === 'GET') {
        return json(route, 200, { blocks: state.blocks.map((b) => ({ ...b })) })
      }
      const blockContentMatch = pathname.match(/^\/api\/me\/blocks\/content\/([^/]+)\/([^/]+)$/)
      if (blockContentMatch && method === 'POST') {
        const [, type, id] = blockContentMatch
        // Only board content is seeded; blocking by anything else finds no
        // author and changes nothing, like a missing row on the server.
        const posts = state.board.posts
        const target =
          type === 'board_post' ? posts.find((p) => p.id === id) : type === 'board_reply' ? posts.flatMap((p) => p.replies).find((r) => r.id === id) : null
        if (target?.anon) {
          return json(route, 400, { error: { message: 'Anonymous posts cannot be blocked. Report it instead.', status: 400 } })
        }
        if (target) addBlock(target.authorId, target.authorName)
        return json(route, 200, { ok: true })
      }
      const blockMatch = pathname.match(/^\/api\/me\/blocks\/([^/]+)$/)
      if (blockMatch && method === 'POST') {
        const author = state.board.posts.find((p) => p.authorId === blockMatch[1])
        addBlock(blockMatch[1], author?.authorName)
        return json(route, 200, { ok: true })
      }
      if (blockMatch && method === 'DELETE') {
        state.blocks = state.blocks.filter((b) => b.userId !== blockMatch[1])
        return json(route, 200, { ok: true })
      }

      // Purdue email-code verification (#181): the three routes in the shapes
      // of src/routes/purdueEmail.mjs, with its address and code rules. A right
      // code links the address on the user and the onboarding summary, the way
      // the session reads it after linkPurdueIdentity.
      if (pathname === '/api/me/purdue-email/status' && method === 'GET') {
        const c = state.purdueChallenge
        return json(route, 200, {
          linked: Boolean(state.user.hasPurdueLinked),
          purdueEmail: state.user.purdueEmail || null,
          pending: c && !c.consumed ? { email: c.email, expiresAt: c.expiresAt, attemptsLeft: Math.max(0, 5 - c.attempts) } : null,
        })
      }
      if (pathname === '/api/me/purdue-email/request' && method === 'POST') {
        const email = normalizePurdueEmail(bodyOf().email)
        if (!email) return json(route, 400, { error: { message: 'Use your @purdue.edu address.', status: 400 } })
        if (state.user.hasPurdueLinked && state.user.purdueEmail === email) return json(route, 200, { ok: true, alreadyLinked: true })
        const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString()
        state.purdueChallenge = { email, expiresAt, attempts: 0, consumed: false }
        return json(route, 200, { ok: true, email, expiresAt, cooldownSeconds: 60 })
      }
      if (pathname === '/api/me/purdue-email/verify' && method === 'POST') {
        const code = parseVerificationCode(bodyOf().code)
        if (!code) return json(route, 400, { error: { message: 'Enter the 6-digit code.', status: 400 } })
        const c = state.purdueChallenge
        if (!c || c.consumed) return json(route, 400, { error: { message: 'Request a code first.', status: 400 } })
        if (c.attempts >= 5) return json(route, 400, { error: { message: 'That code has expired. Request a new one.', status: 400 } })
        if (code !== '123456') {
          c.attempts += 1
          return json(route, 400, { error: { message: 'That code is not right.', status: 400 } })
        }
        c.consumed = true
        state.user = { ...state.user, purdueEmail: c.email, purdueUsername: c.email.split('@')[0], hasPurdueLinked: true }
        state.onboarding = { ...state.onboarding, hasPurdueLinked: true, needsPurdueConnection: false }
        return json(route, 200, { ok: true, purdueEmail: c.email })
      }

      // Transit (issue #162): arrays seeded via seedTransit, empty by default.
      if (pathname === '/api/transit/routes') {
        return json(route, 200, state.transit.routes)
      }
      if (pathname === '/api/transit/stops') {
        return json(route, 200, state.transit.stops)
      }
      if (pathname === '/api/transit/vehicles') {
        return json(route, 200, state.transit.vehicles)
      }

      // Unmapped endpoints: a benign empty success so pages that fan out extra
      // reads (sources, profile, dining) render instead of erroring.
      return json(route, 200, { items: [], ok: true })
    })

    // A cold start (coldStart below): every /api call made before the pretend
    // instance is up waits for it, then the handler above answers, so calls
    // come back in the order they left. Registered after that handler, so
    // Playwright tries this one first.
    await context.route('**/api/**', async (route) => {
      const wait = state.awakeAt - Date.now()
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))
      try {
        await route.fallback()
      } catch {
        // The test ended, and closed the page, while this call was waiting.
      }
    })

    // Supabase Storage (#171): the browser PUTs a listing photo straight to the
    // signed upload URL and later reads it back from the public bucket URL.
    // The PUT body is kept (the JPEG is cut out of it whether the client sent
    // raw bytes or a multipart form) so the public GET serves the real photo
    // and the card's <img> renders exactly what was uploaded.
    await context.route('**/storage/v1/object/upload/sign/**', (route) => {
      const m = state.marketplace
      const request = route.request()
      if (request.method() !== 'PUT') return route.fulfill({ status: 405, body: '' })
      if (m.failNextUpload) {
        m.failNextUpload = false
        return route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ statusCode: '500', error: 'InternalError', message: 'mock storage failure' }),
        })
      }
      const path = decodeURIComponent(new URL(request.url()).pathname.split('/marketplace-images/')[1] || '')
      const raw = request.postDataBuffer() || Buffer.alloc(0)
      const start = raw.indexOf(Buffer.from([0xff, 0xd8, 0xff]))
      const end = raw.lastIndexOf(Buffer.from([0xff, 0xd9]))
      m.uploads.set(path, start >= 0 && end > start ? raw.subarray(start, end + 2) : raw)
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ Key: `marketplace-images/${path}` }) })
    })
    await context.route('**/storage/v1/object/public/marketplace-images/**', (route) => {
      const path = decodeURIComponent(new URL(route.request().url()).pathname.split('/marketplace-images/')[1] || '')
      const bytes = state.marketplace.uploads.get(path)
      if (!bytes) return route.fulfill({ status: 404, body: 'not found' })
      return route.fulfill({ status: 200, contentType: 'image/jpeg', body: bytes })
    })

    const controller = {
      state,
      login() {
        state.loggedIn = true
      },
      logout() {
        state.loggedIn = false
      },
      requireLoginCode(required = true) {
        state.requireLoginCode = required
      },
      // Turns on the Google round trip: Continue with Google leaves for the
      // mocked /authorize, comes back to /auth/callback with a code, and the
      // code exchange and supabase-sync sign this new Google account in.
      enableGoogleSignIn(overrides = {}) {
        state.googleUser = { id: 'e2e-google-user', email: 'new.student@gmail.com', name: 'New Student', ...overrides }
      },
      // Turns on Supabase Auth's passkey routes (issue #446). `credentialIds`
      // are passkeys already on the account (base64url, as the browser reports
      // a credential's id), e.g. one put on the virtual authenticator.
      enablePasskeys({ credentialIds = [] } = {}) {
        state.passkeys = credentialIds.map((credentialId, i) => ({
          id: `e2e-passkey-seeded-${i + 1}`,
          friendly_name: 'iCloud Keychain',
          created_at: '2026-12-01T12:00:00.000Z',
          credentialId,
        }))
      },
      // Turns on Supabase's emailed code (issue #638): /otp records each send
      // in `emailCodeSends`, /verify takes EMAIL_CODE, and supabase-sync signs
      // the address in, making the account for a new one.
      enableEmailCode() {
        state.emailCodeSends = []
      },
      // A Render cold start from now (issue #389): the free instance sleeps
      // when idle and takes up to about 30 s to boot, and every call waits.
      coldStart(ms = 20_000) {
        state.awakeAt = Date.now() + ms
      },
      timeOutLoginCode() {
        state.loginCodeTimedOut = true
      },
      // A server before db/supabase-calendar-reminders.sql (missing = true), or after it.
      setCalendarRemindersMissing(missing = true) {
        state.calendarRemindersMissing = missing
      },
      setOnboarding(overrides) {
        state.onboarding = defaultOnboarding(overrides)
      },
      // The signed-in user, e.g. { purdueEmail: null, hasPurdueLinked: false } for an unlinked student.
      setUser(overrides) {
        state.user = { ...DEFAULT_USER, ...overrides }
      },
      seedClasses(items, meta = {}) {
        state.classes = items
        state.classesMeta = { ...state.classesMeta, ...meta }
      },
      seedCategories(categories) {
        state.categories = categories
      },
      seedCalendarItems(items) {
        state.calendarItems = items
      },
      seedSharedEvents(items) {
        state.sharedEvents = items
      },
      seedGrades(items) {
        state.grades = items.map((g, i) => ({
          id: g.id || `grade-seed-${i + 1}`,
          courseName: g.courseName,
          term: g.term || 'Other',
          creditHours: Number(g.creditHours ?? 3),
          letterGrade: g.letterGrade,
        }))
        state.gradeSeq = state.grades.length
      },
      setMajor(major) {
        state.major = major || null
      },
      seedParking(snapshot) {
        state.parking = snapshot
      },
      // GET /api/campus-alert's answer from now on, as src/campusAlert.mjs shapes it (#34).
      seedCampusAlert(answer) {
        state.campusAlert = answer
      },
      seedClubs({ clubs = null, degraded = false } = {}) {
        state.clubs = { clubs, degraded }
      },
      // Turns following on (#16) with these organization keys followed, e.g.
      // ['boilerlink:1'] for the sample Chess Club.
      seedClubFollows(keys = []) {
        state.clubFollows = [...keys]
      },
      seedDining({ snapshot = null, unavailable = false } = {}) {
        state.dining = { snapshot, unavailable }
      },
      seedDiningUpcoming(upcoming) {
        state.diningUpcoming = upcoming
      },
      seedMarketplace({ listings, photosUnavailable } = {}) {
        if (listings) state.marketplace.listings = listings
        if (photosUnavailable !== undefined) state.marketplace.photosUnavailable = photosUnavailable
      },
      failNextPhotoUpload() {
        state.marketplace.failNextUpload = true
      },
      // Photo review (#504): these listings' photos wait for an admin, each
      // since `hoursAgo` (default 2), which is also the version the queue sends.
      seedPhotoReview(waiting = []) {
        for (const { id, hoursAgo = 2 } of waiting) {
          const listing = state.marketplace.listings.find((l) => l.id === id)
          if (!listing) throw new Error(`seedPhotoReview: no listing ${id}`)
          listing.photosReview = 'pending'
          listing.updatedAt = new Date(Date.now() - hoursAgo * 60 * 60 * 1000).toISOString()
        }
      },
      seedPush(overrides = {}) {
        state.push = defaultPush(overrides)
        state.pushSeq = state.push.subscriptions.length
      },
      seedTransit({ routes = [], stops = [], vehicles = [] } = {}) {
        state.transit = { routes, stops, vehicles }
      },
      // Board posts by other students (#192): { id, title, authorId, authorName, anon, replies }.
      seedBoard({ posts = [] } = {}) {
        state.board.posts = posts.map(boardPost)
      },
      // Users the test user already blocked: { userId, displayName }.
      seedBlocks(blocks = []) {
        state.blocks = []
        for (const b of [...blocks].reverse()) addBlock(b.userId, b.displayName)
      },
    }

    await use(controller)
  },
})

export { expect }
