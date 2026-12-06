import { useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import Icon from '../Icons'
import StatusBanner from '../StatusBanner'
import { useConfirm } from '../../hooks/useConfirm'
import { useMyPasskeys, useUserId, userKeys } from '../../lib/queries/userData'
import {
  deletePasskey,
  isPasskeyCancel,
  passkeyErrorMessage,
  passkeysEnabled,
  registerPasskey,
  type Passkey,
} from '../../lib/supabase'

// Passkeys card on Settings (issue #446, docs/passkeys.md): add a passkey,
// see the ones on the account, remove one. Passkeys sit on top of the other
// ways in: the password, Google and the reset email all keep working. Hidden
// unless the build sets VITE_PASSKEYS and the browser has WebAuthn.

const dateOf = (iso?: string) =>
  iso ? new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : null

function detailOf(passkey: Passkey) {
  const added = dateOf(passkey.created_at)
  const used = dateOf(passkey.last_used_at)
  return [added && `Added ${added}`, used ? `last used ${used}` : 'never used'].filter(Boolean).join(', ')
}

export default function PasskeysCard() {
  const enabled = passkeysEnabled()
  const queryClient = useQueryClient()
  const userId = useUserId()
  const passkeys = useMyPasskeys({ enabled })
  const { confirm, confirmDialog } = useConfirm()
  const [busy, setBusy] = useState<'add' | string | null>(null)
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')

  if (!enabled) return null

  const refresh = () => queryClient.invalidateQueries({ queryKey: userKeys.passkeys(userId ?? '') })

  async function add() {
    setBusy('add')
    setError('')
    setStatus('')
    try {
      await registerPasskey()
      setStatus('Passkey added. Next time, choose "Sign in with a passkey".')
      await refresh()
    } catch (err) {
      if (!isPasskeyCancel(err)) setError(passkeyErrorMessage(err, 'Could not add a passkey. Please try again.'))
    } finally {
      setBusy(null)
    }
  }

  async function remove(passkey: Passkey) {
    const ok = await confirm({
      title: 'Remove this passkey?',
      message: 'It stops signing you in here. Remove it from your device or password manager too.',
      confirmLabel: 'Remove',
      tone: 'danger',
    })
    if (!ok) return
    setBusy(passkey.id)
    setError('')
    setStatus('')
    try {
      await deletePasskey(passkey.id)
      setStatus('Passkey removed.')
      await refresh()
    } catch (err) {
      setError(passkeyErrorMessage(err, 'Could not remove the passkey. Please try again.'))
    } finally {
      setBusy(null)
    }
  }

  const rows = passkeys.data

  return (
    <section className="card card-pad r-ink" data-testid="passkeys-card">
      <header className="card-head">
        <span aria-hidden="true" className="route-badge">
          <Icon name="lock" />
        </span>
        <div>
          <h2 className="card-title">Passkeys</h2>
        </div>
      </header>
      <p className="mb-4 text-[14px] leading-relaxed text-[var(--color-txt-1)]">
        Sign in with Face ID, Touch ID, Windows Hello or your phone instead of your password and the emailed
        code. Your password and Google sign-in keep working.
      </p>
      {status ? (
        <StatusBanner tone="success" className="mb-3">
          {status}
        </StatusBanner>
      ) : null}
      {error ? (
        <StatusBanner tone="error" className="mb-3">
          {error}
        </StatusBanner>
      ) : null}
      {rows ? (
        rows.length === 0 ? (
          <p className="mb-4 text-[14px] text-[var(--color-txt-3)]">No passkeys yet.</p>
        ) : (
          <ul className="-mt-1 mb-3 divide-y divide-[var(--color-border)]">
            {rows.map((passkey) => {
              const name = passkey.friendly_name || 'Passkey'
              return (
                <li key={passkey.id} className="flex min-h-14 items-center justify-between gap-3 py-2">
                  <span className="min-w-0">
                    <span className="block truncate font-display text-[15px] font-bold text-[var(--color-txt-0)]">
                      {name}
                    </span>
                    <span className="block text-[13px] text-[var(--color-txt-2)]">{detailOf(passkey)}</span>
                  </span>
                  <button
                    type="button"
                    onClick={() => void remove(passkey)}
                    disabled={busy !== null}
                    aria-label={`Remove ${name}`}
                    className="btn btn-secondary btn-sm shrink-0"
                  >
                    {busy === passkey.id ? 'Removing…' : 'Remove'}
                  </button>
                </li>
              )
            })}
          </ul>
        )
      ) : passkeys.isError ? (
        <StatusBanner tone="error" className="mb-3">
          {passkeyErrorMessage(passkeys.error, 'Could not load your passkeys. Please try again later.')}
        </StatusBanner>
      ) : (
        <p className="mb-4 text-[14px] text-[var(--color-txt-3)]">Loading…</p>
      )}
      <button type="button" onClick={() => void add()} disabled={busy !== null} className="btn btn-secondary">
        <Icon name="plus" size={14} />
        {busy === 'add' ? 'Waiting for your device…' : 'Add a passkey'}
      </button>
      {confirmDialog}
    </section>
  )
}
