import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import { CACHE_TTL_MS, LOCATION_STORAGE_KEYS, readCache, useUserLocation, writeCache } from './useUserLocation'

// Issue #294 - the dashboard cached the student's position at full precision,
// with no expiry, and sign-out left it behind. The cache now stores a coarse,
// timestamped copy that expires; the live session keeps the precise fix.

const V2 = 'boilerindy-user-location-v2'
const V1 = 'boilerindy-user-location-v1'
const ASKED = 'boilerindy-geo-asked-v1'
const NOW = Date.UTC(2026, 8, 16, 14, 0, 0)
// A spot on Purdue's campus with more precision than the cache should keep.
const PRECISE = { lat: 40.4237054, lon: -86.9211946 }
const COARSE = { lat: 40.424, lon: -86.921 }

type PermissionState = 'granted' | 'prompt' | 'denied'
// How the stubbed browser answers a read of the position: with PRECISE, with a
// denial, with no fix in time, or not yet ('hold': the test answers through the
// mock's recorded callbacks).
type Answer = 'allow' | 'deny' | 'timeout' | 'hold'

const fix = (loc: { lat: number; lon: number }) => ({ coords: { latitude: loc.lat, longitude: loc.lon } }) as GeolocationPosition
const geoError = (code: number) => ({ code }) as GeolocationPositionError

function stubGeolocation(permission: PermissionState | null, answer: Answer = 'allow') {
  const getCurrentPosition = vi.fn((success: PositionCallback, error?: PositionErrorCallback | null) => {
    if (answer === 'allow') success(fix(PRECISE))
    if (answer === 'deny') error?.(geoError(1))
    if (answer === 'timeout') error?.(geoError(3))
  })
  Object.defineProperty(navigator, 'geolocation', { value: { getCurrentPosition }, configurable: true })
  if (permission) {
    const query = vi.fn(async () => ({ state: permission }) as PermissionStatus)
    Object.defineProperty(navigator, 'permissions', { value: { query }, configurable: true })
  }
  return getCurrentPosition
}

// Lets the Permissions API's answer land, so a test can check what it led to.
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)))

beforeEach(() => localStorage.clear())

afterEach(() => {
  // jsdom has neither property; remove the stubs so each test starts clean.
  Reflect.deleteProperty(navigator, 'geolocation')
  Reflect.deleteProperty(navigator, 'permissions')
})

describe('writeCache', () => {
  test('stores 3 decimals and the write time under the v2 key', () => {
    writeCache(PRECISE, NOW)
    expect(JSON.parse(localStorage.getItem(V2) || 'null')).toEqual({ ...COARSE, ts: NOW })
    expect(localStorage.getItem(V1)).toBeNull()
  })
})

describe('readCache', () => {
  test('returns a fresh entry', () => {
    writeCache(PRECISE, NOW)
    expect(readCache(NOW + CACHE_TTL_MS - 1)).toEqual(COARSE)
  })

  test('ignores an entry older than 12 hours', () => {
    writeCache(PRECISE, NOW)
    expect(CACHE_TTL_MS).toBe(12 * 60 * 60 * 1000)
    expect(readCache(NOW + CACHE_TTL_MS + 1)).toBeNull()
  })

  test('ignores a v1-shaped payload with no timestamp, even under the v2 key', () => {
    localStorage.setItem(V2, JSON.stringify(PRECISE))
    expect(readCache(NOW)).toBeNull()
  })

  test('ignores an entry stamped in the future and anything unparseable', () => {
    localStorage.setItem(V2, JSON.stringify({ ...COARSE, ts: NOW + 60_000 }))
    expect(readCache(NOW)).toBeNull()
    localStorage.setItem(V2, '{not json')
    expect(readCache(NOW)).toBeNull()
  })

  test('never reads the legacy v1 key', () => {
    localStorage.setItem(V1, JSON.stringify({ ...PRECISE, ts: NOW }))
    expect(readCache(NOW)).toBeNull()
  })
})

describe('LOCATION_STORAGE_KEYS', () => {
  test('names the cache, the legacy cache and the old prompt flag', () => {
    expect([...LOCATION_STORAGE_KEYS].sort()).toEqual([ASKED, V1, V2].sort())
  })
})

