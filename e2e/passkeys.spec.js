import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { test, expect } from './fixtures/mock-backend.js'

// Passkey sign-in on the website (issue #446, docs/passkeys.md). Chromium's
// virtual authenticator runs the real WebAuthn ceremony; the mock answers
// Supabase Auth's passkey routes. The suite's build has VITE_PASSKEYS on.

async function virtualAuthenticator(page) {
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('WebAuthn.enable')
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  })
  return { cdp, authenticatorId }
}

test.describe('Passkeys', () => {
  test('a passkey signs in with no email, password or emailed code', async ({ page, mockApi }) => {
    mockApi.logout()
    mockApi.requireLoginCode()
    // A passkey this device already holds for the account.
    const { cdp, authenticatorId } = await virtualAuthenticator(page)
    const credentialId = randomBytes(16)
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    await cdp.send('WebAuthn.addCredential', {
      authenticatorId,
      credential: {
        credentialId: credentialId.toString('base64'),
        isResidentCredential: true,
        rpId: 'localhost',
        privateKey: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
        userHandle: Buffer.from(mockApi.state.user.id).toString('base64'),
        signCount: 0,
      },
    })
    mockApi.enablePasskeys({ credentialIds: [credentialId.toString('base64url')] })

    await page.goto('/login')
    await page.getByRole('button', { name: 'Sign in with a passkey' }).click()
    await expect(page).toHaveURL(/\/dashboard$/)
    await expect(page.getByRole('heading', { level: 1, name: 'Enter the code' })).toHaveCount(0)
    expect(mockApi.state.authBodies.map((b) => b.path)).toContain('/api/auth/supabase-sync')
    expect(mockApi.state.passkeys[0].last_used_at).toBeTruthy()
  })

  test('Create account offers no passkey: one is added to an account that exists', async ({ page, mockApi }) => {
    mockApi.logout()
    await page.goto('/login?tab=signup')
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Sign in with a passkey' })).toHaveCount(0)
  })

  test('Settings adds a passkey, lists it and removes it', async ({ page, mockApi }) => {
    // A Google sign-in, so this browser holds a Supabase session to add it with.
    mockApi.enableGoogleSignIn()
    mockApi.enablePasskeys()
    await virtualAuthenticator(page)
    await page.goto('/login')
    await page.getByRole('button', { name: 'Continue with Google' }).click()
    await expect(page).toHaveURL(/\/(dashboard|setup)$/)

    await page.goto('/settings')
    const card = page.getByTestId('passkeys-card')
    await expect(card.getByText('No passkeys yet.')).toBeVisible()
    await card.getByRole('button', { name: 'Add a passkey' }).click()
    await expect(card.getByText('Chrome on this computer')).toBeVisible()
    await expect(card.getByRole('status')).toContainText('Passkey added.')
    expect(mockApi.state.passkeys).toHaveLength(1)

    await card.getByRole('button', { name: 'Remove Chrome on this computer' }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Remove' }).click()
    await expect(card.getByText('No passkeys yet.')).toBeVisible()
    expect(mockApi.state.passkeys).toHaveLength(0)
  })
})
