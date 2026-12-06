# Passkeys

Passkey sign-in on the website (issue #446) and in the iOS app
(`Antoniodeoliveirasegura/boilerindy-app#158`) share one relying party ID,
`boilerindy.app`, so a passkey made on one works on the other. This page
covers the website's passkey sign-in and the two switches it sits behind, the
Supabase settings, how to turn it on and off, and the association file the
iOS app needs with the Vercel setting it depends on.

## Status: live since 2026-12-06, behind two switches

Supabase Auth runs the WebAuthn ceremony and stores the passkeys. Checked on
2026-12-06, it still calls them experimental: the guide says "Passkey support
is experimental. The API may change without notice", the changelog's only
entries are "Passkeys for Supabase Auth (Beta)" (2026-05-28) and the June
developer update, and nothing through 2026-12-01 says they left beta. So the
feature sits behind two switches, and students see nothing of it while they
are off. Both were turned on in production on 2026-12-06 (#446):

| Switch | Where | What it does |
|---|---|---|
| `VITE_PASSKEYS` | Vercel, Production (a build-time variable, so it needs a redeploy) | Shows "Sign in with a passkey" on `/login` and the Passkeys card in Settings. Only `on`, `1` or `true` turn it on, and only in a browser with WebAuthn |
| `PASSKEY_SIGN_IN` | Render | `POST /api/auth/supabase-sync` treats a passkey token (its `amr` method is `passkey`) as both steps, like Google, so `LOGIN_TWO_FACTOR_SYNC_GATE` never asks it for an emailed code |

With `VITE_PASSKEYS` on and `PASSKEY_SIGN_IN` off, a passkey sign-in still
works while the sync gate is off; once the gate is on, the API refuses it and
the sign-in page says to use email or Google. Turn both on together.

The client needs no opt-in. Supabase's docs still show
`auth: { experimental: { passkey: true } }` in `createClient`, but
supabase-js 2.119 (the version here) marks that flag deprecated and ignored:
passkeys are on in the client by default.

## What a student sees

- **Settings > Passkeys**: Add a passkey (the browser's or the phone's own
  prompt), the list of the account's passkeys with when each was added and
  last used, and Remove (asks first). It reads and writes Supabase Auth
  directly with the browser's Supabase session, which every sign-in on the
  website leaves (the password one in the background, Google's through the
  callback). Without one, the card says to sign out and in again.
- **Sign in**: "Sign in with a passkey" under Continue with Google, on the
  Sign in tab only (a passkey is added to an account that already exists).
  The browser offers the passkeys it holds for `boilerindy.app`, so no email
  is typed. Supabase hands the browser a session and `establishSession()`
  posts `/api/auth/supabase-sync`, as Google sign-in does. Closing the prompt
  shows no error.
- Passkeys are additive. The password, Google and the reset email keep
  working, and a lost device means signing in another way and adding a new
  passkey.
- The Privacy page says Supabase keeps the passkey's public key and ID, a
  name for it and when it was added and last used, and nothing biometric
  leaves the device.

The code: `boilerindy-react/src/lib/supabase.ts` (the helpers and
`passkeysEnabled()`), `pages/Login.tsx`, `components/settings/PasskeysCard.tsx`,
the `['me', userId, 'passkeys']` query in `lib/queries/userData.ts`, and
`tokenNeedsSignInCode` in `src/twoFactor.mjs`. Supabase Auth writes the
`passkey` method in `internal/models/factor.go` (`PasskeyLogin`) and issues
the session with it in `internal/api/passkey_authentication.go`. Tests:
`test/twoFactor.test.mjs`, `test/routes/auth.test.mjs` (the sync gate),
`PasskeysCard.test.tsx`, `Login.test.tsx`, `lib/supabase.test.ts`, and
`e2e/passkeys.spec.js`, which runs the real WebAuthn ceremony on Chromium's
virtual authenticator against a mock of Supabase's passkey routes (the e2e
build has `VITE_PASSKEYS` on).

## Turning it on (owner)

Wait for Supabase to take passkeys out of beta, or accept that the API may
change under a live feature. Then, in this order:

1. Supabase > Authentication > Passkeys: turn on "Enable Passkey
   authentication", and set
   - Relying Party Display Name: `BoilerIndy`;
   - Relying Party ID: `boilerindy.app` (no scheme or path; changing it
     later makes every existing passkey unusable);
   - Relying Party Origins: `https://www.boilerindy.app,https://boilerindy.app`
     (comma-separated). The website signs from www; the iOS app's passkey
     sheet reports the apex as its origin, so without it every passkey
     sign-in and registration in the app fails. Both set 2026-12-06.
2. Render: `PASSKEY_SIGN_IN=on`, then let the service restart.
3. Vercel > `boilerindy` > Settings > Environment Variables, Production:
   `VITE_PASSKEYS=on`, then redeploy production (it is read at build time).
   This step needs the website release that carries the passkey code on
   `main`.
4. Check: in Settings, add a passkey; sign out; on `/login`, "Sign in with a
   passkey" lands in the app with no emailed code.

Local development cannot use RP ID `boilerindy.app` (a browser only uses a
passkey on that domain or its subdomains), so a local passkey test needs a
Supabase project of its own with RP ID `localhost` and origin
`http://localhost:5173`. The e2e suite needs none of that.

To turn it off: `VITE_PASSKEYS=off` and a redeploy hides it; `PASSKEY_SIGN_IN=off`
makes the sync gate ask passkey sign-ins for a code again. The passkeys stay in
Supabase and work again when it is turned back on.

## The association file for the iOS app

iOS links the app to the relying party through its Associated Domains
entitlement, `webcredentials:boilerindy.app`. Apple then fetches
`https://boilerindy.app/.well-known/apple-app-site-association` and accepts
it only as JSON answered directly, with no redirect.

- The file is `boilerindy-react/public/.well-known/apple-app-site-association`.
  It lists `F6YQPGAYCS.com.boilerindy.app` (the Apple Team ID from the app
  repo's `app.json` and `eas.json`, then the bundle ID) under
  `webcredentials`. A new Team ID or bundle ID means a new line here.
- `boilerindy-react/vercel.json` gives it `Content-Type: application/json`;
  Vercel serves a file with no extension as something else.
- The apex has to answer that path itself. Vercel's domain settings send all
  of `boilerindy.app` to `www.boilerindy.app` with a 308 (checked
  2026-12-06), which Apple does not follow. `vercel.json` holds a redirect to
  replace it: every apex path except `/.well-known/` gets the same 308 to
  www, so the apex serves the association file and `security.txt`, and
  nothing else changes for a visitor.
- `test/appleAppSiteAssociation.test.mjs` pins the file, its content type
  and which paths the apex redirect leaves out.

Android is on hold, so there is no `assetlinks.json`. It would need the Play
app-signing key's SHA-256 and the same `/.well-known/` exception, which
already covers it.

### The Vercel setting (owner)

The `vercel.json` redirect only takes effect once the domain-level redirect is
off, and production has to carry this change first, or the apex serves the
whole site for a while:

1. Release this change to `main`, so production has the file and the new
   redirect.
2. Vercel > project `boilerindy` > Settings > Domains > `boilerindy.app` >
   Edit: change "Redirect to `www.boilerindy.app`" to no redirect (connected
   to Production), and save.
3. Check:

   ```bash
   curl -sI https://boilerindy.app/.well-known/apple-app-site-association
   ```

   answers `200` with `content-type: application/json`, and

   ```bash
   curl -sI https://boilerindy.app/dining
   ```

   still answers `308` with `location: https://www.boilerindy.app/dining`.

To undo, put the domain redirect back in the same screen; the file then
answers 308 again and iOS passkeys stop working until it is removed.
