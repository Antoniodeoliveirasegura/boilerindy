// Remove orphaned marketplace photos from Supabase Storage: managed objects older
// than 24 hours that no listing references as its cover or in its gallery.
// Details in docs/marketplace-photos.md.
//
// Dry run by default (counts candidates only); --apply deletes them:
//
//   node scripts/cleanup-marketplace-photos.mjs
//   node scripts/cleanup-marketplace-photos.mjs --apply
//
// --apply prints the target Supabase host and asks you to type it back before
// deleting; add --yes to skip the prompt (required when stdin is not a terminal).

import 'dotenv/config'
import { createServerClient, dataApiFromEnv } from '../src/dataApi.mjs'
import { cleanupMarketplacePhotos } from '../src/marketplacePhotos.mjs'
import { confirmWriteTarget } from './lib/confirmTarget.mjs'

const apply = process.argv.includes('--apply')
if (apply) {
  await confirmWriteTarget({
    action: 'delete orphaned marketplace photos from Storage',
    yes: process.argv.includes('--yes'),
  })
}

// The photos are in Supabase Storage, but the listings that keep a photo are
// read where the server reads them: DATA_API_URL when it is set
// (src/dataApi.mjs). A stale copy of the listings would make a new listing's
// photos look orphaned.
const supabase = createServerClient({
  supabaseUrl: process.env.SUPABASE_URL,
  serviceKey: process.env.SUPABASE_SERVICE_ROLE_KEY,
  dataApi: dataApiFromEnv(process.env),
})
try {
  const result = await cleanupMarketplacePhotos(supabase, { dryRun: !apply })
  console.log({ dryRun: !apply, ...result })
} catch (err) {
  console.error('Photo cleanup failed:', err?.message || err)
  console.error('No further objects were removed; check server configuration and retry.')
  process.exitCode = 1
}
