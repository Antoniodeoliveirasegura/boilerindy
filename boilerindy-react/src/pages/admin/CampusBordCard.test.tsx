import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import CampusBordCard from './CampusBordCard'
import { getAdminCampusBord, readAdminCampusBord } from '../../lib/adminApi'
import type { CampusBordStatus } from '../../lib/adminApi'

// Campus Bord's one read a day on the admin overview: the card shows the
// server's status and asks it to read; the server decides whether a read may
// run. Times are on the campus clock; Testing Library's matching makes ICU's
// narrow space before AM a plain one.

const { confirm } = vi.hoisted(() => ({ confirm: vi.fn() }))
vi.mock('../../hooks/useConfirm', () => ({ useConfirm: () => ({ confirm, confirmDialog: null }) }))
vi.mock('../../lib/adminApi', () => ({ getAdminCampusBord: vi.fn(), readAdminCampusBord: vi.fn() }))

const TOO_EARLY = "Campus Bord approves the day's events by 11:00, so its read opens at 11:15 in Indianapolis."
const READ_TODAY = 'Campus Bord was already read today. It is read once a day.'
const TOMORROW = '2026-12-06T16:15:00.000Z'

// Saturday 2026-12-05 before 11:15 in Indianapolis, with the daily timer on.
function status(overrides: Partial<CampusBordStatus> = {}): CampusBordStatus {
  return {
    enabled: true,
    scheduled: true,
    readAt: '11:15',
    nextReadAt: '2026-12-05T16:15:00.000Z',
    readTodayAt: null,
    lastRead: null,
    canRead: false,
    blocked: TOO_EARLY,
    ...overrides,
  }
}
const readAt = (at: string) => status({ nextReadAt: TOMORROW, readTodayAt: at, lastRead: { at, ok: true, listings: 7, merged: 6, rows: 1, error: null }, blocked: READ_TODAY })

afterEach(cleanup)
beforeEach(() => {
  confirm.mockReset().mockResolvedValue(true)
  vi.mocked(getAdminCampusBord).mockReset()
  vi.mocked(readAdminCampusBord).mockReset()
})

it('before 11:15 says the day is not read yet and when the read is, with Read now off and the reason', async () => {
  vi.mocked(getAdminCampusBord).mockResolvedValue(status())
  render(<CampusBordCard />)
  expect(await screen.findByText('Not read yet today.')).toBeInTheDocument()
  expect(screen.getByText('Next read: Sat, Dec 5, 11:15 AM.')).toBeInTheDocument()
  const button = screen.getByRole('button', { name: 'Read now' })
  expect(button).toBeDisabled()
  expect(button).toHaveAccessibleDescription(TOO_EARLY)
})

it("after the day's read shows what it found and that the next is tomorrow", async () => {
  vi.mocked(getAdminCampusBord).mockResolvedValue(readAt('2026-12-05T16:15:02.000Z'))
  render(<CampusBordCard />)
  expect(await screen.findByText('Read today at 11:15 AM: 7 events, 1 shown via Campus Bord, 6 we already list.')).toBeInTheDocument()
  expect(screen.getByText('Next read: Sun, Dec 6, 11:15 AM.')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Read now' })).toHaveAccessibleDescription(READ_TODAY)
})

it('after a failed read says why, and Read now, once confirmed, reads and shows the answer', async () => {
  vi.mocked(getAdminCampusBord).mockResolvedValue(
    status({
      nextReadAt: TOMORROW,
      lastRead: { at: '2026-12-05T16:15:01.000Z', ok: false, listings: 0, merged: 0, rows: 0, error: 'responded 502: Bad Gateway' },
      canRead: true,
      blocked: null,
    }),
  )
  vi.mocked(readAdminCampusBord).mockResolvedValue(readAt('2026-12-05T18:00:00.000Z'))
  render(<CampusBordCard />)
  expect(await screen.findByText('The last read, Sat, Dec 5, 11:15 AM, failed: responded 502: Bad Gateway')).toBeInTheDocument()
  const button = screen.getByRole('button', { name: 'Read now' })
  expect(button).toBeEnabled()
  expect(button).not.toHaveAttribute('aria-describedby')
  fireEvent.click(button)
  expect(await screen.findByText('Read today at 1:00 PM: 7 events, 1 shown via Campus Bord, 6 we already list.')).toBeInTheDocument()
  expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'Read Campus Bord now?', confirmLabel: 'Read now' }))
  expect(readAdminCampusBord).toHaveBeenCalledTimes(1)
  expect(screen.getByRole('button', { name: 'Read now' })).toBeDisabled()
})

it("reads nothing when the admin cancels, and on a refusal shows the server's reason and its fresh status", async () => {
  vi.mocked(getAdminCampusBord).mockResolvedValue(status({ nextReadAt: TOMORROW, canRead: true, blocked: null }))
  render(<CampusBordCard />)
  const button = await screen.findByRole('button', { name: 'Read now' })
  confirm.mockResolvedValueOnce(false)
  fireEvent.click(button)
  await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1))
  expect(readAdminCampusBord).not.toHaveBeenCalled()

  // Another admin read it meanwhile: the server refuses, and the card catches up.
  vi.mocked(readAdminCampusBord).mockRejectedValueOnce(new Error(READ_TODAY))
  vi.mocked(getAdminCampusBord).mockResolvedValue(status({ nextReadAt: TOMORROW, readTodayAt: '2026-12-05T17:00:00.000Z', blocked: READ_TODAY }))
  fireEvent.click(button)
  expect(await screen.findByRole('alert')).toHaveTextContent(READ_TODAY)
  expect(await screen.findByText('Read today at 12:00 PM.')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Read now' })).toBeDisabled()
})

it('says when the switch is off, and when no timer reads it so an admin must', async () => {
  const off = 'Campus Bord is switched off on the server (CAMPUS_EVENTS_CAMPUS_BORD).'
  vi.mocked(getAdminCampusBord).mockResolvedValueOnce(status({ enabled: false, scheduled: false, nextReadAt: null, blocked: off }))
  render(<CampusBordCard />)
  expect(await screen.findByRole('button', { name: 'Read now' })).toHaveAccessibleDescription(off)
  expect(screen.queryByText(/Next read/)).not.toBeInTheDocument()
  expect(screen.queryByText(/No daily timer/)).not.toBeInTheDocument()
  cleanup()

  vi.mocked(getAdminCampusBord).mockResolvedValueOnce(status({ scheduled: false, nextReadAt: null, canRead: true, blocked: null }))
  render(<CampusBordCard />)
  expect(await screen.findByText('No daily timer runs on this server (SCHEDULED_JOBS_IN_PROCESS), so read it by hand.')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Read now' })).toBeEnabled()
})

it('a status the server cannot give is an error, not a card that reads as unread', async () => {
  vi.mocked(getAdminCampusBord).mockRejectedValueOnce(new Error("Could not check Campus Bord's read. Please try again."))
  render(<CampusBordCard />)
  expect(await screen.findByRole('alert')).toHaveTextContent("Could not check Campus Bord's read. Please try again.")
  expect(screen.queryByRole('button', { name: 'Read now' })).not.toBeInTheDocument()
  expect(screen.queryByText('Not read yet today.')).not.toBeInTheDocument()
})
