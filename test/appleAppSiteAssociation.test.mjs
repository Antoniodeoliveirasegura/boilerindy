import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// The iOS app's passkeys (boilerindy-app#158) share the website's relying
// party ID, boilerindy.app. iOS reads https://boilerindy.app/.well-known/apple-app-site-association
// as JSON with no redirect, so the apex must serve that file itself while every
// other apex path still goes to www (docs/passkeys.md).

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
const vercel = JSON.parse(read('boilerindy-react/vercel.json'))

test('the association file lists the app under webcredentials', () => {
  const file = JSON.parse(read('boilerindy-react/public/.well-known/apple-app-site-association'))
  assert.deepEqual(file, { webcredentials: { apps: ['F6YQPGAYCS.com.boilerindy.app'] } })
})

test('vercel.json serves it as application/json', () => {
  const rule = vercel.headers.find((h) => h.source === '/.well-known/apple-app-site-association')
  assert.deepEqual(rule?.headers, [{ key: 'Content-Type', value: 'application/json' }])
})

test('the apex redirects every path to www except /.well-known/', () => {
  const [redirect] = vercel.redirects
  assert.deepEqual(redirect.has, [{ type: 'host', value: { eq: 'boilerindy.app' } }])
  assert.equal(redirect.destination, 'https://www.boilerindy.app/:path*')
  assert.equal(redirect.permanent, true)

  const pattern = redirect.source.match(/^\/:path\((.*)\)$/)?.[1]
  assert.ok(pattern, `unexpected source ${redirect.source}`)
  const matches = (path) => new RegExp(`^/${pattern}$`).test(path)
  for (const path of ['/', '/dining', '/auth/callback', '/settings']) assert.equal(matches(path), true, path)
  for (const path of ['/.well-known/apple-app-site-association', '/.well-known/security.txt']) {
    assert.equal(matches(path), false, path)
  }
})
