#!/usr/bin/env node
// Two helpers for data-api.sh. Each reads a secret on standard input and writes
// what it derives on standard output, so the secret never appears on a command
// line, in a terminal or in a log:
//
//   node keys.mjs service-key   PostgREST's JWT secret in, DATA_API_SERVICE_KEY
//                               out: an HS256 JWT whose one claim is role
//                               service_role, with no expiry, like Supabase's
//                               service role key.
//   node keys.mjs scram         a password in, its SCRAM-SHA-256 verifier out:
//                               what ALTER ROLE ... PASSWORD stores, so the plain
//                               password never reaches the database, its logs or
//                               pg_stat_statements.

import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto'
import { pathToFileURL } from 'node:url'

const base64url = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')

/**
 * The service_role key for a PostgREST that verifies HS256 tokens with
 * `secret`. No `iat` or `exp`: PostgREST rejects a token issued "in the future"
 * by a clock a little ahead, and the key has to outlive any expiry anyway.
 *
 * @param {string} secret  PostgREST's jwt-secret, 32 characters or more
 */
export function serviceKey(secret) {
  if (typeof secret !== 'string' || secret.length < 32) {
    throw new Error('The JWT secret must be at least 32 characters.')
  }
  const unsigned = `${base64url({ alg: 'HS256', typ: 'JWT' })}.${base64url({ role: 'service_role' })}`
  const signature = createHmac('sha256', secret).update(unsigned).digest('base64url')
  return `${unsigned}.${signature}`
}

/**
 * The SCRAM-SHA-256 verifier Postgres stores for `password`, in its own format:
 * SCRAM-SHA-256$<iterations>:<salt>$<StoredKey>:<ServerKey>. Postgres runs the
 * password through SASLprep first, which changes nothing for the ASCII
 * passwords data-api.sh generates.
 *
 * @param {string} password
 * @param {Buffer} [salt]  16 random bytes unless given (the tests give one)
 * @param {number} [iterations]  4096, Postgres's default
 */
export function scramVerifier(password, salt = randomBytes(16), iterations = 4096) {
  if (typeof password !== 'string' || password.length === 0) throw new Error('The password is empty.')
  const salted = pbkdf2Sync(password, salt, iterations, 32, 'sha256')
  const clientKey = createHmac('sha256', salted).update('Client Key').digest()
  const storedKey = createHash('sha256').update(clientKey).digest()
  const serverKey = createHmac('sha256', salted).update('Server Key').digest()
  return `SCRAM-SHA-256$${iterations}:${salt.toString('base64')}$${storedKey.toString('base64')}:${serverKey.toString('base64')}`
}

async function readStdin() {
  let data = ''
  for await (const chunk of process.stdin) data += chunk
  return data.trim()
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const command = process.argv[2]
  const derive = { 'service-key': serviceKey, scram: scramVerifier }[command]
  if (!derive) {
    console.error('usage: node keys.mjs service-key|scram < secret')
    process.exit(2)
  }
  try {
    process.stdout.write(derive(await readStdin()))
  } catch (error) {
    console.error(error.message)
    process.exit(1)
  }
}
