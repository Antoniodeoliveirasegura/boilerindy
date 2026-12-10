import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import Privacy from './Privacy'

// Issue #56 - the privacy "Back" link must be context-aware so users who arrive
// from signup or Settings are returned to where they came from, not the Landing page.
// The pure routing logic is unit-tested in ../lib/privacyNav.test.js; this verifies
// the rendered link wires that target through to an href.

const mocks = vi.hoisted(() => ({ useAuth: vi.fn() }))

vi.mock('../context/AuthContext', () => ({ useAuth: mocks.useAuth }))

afterEach(cleanup)

beforeEach(() => {
  mocks.useAuth.mockReset()
  mocks.useAuth.mockReturnValue({ user: null, loading: false })
})

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]} useTransitions={false}>
      <Privacy />
    </MemoryRouter>,
  )
}

describe('Privacy back link', () => {
  test('points to the signup tab when from=signup', () => {
    renderAt('/privacy?from=signup')
    expect(screen.getByRole('link', { name: /back to sign up/i })).toHaveAttribute('href', '/login?tab=signup')
  })

  test('points to Settings when from=settings', () => {
    renderAt('/privacy?from=settings')
    expect(screen.getByRole('link', { name: /back to settings/i })).toHaveAttribute('href', '/settings')
  })

  test('points to Landing on a direct visit', () => {
    renderAt('/privacy')
    expect(screen.getByRole('link', { name: /back to boilerindy/i })).toHaveAttribute('href', '/')
  })

  // The app footer's Privacy link carries no `from`, and "/" is the signed-out
  // marketing page, so a signed-in student goes back to the dashboard.
  test('points a signed-in student with no origin to the dashboard', () => {
    mocks.useAuth.mockReturnValue({ user: { id: 'u1' }, loading: false })
    renderAt('/privacy')
    expect(screen.getByRole('link', { name: /back to boilerindy/i })).toHaveAttribute('href', '/dashboard')
  })
})

