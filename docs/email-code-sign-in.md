# Emailed code sign-in

A 6-digit code emailed to any address signs a student in, or makes the account
for a new address, with no password (issue #638). The iOS app made it its main
way in (`Antoniodeoliveirasegura/boilerindy-app#303`), so the website offers it
too: an account made by code in the app has no password, and without this it
could only sign in here with a passkey or through Forgot password.

## How it works

- `/login`, both tabs: **Email me a code instead** under the password form.
  It needs only the email (and on Create account, the name, sent as
  `full_name` for a new account). `sendEmailCode` in
  `boilerindy-react/src/lib/supabase.ts` calls Supabase's `signInWithOtp` with
  `shouldCreateUser: true`.
- The page's code step takes the code, as it does for the two-step sign-in, but
  `verifyEmailCode` checks it with Supabase's `verifyOtp` (type `email`)
  instead of `/api/auth/sign-in/verify`, and there is no "Trust this device"
  box. The browser then holds a Supabase session, and `establishSession()`
  turns it into the backend session through `POST /api/auth/supabase-sync`, as
  a passkey or Google sign-in does.
- The API needs nothing new. supabase-sync makes the `users` row for a new
  address, and a code sign-in (its `amr` method is `otp`) already counts as both
  steps in `src/twoFactor.mjs`, so `LOGIN_TWO_FACTOR_SYNC_GATE` never asks it for
  a second code.

## Supabase settings (owner, in the dashboard)

| Setting | Where | Why |
|---|---|---|
| `{{ .Token }}` in the **Magic Link** and **Confirm signup** templates | Authentication, Emails, Templates | Supabase sends Magic Link to an address with an account and Confirm signup to a new one. Without the token the email carries only a link, and the code step has nothing to type |
| Custom SMTP, such as Resend | Authentication, Emails, SMTP Settings | The built-in sender allows only a few emails an hour for the whole project |
| Email OTP Length **6**, and keep it there | Authentication, Sign In / Providers, Email | Every BoilerIndy code is six digits: the website's code step and the app both take exactly six. Any other length turns every emailed code away, as it did on 2026-12-11 when it was 8 |

The same settings serve the app and the website, since both ask Supabase for
the code.
