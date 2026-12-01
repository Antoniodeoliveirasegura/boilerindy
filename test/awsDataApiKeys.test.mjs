import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'

import { scramVerifier, serviceKey } from '../infra/aws-data-api/keys.mjs'

// The helpers data-api.sh uses for the data API on AWS (docs/aws-data-api.md).

test('scramVerifier matches the verifier Postgres stores for the same password and salt', () => {
  // From Postgres 15: create role ... password 'pencil' with password_encryption
  // scram-sha-256, then select rolpassword from pg_authid.
  const fromPostgres =
    'SCRAM-SHA-256$4096:7AXhm+0Qfnwy5os5Q4NghQ==$io9cQZ3X1z0vTfsnNRd34V5Hyyiqj1oe3MkaLm9mrFI=:lRlz9E8m1in+pTsSpkUXL9meeCaswTbtodiErV3x7rY='
  assert.equal(scramVerifier('pencil', Buffer.from('7AXhm+0Qfnwy5os5Q4NghQ==', 'base64')), fromPostgres)
})

test('scramVerifier salts each call, so two verifiers of one password differ', () => {
  const first = scramVerifier('pencil')
  assert.match(first, /^SCRAM-SHA-256\$4096:[A-Za-z0-9+/=]{24}\$[A-Za-z0-9+/=]{44}:[A-Za-z0-9+/=]{44}$/)
  assert.notEqual(first, scramVerifier('pencil'))
})

test('scramVerifier refuses an empty password', () => {
  assert.throws(() => scramVerifier(''), /empty/)
})

test('serviceKey is an HS256 JWT with role service_role and no expiry, signed with the secret', () => {
  const secret = 'a'.repeat(40)
  const [header, payload, signature] = serviceKey(secret).split('.')
  assert.deepEqual(JSON.parse(Buffer.from(header, 'base64url')), { alg: 'HS256', typ: 'JWT' })
  assert.deepEqual(JSON.parse(Buffer.from(payload, 'base64url')), { role: 'service_role' })
  assert.equal(signature, createHmac('sha256', secret).update(`${header}.${payload}`).digest('base64url'))
})

test('serviceKey refuses a secret PostgREST would refuse (under 32 characters)', () => {
  assert.throws(() => serviceKey('short'), /at least 32/)
})
