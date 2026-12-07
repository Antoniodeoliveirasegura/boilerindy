import { test, expect, EMAIL_CODE } from './fixtures/mock-backend.js'

// Sign in or up with a code emailed to any address, with no password (issue
// #638, docs/email-code-sign-in.md). The mock answers Supabase Auth's /otp and
// /verify, and supabase-sync signs the address in.

test.describe('Emailed code', () => {
  test('Create account by code makes the account with the name typed, and asks no second code', async ({ page, mockApi }) => {
    mockApi.logout()
    mockApi.requireLoginCode()
    mockApi.enableEmailCode()

    await page.goto('/login?tab=signup')
    await page.getByLabel('Full name').fill('Sam Student')
    await page.getByLabel('Email address').fill('sam@icloud.com')
    await page.getByRole('button', { name: 'Email me a code instead' }).click()

    await expect(page.getByRole('heading', { level: 1, name: 'Enter the code' })).toBeVisible()
    await expect(page.getByText('Sent to sam@icloud.com')).toBeVisible()
    await expect(page.getByRole('checkbox', { name: /Trust this device/ })).toHaveCount(0)
    expect(mockApi.state.emailCodeSends).toEqual([expect.objectContaining({ email: 'sam@icloud.com', data: { full_name: 'Sam Student' } })])

    await page.getByLabel('Verification code').fill(EMAIL_CODE)
    await expect(page).toHaveURL(/\/(setup|dashboard)$/)
    expect(mockApi.state.authBodies.map((b) => b.path)).toContain('/api/auth/supabase-sync')
    expect(mockApi.state.authBodies.map((b) => b.path)).not.toContain('/api/auth/sign-in/verify')
    expect(mockApi.state.user.email).toBe('sam@icloud.com')
  })

  test('a wrong code says so and keeps the student on the code step', async ({ page, mockApi }) => {
    mockApi.logout()
    mockApi.enableEmailCode()

    await page.goto('/login')
    await page.getByLabel('Email address').fill('student@gmail.com')
    await page.getByRole('button', { name: 'Email me a code instead' }).click()
    await page.getByLabel('Verification code').fill('000000')

    await expect(page.getByText('That code is wrong or has expired. Check it, or send a new one.')).toBeVisible()
    await expect(page.getByRole('heading', { level: 1, name: 'Enter the code' })).toBeVisible()
    await page.getByRole('button', { name: 'Send a new code' }).click()
    await expect(page.getByText('A new code is on the way.')).toBeVisible()
    expect(mockApi.state.emailCodeSends).toHaveLength(2)
  })
})
