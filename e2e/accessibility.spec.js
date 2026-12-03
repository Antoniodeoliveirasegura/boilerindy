import AxeBuilder from '@axe-core/playwright'
import { test, expect } from './fixtures/mock-backend.js'

// Issue #529. axe-core over the public pages and the signed-in dashboard, so a
// control without a name, a field without a label or an unreadable colour pair
// fails CI instead of waiting for the next manual review. Only serious and
// critical violations fail, so the spec started green and works as a ratchet:
// a moderate finding is reported in the failure message of a serious one, not
// on its own.

const BLOCKING = new Set(['serious', 'critical'])

/** The serious and critical violations on the current page, or in the part `include` selects, one line each. */
async function blockingViolations(page, include) {
  const builder = new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
  const { violations } = await (include ? builder.include(include) : builder).analyze()
  return violations
    .filter((v) => BLOCKING.has(v.impact ?? ''))
    .map((v) => `${v.impact} ${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(' ')).join(', ')})`)
}

const PUBLIC_PAGES = ['/', '/login', '/login?tab=signup', '/privacy', '/terms', '/support', '/delete-account', '/advertise', '/install']

test.describe('Accessibility (axe)', () => {
  // axe checks the page as it settles. Rows and page blocks fade in as they rise
  // (index.css, motion-rise), and text caught mid-fade read as low contrast: the
  // dashboard failed on .alerts-label and a bus row once in release #541's CI.
  // Reduce Motion shows every block at full opacity straight away.
  test.use({ reducedMotion: 'reduce' })

  for (const path of PUBLIC_PAGES) {
    test(`${path} has no serious or critical violations`, async ({ page }) => {
      await page.goto(path)
      await expect(page.locator('main').first()).toBeVisible()
      expect(await blockingViolations(page)).toEqual([])
    })
  }

  test('the signed-in dashboard has no serious or critical violations', async ({ page, mockApi }) => {
    mockApi.login()
    await page.goto('/dashboard')
    await expect(page.getByRole('button', { name: 'Customize' })).toBeVisible()
    expect(await blockingViolations(page)).toEqual([])
  })

  // Issue #527: the Live shuttles card's location button and its status line,
  // before the press and after a denial. The test above seeds no buses, so its
  // card shows neither.
  test('the Live shuttles location button has no serious or critical violations', async ({ page, mockApi }) => {
    await page.addInitScript(() => {
      Geolocation.prototype.getCurrentPosition = function (_success, error) {
        error?.({ code: 1, message: 'User denied Geolocation' })
      }
    })
    mockApi.login()
    mockApi.seedTransit({
      routes: [{ RouteID: 31, Description: 'Route 1 - Crimson', MapLineColor: '#990000' }],
      stops: [{ RouteID: 31, RouteStopID: 1001, Latitude: 39.7742, Longitude: -86.1761, Description: 'Campus Center' }],
      vehicles: [{ VehicleID: 501, RouteID: 31, Latitude: 39.7745, Longitude: -86.1756, GroundSpeed: 12, Name: '501' }],
    })
    await page.goto('/dashboard')
    const card = '[data-widget-id="live-shuttles"]'
    const button = page.locator(card).getByRole('button', { name: 'Use my location' })
    await expect(button).toBeVisible()
    expect(await blockingViolations(page, card)).toEqual([])

    await button.click()
    await expect(page.locator(card).getByRole('button', { name: 'Try again' })).toBeVisible()
    expect(await blockingViolations(page, card)).toEqual([])
  })

  // The emailed-code step of a two-step sign-in, as it opens and after a wrong code.
  test('the sign-in code step has no serious or critical violations', async ({ page, mockApi }) => {
    mockApi.logout()
    mockApi.requireLoginCode()
    await page.goto('/login')
    await page.getByLabel('Email address').fill('student@purdue.edu')
    await page.getByLabel('Password', { exact: true }).fill('correct-horse-battery')
    await page.locator('form').getByRole('button', { name: 'Sign in' }).click()
    await expect(page.getByRole('heading', { name: 'Enter the code' })).toBeVisible()
    expect(await blockingViolations(page)).toEqual([])

    await page.keyboard.type('111111')
    await expect(page.getByText('Incorrect code. 4 tries left.')).toBeVisible()
    expect(await blockingViolations(page)).toEqual([])
  })

  // The dialog alone: the page under it is not in the list above yet.
  test('the QR code dialog has no serious or critical violations', async ({ page, mockApi }) => {
    mockApi.logout()
    await page.goto('/free-food')
    await page.getByRole('button', { name: 'Show QR code' }).click()
    await expect(page.getByRole('dialog', { name: 'Free food at campus events, on BoilerIndy' })).toBeVisible()
    expect(await blockingViolations(page, '[data-share-qr-dialog]')).toEqual([])
  })
})
