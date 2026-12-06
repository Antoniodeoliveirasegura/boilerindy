# Passkeys

Passkey sign-in on the website (issue #446) and in the iOS app
(`Antoniodeoliveirasegura/boilerindy-app#158`) share one relying party ID,
`boilerindy.app`, so a passkey made on one works on the other. This page
records the association file the iOS app needs and the Vercel setting it
depends on.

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
