// Failed requests that are not the site's own (Sentry BOILERINDY-REACT-7).
//
// Sentry wraps window.fetch when it boots (main.tsx), and every request the
// site makes from then on goes through the wrapper, the Supabase client's
// included: supabase-js looks fetch up on each call. When a request fails, the
// wrapper appends the host to the browser's message ("Load failed
// (www.boilerindy.app)", "Failed to fetch (...)", Firefox's "NetworkError when
// attempting to fetch resource. (...)") and gives a stackless error the stack
// of the fetch call (@sentry/core, instrument/fetch.js). So a failed request of
// the site's that nothing catches still arrives in full and says where it came
// from.
//
// REACT-7 (2026-11-29) was the bare message: an unhandled "TypeError: Load
// failed" with no stack, on /dining in Opera GX on an iPhone, while every
// request in its breadcrumbs had answered. Something outside the site's code
// made that request, such as a script the browser puts into the page, and
// nothing in the event says what. isForeignNetworkRejection picks out exactly
// that shape and main.tsx drops it before sending; the SDK still reports the
// discard (a before_send client report, on the project's Stats page). Anything
// else is sent as before: a stack, the host suffix, a handled capture, a window
// error, another message, or a second exception in the chain. Chrome gives a
// failed fetch the stack of its caller even outside the wrapper, so a foreign
// request there still arrives, pointing at what made it; the stackless shape is
// WebKit's, which every iPhone browser uses.
//
// What this could also drop of the site's own is a failure the wrapper never
// saw: a request that started before Sentry booted, or a response body that
// broke off while it was read. Every request and read in the site catches its
// failure, and such an event would not say which one it was either.

/** The messages the fetch wrapper extends with the host: WebKit, Chromium, Firefox. */
const BARE_NETWORK_MESSAGES = new Set(['Load failed', 'Failed to fetch', 'NetworkError when attempting to fetch resource.'])

type ExceptionLike = {
  type?: string
  value?: string
  mechanism?: { type?: string; handled?: boolean }
  stacktrace?: { frames?: readonly unknown[] }
}

/** The part of a Sentry event the filter reads. */
export type SentryEventLike = { exception?: { values?: readonly ExceptionLike[] } }

/**
 * True for an unhandled promise rejection whose only exception is a bare
 * network TypeError with no stack: a failed request that never went through
 * the site's wrapped fetch.
 */
export function isForeignNetworkRejection(event: SentryEventLike | null | undefined): boolean {
  const values = event?.exception?.values
  if (!values || values.length !== 1) return false
  const [exception] = values
  const mechanism = exception.mechanism
  return (
    exception.type === 'TypeError' &&
    BARE_NETWORK_MESSAGES.has(exception.value ?? '') &&
    mechanism !== undefined &&
    mechanism.handled === false &&
    (mechanism.type ?? '').endsWith('onunhandledrejection') &&
    !exception.stacktrace?.frames?.length
  )
}
