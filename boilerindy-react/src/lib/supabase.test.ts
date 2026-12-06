import { afterEach, describe, expect, test, vi } from 'vitest'
import { isPasskeyCancel, passkeysEnabled } from './supabase'

// Passkeys (issue #446) stay off until the build sets VITE_PASSKEYS, and need
// a browser with WebAuthn (jsdom has none).

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('passkeysEnabled', () => {
  test('is off without VITE_PASSKEYS, or with a value that is not on, 1 or true', () => {
    vi.stubGlobal('PublicKeyCredential', function PublicKeyCredential() {})
    for (const value of ['', 'off', 'yes', '0']) {
      vi.stubEnv('VITE_PASSKEYS', value)
      expect(passkeysEnabled()).toBe(false)
    }
  })

  test('is on with on, 1 or true, only where the browser has WebAuthn', () => {
    for (const value of ['on', '1', 'TRUE ']) {
      vi.stubEnv('VITE_PASSKEYS', value)
      expect(passkeysEnabled()).toBe(false)
      vi.stubGlobal('PublicKeyCredential', function PublicKeyCredential() {})
      expect(passkeysEnabled()).toBe(true)
      vi.unstubAllGlobals()
    }
  })
})

test('isPasskeyCancel is true for a closed or timed-out prompt only', () => {
  const wrapped = (name: string) => Object.assign(new Error('webauthn'), { cause: { name } })
  expect(isPasskeyCancel(wrapped('NotAllowedError'))).toBe(true)
  expect(isPasskeyCancel(wrapped('AbortError'))).toBe(true)
  expect(isPasskeyCancel(wrapped('InvalidStateError'))).toBe(false)
  expect(isPasskeyCancel(new Error('network'))).toBe(false)
  expect(isPasskeyCancel(null)).toBe(false)
})
