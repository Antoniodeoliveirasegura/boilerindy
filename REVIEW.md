# Review rules

What a reviewer (Claude Code Review, `/code-review`) flags in this repository
and what it skips. The conventions themselves live in `CLAUDE.md`; this file
names only the mistakes worth a comment, and points there for the reason.

Tag each finding with one severity:

- **Important**: a bug or a broken rule that this PR adds or makes worse.
- **Nit**: minor, the PR can merge without it.
- **Pre-existing**: a real problem on lines this PR does not change. Say it in
  one line and leave it out of the verdict.

## Always flag (Important)

- **A `public` `Cache-Control` on a user-specific response.** Only the
  session-free reads registered ahead of `app.use(session(...))` may be
  cached at the edge; a response that depends on the signed-in user, or sits
  behind the session middleware, carries `private` or `no-store`. See the edge
  cache under "Landed recently" in `CLAUDE.md`.
- **A preview page that calls `authRequest`, `/api/me/*` or `/api/assistant`
  before `useAuth()` has settled with a user.** The 401 redirects a signed-out
  visitor to `/login`. Preview pages are listed in
  `boilerindy-react/src/lib/publicPreview.ts`; see "Route guards" in
  `CLAUDE.md`.
- **An edit to an existing `db/*.sql` file.** Applied migrations are never
  changed in place: a schema change is a new file plus its entry in the README
  "Database setup" order.
- **A limiter or route the docs guards cannot see.** `test/rateLimitDocs.test.mjs`
  and `test/apiRoutesDoc.test.mjs` read the code as text: they see a route
  only when its path is a single-quoted literal right after `router.<verb>(`,
  and a limiter only when its variable sits on that same line. Flag a limiter
  attached any other way (`router.use`, a wrapper, a later line) or a route
  registered any other way, and check both have their rows in
  `docs/RATE_LIMITS.md` and `docs/api-routes.md`.
- **Per-user browser state that leaks between accounts.** A localStorage or
  query-cache key without the user id, a save that runs with no user, or state
  that survives sign-out. See "Per-user browser state" in `CLAUDE.md`.

## Skip

- Anything CI already fails on: em and en dashes, AI-credit trailers and
  footers, lint errors, type errors, a stale `docs/api-routes.md`, a
  `.env.example` out of step with its test. CI reports those itself.
- Generated files: `docs/api-routes.md`, the `.html` files in
  `docs/supabase-email-templates/`, both `pnpm-lock.yaml` files. Review the source that generates them instead.
- React Compiler advisory warnings: they stay warnings by design.
- Style preferences `CLAUDE.md` and the README do not state.
