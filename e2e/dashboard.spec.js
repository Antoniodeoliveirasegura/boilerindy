import { test, expect, sampleDining } from './fixtures/mock-backend.js'

// Customizable home dashboard (issue #52). Exercises the real Home UI against
// the stateful mock of GET/PUT /api/me/dashboard: a new user gets the default
// layout, and hide / add / reorder edits all survive a full page reload (the
// mock persists the PUT body the same way the DB would).

const widgetOrder = (page) =>
  page.locator('[data-widget-id]').evaluateAll((els) => els.map((el) => el.dataset.widgetId))

test.describe('Dashboard customization', () => {
  test('a new user sees the default widgets', async ({ page, mockApi }) => {
    mockApi.login()
    await page.goto('/dashboard')

    // Quick actions and the schedule card are visible by default.
    await expect(page.getByRole('link', { name: /Campus Map/ })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Customize' })).toBeVisible()

    // calendar-feed ships hidden by default, so it is not in the grid.
    await expect(page.locator('[data-widget-id="calendar-feed"]')).toHaveCount(0)
  })

  test('hiding then re-adding a widget persists across reload', async ({ page, mockApi }) => {
    mockApi.login()
    await page.goto('/dashboard')

    await page.getByRole('button', { name: 'Customize' }).click()
    await expect(page.getByRole('button', { name: 'Done' })).toBeVisible()
    await expect(page.locator('[data-widget-id="dining"]')).toHaveCount(1)

    // Hide the Dining snapshot widget; it leaves the grid and joins the picker.
    await page.getByRole('button', { name: 'Hide Dining snapshot' }).click()
    await expect(page.locator('[data-widget-id="dining"]')).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Dining snapshot' })).toBeVisible()

    // Reload: the saved layout (dining hidden) is reloaded from the server.
    await page.reload()
    await expect(page.getByRole('link', { name: /Campus Map/ })).toBeVisible()
    await expect(page.locator('[data-widget-id="dining"]')).toHaveCount(0)

    // Re-add it from the picker, and confirm it sticks after another reload.
    await page.getByRole('button', { name: 'Customize' }).click()
    await page.getByRole('button', { name: 'Dining snapshot' }).click()
    await expect(page.locator('[data-widget-id="dining"]')).toHaveCount(1)

    await page.reload()
    await expect(page.getByText('Dining Snapshot')).toBeVisible()
  })

  test('reordering a widget persists across reload', async ({ page, mockApi }) => {
    mockApi.login()
    await page.goto('/dashboard')

    await page.getByRole('button', { name: 'Customize' }).click()
    await expect(page.getByRole('button', { name: 'Done' })).toBeVisible()

    const before = await widgetOrder(page)
    expect(before.indexOf('board')).toBeGreaterThan(before.indexOf('dining'))

    // Move the Student board widget up one slot (it swaps with Dining).
    await page.getByRole('button', { name: 'Move Student board up' }).click()
    await expect
      .poll(async () => {
        const order = await widgetOrder(page)
        return order.indexOf('board') < order.indexOf('dining')
      })
      .toBe(true)

    // The new order is restored from the server after a reload.
    await page.reload()
    await page.getByRole('button', { name: 'Customize' }).click()
    await expect(page.getByRole('button', { name: 'Done' })).toBeVisible()
    const after = await widgetOrder(page)
    expect(after.indexOf('board')).toBeLessThan(after.indexOf('dining'))
  })

  test('reset uses a styled in-app dialog and restores defaults', async ({ page, mockApi }) => {
    mockApi.login()
    await page.goto('/dashboard')

    await page.getByRole('button', { name: 'Customize' }).click()
    await expect(page.getByRole('button', { name: 'Done' })).toBeVisible()

    // Hide a default-visible widget so we can prove Reset brings it back.
    await page.getByRole('button', { name: 'Hide Dining snapshot' }).click()
    await expect(page.locator('[data-widget-id="dining"]')).toHaveCount(0)

    // Reset opens the custom dialog (an accessible role=dialog), not window.confirm.
    await page.getByRole('button', { name: 'Reset' }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toBeVisible()
    await expect(dialog.getByText('Reset dashboard?')).toBeVisible()

    // Confirm → dialog closes and defaults are restored (Dining is back).
    await dialog.getByRole('button', { name: 'Reset' }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(page.locator('[data-widget-id="dining"]')).toHaveCount(1)
  })
})

test.describe('Campus news', () => {
  test('the dashboard shows The Circuit\'s headlines, each opening the article on its site (issue #470)', async ({ page, mockApi }) => {
    mockApi.login()
    await page.goto('/dashboard')
    const widget = page.locator('[data-widget-id="campus-news"]')
    const story = widget.getByRole('link', { name: 'A Look Inside The Academic Success Building' })
    await expect(story).toHaveAttribute('href', 'https://circuitpress.org/a-look-inside-the-academic-success-building/')
    await expect(story).toHaveAttribute('target', '_blank')
    await expect(widget).toContainText('News · By Omkar Govil-Nair')
    await expect(widget).toContainText("Purdue Indy's student newspaper")
    await expect(widget.locator('img')).toHaveCount(0)
  })
})

// Issue #221 - a keyboard user's first Tab reaches "Skip to main content", and
// following it moves focus into <main id="main">, past the navbar and rails.
test.describe('Skip link', () => {
  test('the first Tab on the dashboard reaches the skip link and Enter lands in main', async ({ page, mockApi }) => {
    mockApi.login()
    await page.goto('/dashboard')
    await expect(page.getByRole('button', { name: 'Customize' })).toBeVisible()

    await page.keyboard.press('Tab')
    await expect(page.getByRole('link', { name: 'Skip to main content' })).toBeFocused()

    await page.keyboard.press('Enter')
    await expect.poll(() => page.evaluate(() => document.activeElement?.id)).toBe('main')
  })
})

// Issue #251 - the client data cache. The dashboard paints from the last
// persisted snapshot before the network answers, and Home and Transit share
// one cache entry per dataset instead of each fetching their own.
test.describe('Client data cache', () => {
  test('a reload paints the persisted dining snapshot before the delayed response arrives', async ({ page, mockApi }) => {
    mockApi.login()
    mockApi.seedDining({ snapshot: sampleDining() })
    await page.goto('/dashboard')
    const widget = page.locator('[data-widget-id="dining"]')
    await expect(widget.getByText('Silver Star Burger')).toBeVisible()
    // The persister writes on a short throttle; wait for the row to be stored
    // rather than for a fixed time.
    await expect
      .poll(() => page.evaluate(() => (localStorage.getItem('boilerindy-query-cache') || '').includes('Silver Star Burger')))
      .toBe(true)

    // A later page.route runs first; fallback() hands the request on to the
    // fixture's handler once the delay has passed.
    await page.route('**/api/dining*', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 3000))
      await route.fallback()
    })
    await page.reload()
    await expect(widget.getByText('Silver Star Burger')).toBeVisible({ timeout: 2500 })
  })

  test('Home and Transit share the transit cache: one routes request across both pages', async ({ page, mockApi }) => {
    mockApi.login()
    mockApi.seedTransit({
      routes: [{ RouteID: 31, Description: 'Route 1 - Crimson', MapLineColor: '#990000' }],
      stops: [{ RouteID: 31, RouteStopID: 1001, Latitude: 39.7742, Longitude: -86.1761, Description: 'Campus Center' }],
      vehicles: [{ VehicleID: 501, RouteID: 31, Latitude: 39.7745, Longitude: -86.1756, GroundSpeed: 12, Name: '501' }],
    })
    const routeRequests = []
    page.on('request', (request) => {
      if (request.url().includes('/api/transit/routes')) routeRequests.push(request.url())
    })

    await page.goto('/dashboard')
    await expect(page.getByText('Live shuttles')).toBeVisible()
    await expect.poll(() => routeRequests.length).toBe(1)

    await page.locator('a[href="/transit"]').first().click()
    await expect(page.getByRole('heading', { name: 'Campus Transit' })).toBeVisible()
    await page.waitForLoadState('networkidle')
    expect(routeRequests).toHaveLength(1)
  })

  // Issue #549: when TransLoc names the bus in a row, the row gives TransLoc's
  // own minutes to the student's stop instead of counting stops from the bus.
  // The clock is a Wednesday noon, in Gray's hours: on Saturday and Sunday from
  // 9 AM to 8 PM Home moves a bus reporting Gray (19) to its schedule peer,
  // Orange (34), whose stops are not seeded here, so the row had no stop.
  test("a bus row gives TransLoc's minutes to the student's stop", async ({ page, context, mockApi }) => {
    const now = new Date('2026-09-09T12:00:00-04:00')
    await page.clock.setFixedTime(now)
    await context.grantPermissions(['geolocation'])
    await context.setGeolocation({ latitude: 39.7739, longitude: -86.1853 })
    mockApi.login()
    mockApi.seedTransit({
      routes: [{ RouteID: 19, Description: 'Route 2 - Gray Estimated Times', MapLineColor: '#83786F' }],
      stops: [
        { RouteID: 19, RouteStopID: 214, Latitude: 39.7742940502, Longitude: -86.1701836822, Description: 'Michigan and Blackford' },
        { RouteID: 19, RouteStopID: 243, Latitude: 39.773819, Longitude: -86.185254, Description: 'Riverwalk Apartments' },
      ],
      vehicles: [{ VehicleID: 12, RouteID: 19, Latitude: 39.77443, Longitude: -86.17625, GroundSpeed: 23, Heading: 93, Name: '9384' }],
    })
    const gray = { routeId: 19, routeNum: '2', routeName: 'Gray', color: '#83786F' }
    const place = { key: 'riverwalk-apartments', name: 'Riverwalk Apartments', lat: 39.773819, lon: -86.185254, routes: [gray] }
    await page.route('**/api/transit/places', (route) => route.fulfill({ json: { places: [place] } }))
    const asked = []
    await page.route(
      (url) => url.pathname === '/api/transit/arrivals',
      (route) => {
        asked.push(new URL(route.request().url()).searchParams.get('stop'))
        return route.fulfill({
          json: {
            place: { key: place.key, name: place.name, routes: [gray] },
            fetchedAt: now.toISOString(),
            arrivals: [{ ...gray, at: new Date(now.getTime() + 10 * 60_000).toISOString(), source: 'transloc', vehicleId: 12 }],
          },
        })
      },
    )

    await page.goto('/dashboard')
    await expect(page.getByText('10 min to your stop (Riverwalk Apartments)')).toBeVisible()
    expect(asked[0]).toBe('riverwalk-apartments')
  })

  // Issue #549: with no TransLoc time for the bus, the row counts stops and
  // gives no minutes. The two-minutes-a-stop guess it used to add ("~2 min")
  // went after #549's shadow week measured it against when the buses came.
  test('a bus row without a TransLoc time counts stops and gives no minutes', async ({ page, context, mockApi }) => {
    const now = new Date('2026-09-09T12:00:00-04:00')
    await page.clock.setFixedTime(now)
    await context.grantPermissions(['geolocation'])
    await context.setGeolocation({ latitude: 39.7739, longitude: -86.1853 })
    mockApi.login()
    mockApi.seedTransit({
      routes: [{ RouteID: 19, Description: 'Route 2 - Gray Estimated Times', MapLineColor: '#83786F' }],
      stops: [
        { RouteID: 19, RouteStopID: 214, Latitude: 39.7742940502, Longitude: -86.1701836822, Description: 'Michigan and Blackford' },
        { RouteID: 19, RouteStopID: 243, Latitude: 39.773819, Longitude: -86.185254, Description: 'Riverwalk Apartments' },
      ],
      // Standing at Michigan and Blackford, one stop before the student's.
      vehicles: [{ VehicleID: 12, RouteID: 19, Latitude: 39.7742940502, Longitude: -86.1701836822, GroundSpeed: 0, Heading: 0, Name: '9384' }],
    })
    const gray = { routeId: 19, routeNum: '2', routeName: 'Gray', color: '#83786F' }
    const place = { key: 'riverwalk-apartments', name: 'Riverwalk Apartments', lat: 39.773819, lon: -86.185254, routes: [gray] }
    await page.route('**/api/transit/places', (route) => route.fulfill({ json: { places: [place] } }))
    await page.route(
      (url) => url.pathname === '/api/transit/arrivals',
      (route) =>
        route.fulfill({ json: { place: { key: place.key, name: place.name, routes: [gray] }, fetchedAt: now.toISOString(), arrivals: [] } }),
    )

    await page.goto('/dashboard')
    await expect(page.getByText('1 stop from you (Riverwalk Apartments)', { exact: true })).toBeVisible()
    await expect(page.getByText(/~\d+ min/)).toHaveCount(0)
  })
})