// Issue #30 - the campus events ingest can send public event listings to
// TypeSafe's Jev, so TypeSafe is named among the service providers, with what
// it receives.
describe('Privacy service providers', () => {
  test('name TypeSafe and say that nothing about the student goes to it', () => {
    renderAt('/privacy')
    const providers = screen.getByText(/We rely on a few service providers/)
    expect(providers.textContent).toMatch(/TypeSafe \(which\s+reads the public campus event listings/)
    expect(providers.textContent).toMatch(/nothing about you is sent to it/)
  })
})

// Issue #446 - Supabase keeps a passkey's public key and its details, and
// nothing biometric leaves the device.
describe('Privacy passkeys', () => {
  test('say what Supabase stores for a passkey and that biometrics stay on the device', () => {
    renderAt('/privacy')
    const account = screen.getByText(/When you create an account we store your email/).textContent || ''
    expect(account).toMatch(/If you add a passkey,\s+Supabase stores its public key and ID, a name for it/)
    expect(account).toMatch(/fingerprint, face and device PIN never leave your device/)
  })
})

// Issue #16 - following a club stores the clubs with the account, so the
// policy says where they are kept and that deleting the account deletes them.
describe('Privacy followed clubs', () => {
  test('say the clubs a student follows are stored with the account and deleted with it', () => {
    renderAt('/privacy')
    expect(screen.getByRole('heading', { name: 'Clubs you follow' })).toBeInTheDocument()
    const body = screen.getByText(/The clubs you follow on the Clubs page/).textContent || ''
    expect(body).toMatch(/are stored with your account/)
    expect(body).toMatch(/they are deleted with your account/)
  })
})

// Issue #193 - Contact points at the public deletion page the Play Data Safety
// form links to.
describe('Privacy contact', () => {
  test('links to the delete account page', () => {
    renderAt('/privacy')
    expect(screen.getByRole('link', { name: 'How to delete your account' })).toHaveAttribute('href', '/delete-account')
  })

  // Settings -> Privacy -> Delete account used to drop the origin, so the
  // second page offered "Back to BoilerIndy" instead of "Back to Settings".
  test('passes the origin on to the delete account page and the footer links', () => {
    renderAt('/privacy?from=settings')
    expect(screen.getByRole('link', { name: 'How to delete your account' })).toHaveAttribute(
      'href',
      '/delete-account?from=settings',
    )
    expect(screen.getByRole('link', { name: 'Terms' })).toHaveAttribute('href', '/terms?from=settings')
    expect(screen.getByRole('link', { name: 'Support' })).toHaveAttribute('href', '/support?from=settings')
  })
})

// Issue #221 - the page renders outside AppLayout and PublicLayout, so it
// carries its own skip link, as the first stop, and main landmark.
describe('Privacy skip link', () => {
  test('the first link skips to the main landmark', () => {
    renderAt('/privacy')
    expect(screen.getAllByRole('link')[0]).toHaveAccessibleName('Skip to main content')
    expect(screen.getAllByRole('link')[0]).toHaveAttribute('href', '#main')
    expect(screen.getByRole('main')).toHaveAttribute('id', 'main')
    expect(screen.getByRole('main')).toHaveAttribute('tabindex', '-1')
  })
})

// Issue #365 - only email and Google sign-in are enabled, so the policy must
// not list providers the app does not offer.
describe('Privacy sign-in providers', () => {
  test('names Google and no provider the app does not offer', () => {
    const { container } = renderAt('/privacy')
    const text = container.textContent || ''
    expect(text).toMatch(/a sign-in provider such as Google/)
    expect(text).not.toMatch(/Apple, GitHub|GitHub, or Discord|Google\/Apple/)
  })
})

// Issue #367 - every page was titled just "BoilerIndy". A page now renders its
// own <title>, which React 19 places ahead of index.html's static one and
// removes when the page unmounts, so the static title comes back.
describe('Privacy title', () => {
  test('titles the tab ahead of the static title and gives it back on unmount', () => {
    const fallback = document.createElement('title')
    fallback.textContent = 'BoilerIndy - campus app for Purdue Indianapolis students'
    document.head.appendChild(fallback)
    try {
      const { unmount } = renderAt('/privacy')
      expect(document.title).toBe('Privacy policy - BoilerIndy')
      unmount()
      expect(document.title).toBe('BoilerIndy - campus app for Purdue Indianapolis students')
    } finally {
      fallback.remove()
    }
  })
})

// The sign-up source (docs/analytics.md): a tagged link's ?ref= is kept in the
// tab and saved with an account created there, so the policy says what is
// kept, where, for how long, and that it is not a tracker.
describe('Privacy sign-up links', () => {
  test('say what the tag is, where it is kept and when it is saved', () => {
    renderAt('/privacy')
    expect(screen.getByRole('heading', { name: 'Sign-up links' })).toBeInTheDocument()
    const body = screen.getByText(/share links that end in a short tag/).textContent || ''
    expect(body).toMatch(/\?ref=flyer-a/)
    expect(body).toMatch(/this browser tab keeps the tag until you close the tab/)
    expect(body).toMatch(/we save the tag with your new account, once/)
    expect(body).toMatch(/signing in to an account you already\s+have saves nothing/)
    expect(body).toMatch(/It is not a cookie/)
    expect(body).toMatch(/never shared or used for advertising/)
    expect(body).toMatch(/deleted with your account/)
  })
})

// Issue #526 - the policy named one cookie and six providers while the app set
// two cookies, mailed sign-in codes through Resend, ran on Render and Expo and
// loaded map tiles from Esri, and it had none of the sections the app stores
// look for.
describe('Privacy against what the app does (issue #526)', () => {
  const body = (heading: string) => {
    const section = screen.getByRole('heading', { name: heading }).closest('section') as HTMLElement
    return section.textContent || ''
  }

  test('has a section for each part the app stores look for', () => {
    renderAt('/privacy')
    for (const heading of [
      'Push notifications',
      'The BoilerIndy app',
      'Cookies and storage on your device',
      'How long we keep data',
      'Security',
      'Children',
      'Your choices',
      'Changes to this policy',
    ]) {
      expect(screen.getByRole('heading', { name: heading })).toBeInTheDocument()
    }
  })

  test('names every service provider and what Resend sends', () => {
    renderAt('/privacy')
    const providers = body('Who we share data with')
    for (const name of ['Supabase', 'Render', 'Vercel', 'Groq', 'Sentry', 'Resend', 'Cloudflare', 'Expo', 'TypeSafe', 'Esri']) {
      expect(providers).toContain(name)
    }
    expect(providers).toMatch(/the one-time sign-in code, the code that verifies a Purdue email/)
    expect(providers).toMatch(/protect your data at least as well as this policy does/)
  })

  test('lists both cookies by name', () => {
    renderAt('/privacy')
    const cookies = body('Cookies and storage on your device')
    expect(cookies).toMatch(/two cookies/)
    expect(cookies).toContain('pih.sid')
    expect(cookies).toContain('pih.td')
  })

  test('states the minimum age and how to get a child account deleted', () => {
    renderAt('/privacy')
    const children = body('Children')
    expect(children).toMatch(/13 or\s+older/)
    expect(children).toContain('privacy@boilerindy.app')
  })

  test('says the app asks iOS for an age range only where the law requires it, and keeps nothing', () => {
    renderAt('/privacy')
    const children = body('Children')
    expect(children).toMatch(/where the law requires it, the app asks iOS for the age range/)
    expect(children).toMatch(/does not open for someone under 13/)
    expect(children).toMatch(/we do not store it or send it to our servers/)
  })

  test('says who runs BoilerIndy and that one policy covers the website and the app', () => {
    renderAt('/privacy')
    const who = body('Who we are')
    expect(who).toMatch(/independent student project based in Indianapolis, Indiana/)
    expect(who).toMatch(/the website at\s+boilerindy.app and the BoilerIndy app for iPhone and Android/)
  })
})

// Issue #504 - new marketplace photos wait for an admin before other students
// see them, so the policy says a person looks at them first.
describe('Privacy marketplace photos', () => {
  test('say an admin reviews listing photos before other students see them', () => {
    renderAt('/privacy')
    const body = screen.getByText(/Content you create/).textContent || ''
    expect(body).toMatch(/Photos you add to a\s+marketplace listing are reviewed by an admin before other students see them\./)
  })
})

// Report alerts (docs/moderation.md, src/reportAlerts.mjs) - each new report
// emails the moderators through Resend, so the policy's Resend line names that
// mail and says it never names who reported the content or who wrote it.
describe('Privacy report alerts (Resend)', () => {
  test('the Resend line names the moderator alert and says it never names who reported it', () => {
    renderAt('/privacy')
    const section = screen.getByRole('heading', { name: 'Who we share data with' }).closest('section') as HTMLElement
    const providers = (section.textContent || '').replace(/\s+/g, ' ')
    expect(providers).toContain('Resend (email delivery: the one-time sign-in code, the code that verifies a Purdue email, advertiser account mail, and the alert our moderators get when something is reported')
    expect(providers).toContain("which holds the kind of content, the reason and the reporter's note, never who reported it or who wrote it)")
  })
})

// Reports and blocking (docs/moderation.md, "What the Privacy page says") - the
// policy says what a report and a block store, who reads a report, and how long
// each is kept. The database facts it states are pinned by
// test/reportsPrivacy.test.mjs.
describe('Privacy reports and blocking', () => {
  const text = (heading: string) => {
    const section = screen.getByRole('heading', { name: heading }).closest('section') as HTMLElement
    return (section.textContent || '').replace(/\s+/g, ' ')
  }

  test('sits after Things you post, and How long we keep data points to it', () => {
    renderAt('/privacy')
    const headings = screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)
    expect(headings.indexOf('Reports and blocking')).toBe(headings.indexOf('Things you post') + 1)
    expect(text('How long we keep data')).toContain('How long we keep reports and blocks is described under Reports and blocking.')
  })

  test('says what a report stores and that only administrators read it', () => {
    renderAt('/privacy')
    const reports = text('Reports and blocking')
    expect(reports).toContain(
      'we store what you reported, the reason you picked, your note if you wrote one (up to 500 characters), the time, and the account that filed the report.',
    )
    expect(reports).toContain('Only BoilerIndy administrators can read reports.')
    expect(reports).toContain('with the name on the account that filed it')
    expect(reports).toContain(
      'sends an email to our abuse inbox that holds only the kind of content, the reason and your note, never who filed it or who wrote the content.',
    )
  })

  test('says the person reported is never told who filed the report', () => {
    renderAt('/privacy')
    expect(text('Reports and blocking')).toContain('We never tell the person you reported who filed the report.')
  })

  test('says how long a report is kept and what else deletes it, and when a block goes', () => {
    renderAt('/privacy')
    const reports = text('Reports and blocking')
    expect(reports).toContain(
      'A report stays in the queue until an administrator marks it resolved or dismissed, and is deleted 12 months after that, so we can see how often something was reported.',
    )
    expect(reports).toContain(
      'It is also deleted with the account that filed it, and removing the content it was about does not delete it.',
    )
    expect(reports).toContain(
      "If you block a student, we store the block with your account so the two of you stop seeing each other's posts and matches. We do not tell them, and the block is deleted when you unblock them or when either account is deleted.",
    )
  })
})

