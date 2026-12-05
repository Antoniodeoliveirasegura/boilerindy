import { useEffect, useState } from 'react'
import { getAdminCampusBord, readAdminCampusBord } from '../../lib/adminApi'
import type { CampusBordStatus } from '../../lib/adminApi'
import { AlertBanner } from './adminShared'
import Icon from '../../components/Icons'
import { useConfirm } from '../../hooks/useConfirm'

// Campus Bord's one read a day, its owner's terms: the server reads it at 11:15
// in Indianapolis, after Campus Bord approves the day's events, and Read now
// catches up a day whose read was missed or failed. The server decides whether
// a read may run (src/routes/campusEvents.mjs); this card shows why not.

const CAMPUS_TIME_ZONE = 'America/Indiana/Indianapolis'
const timeOf = (iso: string) => new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: CAMPUS_TIME_ZONE })
const dayAndTimeOf = (iso: string) =>
  new Date(iso).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: CAMPUS_TIME_ZONE })
const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

function todayLine({ readTodayAt, lastRead }: CampusBordStatus) {
  if (!readTodayAt) return 'Not read yet today.'
  // The counts only while the server still holds that read: a restart forgets them.
  const found = lastRead?.ok && lastRead.at === readTodayAt ? `: ${count(lastRead.listings, 'event')}, ${lastRead.rows} shown via Campus Bord, ${lastRead.merged} we already list` : ''
  return `Read today at ${timeOf(readTodayAt)}${found}.`
}

export default function CampusBordCard() {
  const { confirm, confirmDialog } = useConfirm()
  const [status, setStatus] = useState<CampusBordStatus | null>(null)
  const [error, setError] = useState('')
  const [reading, setReading] = useState(false)

  useEffect(() => {
    let active = true
    getAdminCampusBord()
      .then((next) => {
        if (active) setStatus(next)
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : "Could not check Campus Bord's read.")
      })
    return () => {
      active = false
    }
  }, [])

  async function handleRead() {
    if (!(await confirm({ title: 'Read Campus Bord now?', message: "This counts as today's one read: Campus Bord asked us to read it once a day.", confirmLabel: 'Read now' }))) return
    setReading(true)
    setError('')
    try {
      setStatus(await readAdminCampusBord())
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not read Campus Bord.')
      // A refusal can mean the day moved on, another admin's read say: show the server's view.
      getAdminCampusBord().then(setStatus, () => {})
    } finally {
      setReading(false)
    }
  }

  const failed = status?.lastRead && !status.lastRead.ok ? status.lastRead : null
  return (
    <section className="card card-pad r-ink">
      {confirmDialog}
      <header className="card-head">
        <span className="route-badge">
          <Icon name="calendar" size={18} />
        </span>
        <div>
          <h2 className="card-title">Campus Bord</h2>
        </div>
      </header>
      <p className="text-[13.5px] leading-relaxed text-[var(--color-txt-2)] mb-4">
        Read once a day at 11:15 AM in Indianapolis, after Campus Bord approves the day&apos;s events. Read now catches up a day whose read was missed or failed.
      </p>
      <AlertBanner message={error} onDismiss={() => setError('')} />
      {!status ? (
        !error && <p className="text-[13.5px] text-[var(--color-txt-2)]">Checking Campus Bord&apos;s read…</p>
      ) : (
        <>
          <ul className="text-[13.5px] leading-snug text-[var(--color-txt-2)] mb-4 space-y-1.5">
            <li>{todayLine(status)}</li>
            {failed && <li>{`The last read, ${dayAndTimeOf(failed.at)}, failed: ${failed.error}`}</li>}
            {status.nextReadAt && <li>{`Next read: ${dayAndTimeOf(status.nextReadAt)}.`}</li>}
            {status.enabled && !status.scheduled && <li>No daily timer runs on this server (SCHEDULED_JOBS_IN_PROCESS), so read it by hand.</li>}
          </ul>
          <button
            type="button"
            onClick={handleRead}
            disabled={!status.canRead || reading}
            aria-describedby={status.blocked ? 'campus-bord-blocked' : undefined}
            className="btn btn-secondary min-h-[44px]"
          >
            {reading ? 'Reading…' : 'Read now'}
          </button>
          {status.blocked && (
            <p id="campus-bord-blocked" className="text-[12.5px] leading-snug text-[var(--color-txt-2)] mt-2">
              {status.blocked}
            </p>
          )}
        </>
      )}
    </section>
  )
}
