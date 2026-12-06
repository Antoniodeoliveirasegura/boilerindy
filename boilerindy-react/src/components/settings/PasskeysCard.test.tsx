import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import PasskeysCard from './PasskeysCard'

// Issue #446: Settings adds a passkey, lists the account's passkeys and
// removes one, all through Supabase Auth, and only while VITE_PASSKEYS is on.

type Row = { id: string; friendly_name?: string; created_at: string; last_used_at?: string }

const supa = vi.hoisted(() => ({
  enabled: true,
  rows: [] as Row[],
  register: vi.fn(),
  remove: vi.fn(),
}))

vi.mock('../../context/AuthContext', () => ({ useAuth: () => ({ user: { id: 'u1' } }) }))
vi.mock('../../lib/supabase', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../lib/supabase')>()
  return {
    isPasskeyCancel: real.isPasskeyCancel,
    passkeyErrorMessage: real.passkeyErrorMessage,
    passkeysEnabled: () => supa.enabled,
    listPasskeys: async () => supa.rows,
    registerPasskey: supa.register,
    deletePasskey: supa.remove,
  }
})

function renderCard() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <PasskeysCard />
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  supa.enabled = true
  supa.rows = [
    { id: 'pk-1', friendly_name: 'iCloud Keychain', created_at: '2026-12-01T12:00:00Z', last_used_at: '2026-12-05T12:00:00Z' },
    { id: 'pk-2', created_at: '2026-12-02T12:00:00Z' },
  ]
  supa.register.mockReset().mockImplementation(async () => {
    supa.rows = [...supa.rows, { id: 'pk-3', friendly_name: 'Chrome on Mac', created_at: '2026-12-06T12:00:00Z' }]
    return { id: 'pk-3' }
  })
  supa.remove.mockReset().mockImplementation(async (id: string) => {
    supa.rows = supa.rows.filter((row) => row.id !== id)
  })
})

afterEach(cleanup)

describe('PasskeysCard', () => {
  it('renders nothing while VITE_PASSKEYS is off', () => {
    supa.enabled = false
    const { container } = renderCard()
    expect(container).toBeEmptyDOMElement()
  })

  it('lists the passkeys with when each was added and last used', async () => {
    renderCard()
    const list = await screen.findByRole('list')
    const items = within(list).getAllByRole('listitem')
    expect(items.map((item) => item.textContent)).toEqual([
      expect.stringContaining('iCloud KeychainAdded Dec 1, 2026, last used Dec 5, 2026'),
      expect.stringContaining('PasskeyAdded Dec 2, 2026, never used'),
    ])
  })

  it('adds a passkey and shows it', async () => {
    renderCard()
    await screen.findByRole('list')
    fireEvent.click(screen.getByRole('button', { name: 'Add a passkey' }))
    expect(await screen.findByText('Chrome on Mac')).toBeInTheDocument()
    expect(screen.getByText(/Passkey added/)).toBeInTheDocument()
    expect(supa.register).toHaveBeenCalledTimes(1)
  })

  it('says nothing when the device prompt is closed', async () => {
    supa.register.mockRejectedValue(Object.assign(new Error('closed'), { cause: { name: 'NotAllowedError' } }))
    renderCard()
    await screen.findByRole('list')
    fireEvent.click(screen.getByRole('button', { name: 'Add a passkey' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add a passkey' })).not.toBeDisabled())
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('says when this device already has a passkey for the account', async () => {
    supa.register.mockRejectedValue(Object.assign(new Error('dup'), { code: 'ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED' }))
    renderCard()
    await screen.findByRole('list')
    fireEvent.click(screen.getByRole('button', { name: 'Add a passkey' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('This device already has a passkey for your account.')
  })

  it('removes a passkey after asking', async () => {
    renderCard()
    await screen.findByRole('list')
    fireEvent.click(screen.getByRole('button', { name: 'Remove iCloud Keychain' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }))
    await waitFor(() => expect(screen.queryByText('iCloud Keychain')).toBeNull())
    expect(supa.remove).toHaveBeenCalledWith('pk-1')
  })

  it('asks for a fresh sign-in when this browser has no Supabase session', async () => {
    supa.rows = []
    const missing = Object.assign(new Error('Auth session missing!'), { name: 'AuthSessionMissingError' })
    renderCard()
    expect(await screen.findByText('No passkeys yet.')).toBeInTheDocument()
    supa.register.mockRejectedValue(missing)
    fireEvent.click(screen.getByRole('button', { name: 'Add a passkey' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Sign out and sign in again, then add your passkey.')
  })
})
