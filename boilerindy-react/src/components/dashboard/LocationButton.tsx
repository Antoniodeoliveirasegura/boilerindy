import Icon from '../Icons'
import type { LocationStatus } from '../../hooks/useUserLocation'

// What the line beside the button says in each state of useUserLocation.
const MESSAGES: Record<Exclude<LocationStatus, 'unsupported'>, string> = {
  idle: 'See times to your nearest stop.',
  asking: 'Finding your location…',
  located: 'Showing times to your nearest stop.',
  denied: 'Location is off. Allow it for this site in your browser settings, then try again.',
  failed: 'Could not find your location.',
}

/**
 * The Live shuttles card's location control (issue #527): the dashboard asks
 * for the browser's location only when the student presses this, never on
 * load. One button serves every state, so keyboard focus stays on it while the
 * state changes, and the line beside it is a live region that says what
 * happened. While a request is in flight the button is aria-disabled rather
 * than disabled, which would drop its focus.
 */
export default function LocationButton({ status, onRequest }: { status: LocationStatus; onRequest: () => void }) {
  if (status === 'unsupported') return null
  const asking = status === 'asking'
  const label =
    status === 'denied' || status === 'failed' ? 'Try again' : status === 'located' ? 'Update location' : 'Use my location'
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 pt-3 border-t border-[var(--color-border)]">
      <button
        type="button"
        onClick={asking ? undefined : onRequest}
        aria-disabled={asking || undefined}
        className="btn btn-secondary btn-sm shrink-0 aria-disabled:opacity-50 aria-disabled:cursor-wait"
      >
        <Icon name="locateMe" size={14} />
        {label}
      </button>
      <p role="status" className="min-w-[12rem] flex-1 text-[12.5px] text-[var(--color-txt-2)]">
        {MESSAGES[status]}
      </p>
    </div>
  )
}
