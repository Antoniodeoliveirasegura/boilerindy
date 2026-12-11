import { createClient, type PasskeyListItem } from '@supabase/supabase-js'

// Supabase browser client + OAuth/password helpers. Migrated to TypeScript (issue #20).

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY

if (!supabaseUrl || !supabaseAnonKey) {
  console.warn('Supabase credentials not configured. Social login will not work.')
}

export const supabase = createClient(
  supabaseUrl || 'https://placeholder.supabase.co',
  supabaseAnonKey || 'placeholder-key',
  {
    auth: {
      autoRefreshToken: true,
      persistSession: true,
      detectSessionInUrl: true,
      flowType: 'pkce',
    },
  },
)

const redirectTo = () => `${window.location.origin}/auth/callback`

// loginHint names the Google account to use, so Google picks it instead of
// offering every account signed in to the browser (Confirm with Google).
export const signInWithGoogle = async ({ loginHint }: { loginHint?: string } = {}) => {
  const { data, error } = await supabase.auth.signInWithOAuth({
    provider: 'google',
    options: {
      redirectTo: redirectTo(),
      queryParams: { access_type: 'offline', prompt: 'consent', ...(loginHint ? { login_hint: loginHint } : {}) },
    },
  })
  if (error) throw error
  return data
}

export const signInWithApple = async () => {
  const { data, error } = await supabase.auth.signInWithOAuth({
    provider: 'apple',
    options: { redirectTo: redirectTo() },
  })
  if (error) throw error
  return data
}

export const signInWithGithub = async () => {
  const { data, error } = await supabase.auth.signInWithOAuth({
    provider: 'github',
    options: { redirectTo: redirectTo() },
  })
  if (error) throw error
  return data
}

export const signInWithDiscord = async () => {
  const { data, error } = await supabase.auth.signInWithOAuth({
    provider: 'discord',
    options: { redirectTo: redirectTo() },
  })
  if (error) throw error
  return data
}

// Sends the Supabase recovery email; the link signs the user into a recovery
// session on /reset-password (see ResetPassword.jsx). Succeeds quietly for
// unknown emails so account existence is never revealed.
export const sendPasswordResetEmail = async (email: string) => {
  const { error } = await supabase.auth.resetPasswordForEmail(email, {
    redirectTo: `${window.location.origin}/reset-password`,
  })
  if (error) throw error
}

// Requires an active (recovery or regular) Supabase session.
export const updateUserPassword = async (newPassword: string) => {
  const { data, error } = await supabase.auth.updateUser({ password: newPassword })
  if (error) throw error
  return data
}

export const signInWithEmail = async (email: string, password: string) => {
  const { data, error } = await supabase.auth.signInWithPassword({ email, password })
  if (error) throw error
  return data
}

// ── Emailed code (issue #638, docs/email-code-sign-in.md) ────────────────────
// The app's way in: a 6 to 10 digit code to any address, which signs in or makes the
// account. Supabase sends it, so its Magic Link and Confirm signup templates
// must carry {{ .Token }}. A name is kept only for a new account.

export const sendEmailCode = async (email: string, fullName?: string) => {
  const { error } = await supabase.auth.signInWithOtp({
    email,
    options: { shouldCreateUser: true, emailRedirectTo: redirectTo(), ...(fullName ? { data: { full_name: fullName } } : {}) },
  })
  if (error) throw error
}

export const verifyEmailCode = async (email: string, token: string) => {
  const { data, error } = await supabase.auth.verifyOtp({ email, token, type: 'email' })
  if (error) throw error
  return data
}

// ── Passkeys (issue #446, docs/passkeys.md) ──────────────────────────────────
// Supabase Auth runs the WebAuthn ceremony. Its docs still call passkeys
// experimental, so the UI stays off unless the build sets VITE_PASSKEYS. The
// client needs no opt-in: supabase-js 2.119 ignores `experimental.passkey`.

export type Passkey = PasskeyListItem

/** True when the build turned passkeys on and this browser can use them. */
export const passkeysEnabled = () =>
  ['on', '1', 'true'].includes(String(import.meta.env.VITE_PASSKEYS ?? '').trim().toLowerCase()) &&
  typeof window !== 'undefined' &&
  typeof window.PublicKeyCredential === 'function'

/** Signs in with a passkey the browser offers (a discoverable credential: no email typed). */
export const signInWithPasskey = async () => {
  const { data, error } = await supabase.auth.signInWithPasskey()
  if (error) throw error
  return data
}

/** Adds a passkey to the signed-in account. Needs a Supabase session in this browser. */
export const registerPasskey = async () => {
  const { data, error } = await supabase.auth.registerPasskey()
  if (error) throw error
  return data
}

export const listPasskeys = async (): Promise<Passkey[]> => {
  const { data, error } = await supabase.auth.passkey.list()
  if (error) throw error
  return data ?? []
}

export const deletePasskey = async (passkeyId: string) => {
  const { error } = await supabase.auth.passkey.delete({ passkeyId })
  if (error) throw error
}

/**
 * True when the person closed the passkey prompt, or it timed out: the browser
 * already said so, so the page shows no error. supabase-js wraps the browser's
 * NotAllowedError or AbortError in a WebAuthnError's `cause`.
 */
export const isPasskeyCancel = (error: unknown) => {
  const name = (error as { cause?: { name?: unknown } } | null)?.cause?.name
  return name === 'NotAllowedError' || name === 'AbortError'
}

/** A sentence for a passkey failure that is not a cancel. */
export const passkeyErrorMessage = (error: unknown, fallback: string) => {
  const code = (error as { code?: unknown } | null)?.code
  if (code === 'ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED' || code === 'webauthn_credential_exists') {
    return 'This device already has a passkey for your account.'
  }
  if (code === 'passkey_disabled') return 'Passkeys are not available right now. Sign in another way.'
  if (code === 'webauthn_challenge_expired') return 'That took too long. Please try again.'
  if (code === 'too_many_passkeys') return 'Your account has as many passkeys as it can hold. Remove one first.'
  if ((error as { name?: unknown } | null)?.name === 'AuthSessionMissingError') {
    return 'Sign out and sign in again, then add your passkey.'
  }
  return fallback
}

export const signOut = async () => {
  const { error } = await supabase.auth.signOut()
  if (error) throw error
}

export const getSession = async () => {
  const {
    data: { session },
    error,
  } = await supabase.auth.getSession()
  if (error) throw error
  return session
}

export const getUser = async () => {
  const {
    data: { user },
    error,
  } = await supabase.auth.getUser()
  if (error) throw error
  return user
}
