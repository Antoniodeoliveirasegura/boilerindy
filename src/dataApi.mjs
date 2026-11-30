// The data API (DATA_API_URL and DATA_API_SERVICE_KEY): a home for the tables
// apart from Supabase. The plan of 2026-11-30 moves only the data off
// Supabase's Nano instance, to a PostgREST in front of a database elsewhere,
// while sign-in (Supabase Auth) and the marketplace photos (Supabase Storage)
// stay on Supabase's Free plan.
//
// supabase-js sends every table call (.from()) and function call (.rpc()) to
// PostgREST at <url>/rest/v1/, Auth to <url>/auth/v1/ and Storage to
// <url>/storage/v1/. So the server keeps its one client, and with both
// variables set, the fetch the client is built with sends each /rest/v1/
// request to DATA_API_URL with DATA_API_SERVICE_KEY, and every other request
// on to Supabase untouched. The split follows the path, which is exactly the
// line the move draws: a table call from any module goes to the data API, the
// modules that also use Auth or Storage included, and an Auth or Storage call
// can never reach it. Two clients would leave each module to pick the right
// one, and a wrong pick would work until the day the variables are set, since
// with them unset both would be the same client. Unset, nothing is wrapped and
// every request goes to SUPABASE_URL, as before. See docs/data-api.md.

import { createClient } from '@supabase/supabase-js'

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

/**
 * The data API settings from DATA_API_URL and DATA_API_SERVICE_KEY, or null
 * when both are unset, which keeps every table on Supabase. Throws when only
 * one is set, so a typo can never leave the data half on each database, and
 * when the URL is not https (plain http only to this machine), since the
 * service key goes with every request. No message ever includes the key.
 *
 * @param {Record<string, string | undefined>} [env]
 * @returns {{ url: string, key: string } | null}
 */
export function dataApiFromEnv(env = process.env) {
  const url = String(env.DATA_API_URL ?? '').trim()
  const key = String(env.DATA_API_SERVICE_KEY ?? '').trim()
  if (!url && !key) return null
  if (!url || !key) {
    const missing = url ? 'DATA_API_SERVICE_KEY' : 'DATA_API_URL'
    throw new Error(`DATA_API_URL and DATA_API_SERVICE_KEY go together, and ${missing} is not set. Set both to send the tables to the data API, or neither to keep them on Supabase.`)
  }
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    throw new Error('DATA_API_URL is not a valid URL.')
  }
  const local = parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname)
  if (parsed.protocol !== 'https:' && !local) {
    throw new Error('DATA_API_URL must start with https:// (http:// only for localhost), since the service key goes with every request.')
  }
  return { url: parsed.href, key }
}

/**
 * PostgREST's base under a project or data API URL, built the way supabase-js
 * builds it: https://abc.supabase.co gives https://abc.supabase.co/rest/v1/.
 *
 * @param {string} url
 */
export function restBaseOf(url) {
  const trimmed = String(url).trim()
  return new URL('rest/v1/', trimmed.endsWith('/') ? trimmed : `${trimmed}/`).href
}

/**
 * A fetch for the server's Supabase client that sends PostgREST requests (the
 * tables and RPCs) to the data API with its key, and every other request (Auth,
 * Storage) on to Supabase untouched. supabase-js hands PostgREST requests over
 * as URL strings; anything else passes through.
 *
 * @param {object}   options
 * @param {string}   options.supabaseUrl  SUPABASE_URL
 * @param {{ url: string, key: string }} options.dataApi  from dataApiFromEnv
 * @param {Function} [options.fetchImpl]  the global fetch, read at call time, by default
 */
export function createDataApiFetch({ supabaseUrl, dataApi, fetchImpl = (input, init) => globalThis.fetch(input, init) }) {
  const supabaseRest = restBaseOf(supabaseUrl)
  const dataRest = restBaseOf(dataApi.url)
  return (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : null
    if (url === null || !url.startsWith(supabaseRest)) return fetchImpl(input, init)
    const headers = new Headers(init?.headers)
    headers.set('apikey', dataApi.key)
    headers.set('Authorization', `Bearer ${dataApi.key}`)
    return fetchImpl(dataRest + url.slice(supabaseRest.length), { ...init, headers })
  }
}

/**
 * The service role client server.mjs and the admin scripts use. With a data
 * API, its tables and RPCs go there; Auth and Storage always go to Supabase.
 *
 * @param {object}   options
 * @param {string}   options.supabaseUrl  SUPABASE_URL
 * @param {string}   options.serviceKey   SUPABASE_SERVICE_ROLE_KEY
 * @param {{ url: string, key: string } | null} [options.dataApi]  from dataApiFromEnv
 * @param {Function} [options.fetchImpl]  the tests' recording fetch; the global fetch by default
 */
export function createServerClient({ supabaseUrl, serviceKey, dataApi = null, fetchImpl }) {
  const options = { auth: { autoRefreshToken: false, persistSession: false } }
  if (dataApi) options.global = { fetch: createDataApiFetch({ supabaseUrl, dataApi, fetchImpl }) }
  else if (fetchImpl) options.global = { fetch: fetchImpl }
  return createClient(supabaseUrl, serviceKey, options)
}