// Issue #527: the dashboard asked for the browser's location on its first
// load, and again after every sign-out. Only the Live shuttles card's button
// asks now. Each test counts the page's calls to getCurrentPosition, the call
// that shows the browser's prompt.
test.describe('Location', () => {
  const crimson = {
    routes: [{ RouteID: 31, Description: 'Route 1 - Crimson', MapLineColor: '#990000' }],
    stops: [{ RouteID: 31, RouteStopID: 1001, Latitude: 39.7742, Longitude: -86.1761, Description: 'Campus Center' }],
    vehicles: [{ VehicleID: 501, RouteID: 31, Latitude: 39.7745, Longitude: -86.1756, GroundSpeed: 12, Name: '501' }],
  }
  const asks = (page) => page.evaluate(() => window.__locationAsks)

  test('the dashboard does not ask on load, and the Live shuttles button does', async ({ page, context, mockApi }) => {
    await page.addInitScript(() => {
      const read = Geolocation.prototype.getCurrentPosition
      window.__locationAsks = 0
      Geolocation.prototype.getCurrentPosition = function (...args) {
        window.__locationAsks += 1
        return read.apply(this, args)
      }
    })
    mockApi.login()
    mockApi.seedTransit(crimson)
    await page.goto('/dashboard')
    const card = page.locator('[data-widget-id="live-shuttles"]')
    const button = card.getByRole('button', { name: 'Use my location' })
    await expect(button).toBeVisible()
    await page.waitForLoadState('networkidle')
    expect(await asks(page)).toBe(0)

    // Allow location as the student would in the browser's prompt, then press.
    await context.grantPermissions(['geolocation'])
    await context.setGeolocation({ latitude: 39.7739, longitude: -86.1853 })
    await button.click()
    await expect(card.getByText('ETA to you')).toBeVisible()
    await expect(card.getByRole('button', { name: 'Update location' })).toBeVisible()
    expect(await asks(page)).toBe(1)
  })

  test('a blocked request says location is off and offers to try again', async ({ page, mockApi }) => {
    // Every read fails the way it does once the student blocks location.
    await page.addInitScript(() => {
      window.__locationAsks = 0
      Geolocation.prototype.getCurrentPosition = function (_success, error) {
        window.__locationAsks += 1
        error?.({ code: 1, message: 'User denied Geolocation' })
      }
    })
    mockApi.login()
    mockApi.seedTransit(crimson)
    await page.goto('/dashboard')
    const card = page.locator('[data-widget-id="live-shuttles"]')
    await card.getByRole('button', { name: 'Use my location' }).click()
    await expect(card.getByRole('status')).toHaveText(
      'Location is off. Allow it for this site in your browser settings, then try again.',
    )
    await expect(card.getByRole('button', { name: 'Try again' })).toBeVisible()
    expect(await asks(page)).toBe(1)
  })
})
