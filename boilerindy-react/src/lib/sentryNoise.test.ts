import { describe, expect, test } from 'vitest'
import mainSource from '../main.tsx?raw'
import { isForeignNetworkRejection, type SentryEventLike } from './sentryNoise'

// Sentry BOILERINDY-REACT-7 (2026-11-29): an unhandled "TypeError: Load failed"
// with no stack, from a request the site never made. The event as it reached
// Sentry, trimmed to the fields the filter reads.
const UNHANDLED = { type: 'auto.browser.global_handlers.onunhandledrejection', handled: false }

function rejection(exception: Record<string, unknown> = {}): SentryEventLike {
  return { exception: { values: [{ type: 'TypeError', value: 'Load failed', mechanism: UNHANDLED, ...exception }] } }
}

describe('isForeignNetworkRejection', () => {
  test('drops REACT-7: an unhandled bare "Load failed" with no stack', () => {
    expect(isForeignNetworkRejection(rejection())).toBe(true)
    // The SDK may leave an empty stacktrace rather than none at all.
    expect(isForeignNetworkRejection(rejection({ stacktrace: { frames: [] } }))).toBe(true)
  })

  test.each(['Failed to fetch', 'NetworkError when attempting to fetch resource.'])(
    'drops the same shape from Chromium and Firefox: %s',
    (value) => {
      expect(isForeignNetworkRejection(rejection({ value }))).toBe(true)
    },
  )

  test('drops it under the older mechanism name too', () => {
    expect(isForeignNetworkRejection(rejection({ mechanism: { type: 'onunhandledrejection', handled: false } }))).toBe(true)
  })

  test("keeps a failed request of the site's own: the wrapper added the host", () => {
    expect(isForeignNetworkRejection(rejection({ value: 'Load failed (www.boilerindy.app)' }))).toBe(false)
    expect(isForeignNetworkRejection(rejection({ value: 'Failed to fetch (www.boilerindy.app)' }))).toBe(false)
  })

  test('keeps one with a stack, which the wrapper fills in for a fetch call of the site', () => {
    const frames = [{ filename: 'https://www.boilerindy.app/assets/index-abc123.js', function: 'loadMenus', lineno: 1, colno: 42 }]
    expect(isForeignNetworkRejection(rejection({ stacktrace: { frames } }))).toBe(false)
  })

  test('keeps a handled capture, such as an early rejection drained from the buffer', () => {
    expect(isForeignNetworkRejection(rejection({ mechanism: { type: 'generic', handled: true } }))).toBe(false)
    expect(isForeignNetworkRejection(rejection({ mechanism: undefined }))).toBe(false)
  })

  test('keeps a window error, which is not a rejection', () => {
    expect(isForeignNetworkRejection(rejection({ mechanism: { type: 'auto.browser.global_handlers.onerror', handled: false } }))).toBe(false)
  })

  test('keeps any other error', () => {
    expect(isForeignNetworkRejection(rejection({ value: "undefined is not an object (evaluating 'menu.items')" }))).toBe(false)
    expect(isForeignNetworkRejection(rejection({ type: 'Error' }))).toBe(false)
    expect(isForeignNetworkRejection(rejection({ type: 'AuthRetryableFetchError' }))).toBe(false)
  })

  test('keeps a chain of two exceptions', () => {
    const [first] = rejection().exception?.values ?? []
    expect(isForeignNetworkRejection({ exception: { values: [first, first] } })).toBe(false)
  })

  test('keeps an event with no exception', () => {
    expect(isForeignNetworkRejection({})).toBe(false)
    expect(isForeignNetworkRejection({ exception: { values: [] } })).toBe(false)
    expect(isForeignNetworkRejection(null)).toBe(false)
  })
})

test('main.tsx runs the filter ahead of the scrubber in beforeSend', () => {
  expect(mainSource).toMatch(/beforeSend: \(event\) => \(isForeignNetworkRejection\(event\) \? null : scrubSentryEvent\(event\)\),/)
})