// boilerindy-app PR #170 - the app sends Expo's EAS Observe its launch and
// screen timings, device state and crash reports, so the policy says what goes,
// that the account never does, that the analytics switch does not stop it, and
// how long Expo keeps it.
describe('Privacy app performance data (EAS Observe)', () => {
  const body = (heading: string) => {
    const section = screen.getByRole('heading', { name: heading }).closest('section') as HTMLElement
    return section.textContent || ''
  }

  test('say what EAS Observe receives, never with the account, and that the analytics switch does not stop it', () => {
    renderAt('/privacy')
    const app = body('The BoilerIndy app')
    expect(app).toMatch(/EAS Observe also receives, with that same id and never your account/)
    expect(app).toMatch(/how long the\s+app takes to start and to open each screen/)
    expect(app).toMatch(/reports of crashes/)
    expect(app).toMatch(/Turning off usage analytics does not stop it\./)
  })

  test('name Expo for performance and crash reports, and say Expo deletes them after 90 days', () => {
    renderAt('/privacy')
    expect(body('Who we share data with')).toMatch(/Expo \(app updates, push delivery, and app performance and crash reports/)
    expect(body('How long we keep data')).toMatch(/Expo deletes the app's\s+performance data and crash reports after 90 days/)
  })
})

// boilerindy-app #157 - the app's optional Face ID lock asks the phone, which
// answers only whether it matched, so the policy names it beside the photo and
// says no face or fingerprint data reaches BoilerIndy.
describe('Privacy app lock (Face ID)', () => {
  test('name the lock as something the app asks for, and say the phone keeps the face or fingerprint', () => {
    renderAt('/privacy')
    const section = screen.getByRole('heading', { name: 'The BoilerIndy app' }).closest('section') as HTMLElement
    const app = section.textContent || ''
    expect(app).toMatch(/It asks for two things the website does\s+not, each only when you use it/)
    expect(app).toMatch(/Face ID, Touch ID or your fingerprint if you turn\s+on Unlock with Face ID in Profile/)
    expect(app).toMatch(/no face or fingerprint data reaches us or leaves the phone/)
  })
})
