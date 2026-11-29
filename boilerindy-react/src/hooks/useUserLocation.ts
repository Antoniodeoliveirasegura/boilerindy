import { useCallback, useEffect, useState } from 'react'

// Cached geolocation for the dashboard's bus card, asked for only on a press.
//
// The browser's "allow location?" prompt appears only when the student presses
// the card's button (request()), never because a page loaded (issue #527). The
// dashboard used to ask on its first load, and since sign-out clears the flag
// that remembered the ask (issue #294), it asked again after every sign-out.
//
// Strategy:
// - Return the last known position instantly from localStorage, so the card
//   never waits and survives a grant that does not persist (one-time allow,
//   private windows, cleared on close).
// - Read the Permissions API on mount, which never prompts: a location already
//   allowed refreshes silently, a blocked one drops the cached position, and a
//   browser that would ask waits for request().
//
// What is stored is deliberately less than what is used (issue #294): the cache
// keeps coordinates rounded to 3 decimals (roughly 110 m) with a write time and
// is ignored after 12 hours, while React state keeps the full-precision fix for
// the live session. Sign-out removes every key below (see clearAiCaches), so the
// next student on a shared computer never inherits this one's position.

export type UserLocation = { lat: number; lon: number }

/**
 * Where the location stands, for the bus card's button (issue #527).
 * - `idle`: no position yet; the button offers to find one.
 * - `asking`: a request is in flight, and the browser may be showing its prompt.
 * - `located`: a position is known, live or from the cache.
 * - `denied`: the student or the browser said no.
 * - `failed`: the browser found no position in time; the button can try again.
 * - `unsupported`: this browser has no geolocation, so the card offers nothing.
 */
export type LocationStatus = 'idle' | 'asking' | 'located' | 'denied' | 'failed' | 'unsupported'

export type UserLocationState = {
  location: UserLocation | null
  status: LocationStatus
  /** Asks the browser for the position: the only call that can show its prompt. */
  request: () => void
}

const CACHE_KEY = 'boilerindy-user-location-v2'
// Full-precision, untimestamped entries written by builds before issue #294.
const LEGACY_CACHE_KEY = 'boilerindy-user-location-v1'
// The "already asked" flag of the builds that prompted on load, before issue #527.
const ASKED_KEY = 'boilerindy-geo-asked-v1'
export const CACHE_TTL_MS = 12 * 60 * 60 * 1000

/**
 * Every key this hook has written, for sign-out to clear (issue #294). Nothing
 * writes ASKED_KEY since issue #527, but an older build may have left it, so
 * sign-out still clears it and mounting the hook drains it.
 */
export const LOCATION_STORAGE_KEYS: readonly string[] = [CACHE_KEY, LEGACY_CACHE_KEY, ASKED_KEY]

const GEO_OPTS: PositionOptions = { enableHighAccuracy: false, timeout: 8000, maximumAge: 120000 }
// GeolocationPositionError.PERMISSION_DENIED, written out because jsdom has no such class.
const PERMISSION_DENIED = 1

function coarse(value: number): number {
  return Math.round(value * 1000) / 1000
}

/** The cached position, or null when there is none, it is unreadable, or it is older than 12 hours. */
export function readCache(now: number = Date.now()): UserLocation | null {
  try {
    const raw = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null')
    if (raw && typeof raw.lat === 'number' && typeof raw.lon === 'number' && typeof raw.ts === 'number') {
      const age = now - raw.ts
      if (age >= 0 && age <= CACHE_TTL_MS) return { lat: raw.lat, lon: raw.lon }
    }
  } catch {
    /* ignore unparseable / unavailable storage */
  }
  return null
}

/** Cache a coarse copy of the position with its write time. */
export function writeCache(loc: UserLocation, now: number = Date.now()): void {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify({ lat: coarse(loc.lat), lon: coarse(loc.lon), ts: now }))
  } catch {
    /* storage unavailable / quota - cache is best-effort */
  }
}

function removeKeys(keys: readonly string[]): void {
  try {
    for (const key of keys) localStorage.removeItem(key)
  } catch {
    /* storage unavailable */
  }
}

const hasGeolocation = () => Boolean(navigator.geolocation)

type LocationState = Omit<UserLocationState, 'request'>

function initialState(): LocationState {
  const location = readCache()
  if (location) return { location, status: 'located' }
  return { location: null, status: hasGeolocation() ? 'idle' : 'unsupported' }
}

/**
 * The student's position for the dashboard: the cached one at once, a silent
 * refresh when location is already allowed, and the browser's prompt only from
 * request(), which the bus card's button calls.
 */
export function useUserLocation(): UserLocationState {
  const [state, setState] = useState<LocationState>(initialState)

  // One read of the position. A fix replaces the cache. A denial drops the
  // cached position too, since the student said no; any other failure (no fix
  // in time, no signal) keeps a cached position when there is one.
  const locate = useCallback(() => {
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const location = { lat: pos.coords.latitude, lon: pos.coords.longitude }
        writeCache(location)
        setState({ location, status: 'located' })
      },
      (err) => {
        if (err.code === PERMISSION_DENIED) {
          removeKeys([CACHE_KEY])
          setState({ location: null, status: 'denied' })
        } else {
          setState((s) => (s.location ? { ...s, status: 'located' } : { location: null, status: 'failed' }))
        }
      },
      GEO_OPTS,
    )
  }, [])

  useEffect(() => {
    // Drain the keys older builds wrote, even on a machine where nobody ever
    // signs out, and even where geolocation is unavailable.
    removeKeys([LEGACY_CACHE_KEY, ASKED_KEY])

    if (!hasGeolocation() || !navigator.permissions?.query) return
    let live = true
    navigator.permissions
      .query({ name: 'geolocation' as PermissionName })
      .then((permission) => {
        if (!live) return
        if (permission.state === 'granted') {
          // Allowed before, so reading the position shows no prompt.
          setState((s) => (s.location ? s : { location: null, status: 'asking' }))
          locate()
        } else if (permission.state === 'denied') {
          removeKeys([CACHE_KEY])
          setState({ location: null, status: 'denied' })
        }
        // 'prompt': reading the position now would ask, so wait for request().
      })
      .catch(() => {
        /* no answer: wait for request(), as for 'prompt' */
      })
    return () => {
      live = false
    }
  }, [locate])

  const request = useCallback(() => {
    if (!hasGeolocation()) return
    setState((s) => ({ ...s, status: 'asking' }))
    locate()
  }, [locate])

  return { ...state, request }
}