describe('useUserLocation', () => {
  test('mounting removes the keys older builds wrote, even without geolocation support', () => {
    localStorage.setItem(V1, JSON.stringify(PRECISE))
    localStorage.setItem(ASKED, '1')
    expect('geolocation' in navigator).toBe(false)
    const { result } = renderHook(() => useUserLocation())
    expect(localStorage.getItem(V1)).toBeNull()
    expect(localStorage.getItem(ASKED)).toBeNull()
    expect(result.current).toMatchObject({ location: null, status: 'unsupported' })
  })

  test('keeps full precision in state while the cache gets the coarse copy', async () => {
    const getCurrentPosition = stubGeolocation('granted')
    const { result } = renderHook(() => useUserLocation())
    await waitFor(() => expect(result.current.location).toEqual(PRECISE))
    expect(result.current.status).toBe('located')
    expect(getCurrentPosition).toHaveBeenCalledTimes(1)
    const stored = JSON.parse(localStorage.getItem(V2) || 'null')
    expect(stored).toMatchObject(COARSE)
    expect(typeof stored.ts).toBe('number')
  })

  test('a returning student gets the cached position with no new prompt', async () => {
    writeCache(PRECISE)
    const getCurrentPosition = stubGeolocation('prompt')
    const { result } = renderHook(() => useUserLocation())
    expect(result.current).toMatchObject({ location: COARSE, status: 'located' })
    await settle()
    expect(navigator.permissions.query).toHaveBeenCalled()
    expect(getCurrentPosition).not.toHaveBeenCalled()
    expect(result.current.location).toEqual(COARSE)
  })

  test('a location allowed before refreshes silently on load, finding it while there is no cache', async () => {
    const getCurrentPosition = stubGeolocation('granted', 'hold')
    const { result } = renderHook(() => useUserLocation())
    await settle()
    expect(getCurrentPosition).toHaveBeenCalledTimes(1)
    expect(result.current).toMatchObject({ location: null, status: 'asking' })
    act(() => getCurrentPosition.mock.calls[0][0](fix(PRECISE)))
    expect(result.current).toMatchObject({ location: PRECISE, status: 'located' })
  })
})

// Issue #527 - the dashboard asked for the browser's location on its first
// load, and again after every sign-out. Only request() can ask now.
describe('useUserLocation asks only on request()', () => {
  test('never asks on load while the browser would prompt', async () => {
    const getCurrentPosition = stubGeolocation('prompt')
    const { result } = renderHook(() => useUserLocation())
    await settle()
    expect(navigator.permissions.query).toHaveBeenCalled()
    expect(getCurrentPosition).not.toHaveBeenCalled()
    expect(result.current).toMatchObject({ location: null, status: 'idle' })
  })

  test('never asks on load without the Permissions API either', async () => {
    const getCurrentPosition = stubGeolocation(null)
    const { result } = renderHook(() => useUserLocation())
    await settle()
    expect(getCurrentPosition).not.toHaveBeenCalled()
    expect(result.current.status).toBe('idle')
  })

  test('request() asks once, and says asking until the browser answers', async () => {
    const getCurrentPosition = stubGeolocation('prompt', 'hold')
    const { result } = renderHook(() => useUserLocation())
    await settle()
    act(() => result.current.request())
    expect(getCurrentPosition).toHaveBeenCalledTimes(1)
    expect(result.current).toMatchObject({ location: null, status: 'asking' })
    act(() => getCurrentPosition.mock.calls[0][0](fix(PRECISE)))
    expect(result.current).toMatchObject({ location: PRECISE, status: 'located' })
    expect(readCache()).toEqual(COARSE)
  })

  test('a denied request says denied and drops the cached position', async () => {
    writeCache(PRECISE)
    const getCurrentPosition = stubGeolocation('prompt', 'deny')
    const { result } = renderHook(() => useUserLocation())
    await settle()
    act(() => result.current.request())
    expect(getCurrentPosition).toHaveBeenCalledTimes(1)
    expect(result.current).toMatchObject({ location: null, status: 'denied' })
    expect(localStorage.getItem(V2)).toBeNull()
  })

  test('location already blocked: denied on load with no prompt, and the cached position is dropped', async () => {
    writeCache(PRECISE)
    const getCurrentPosition = stubGeolocation('denied')
    const { result } = renderHook(() => useUserLocation())
    await waitFor(() => expect(result.current.status).toBe('denied'))
    expect(result.current.location).toBeNull()
    expect(localStorage.getItem(V2)).toBeNull()
    expect(getCurrentPosition).not.toHaveBeenCalled()
  })

  test('no fix in time says failed, and request() can try again', async () => {
    const getCurrentPosition = stubGeolocation('prompt', 'timeout')
    const { result } = renderHook(() => useUserLocation())
    await settle()
    act(() => result.current.request())
    expect(result.current).toMatchObject({ location: null, status: 'failed' })
    act(() => result.current.request())
    expect(getCurrentPosition).toHaveBeenCalledTimes(2)
  })

  test('a refresh that finds no fix keeps the cached position', async () => {
    writeCache(PRECISE)
    stubGeolocation('prompt', 'timeout')
    const { result } = renderHook(() => useUserLocation())
    await settle()
    act(() => result.current.request())
    expect(result.current).toMatchObject({ location: COARSE, status: 'located' })
  })
})
