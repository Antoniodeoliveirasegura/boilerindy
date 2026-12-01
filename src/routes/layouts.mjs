import express from 'express'
import { defaultLayout, normalizeLayout } from '../dashboardLayout.mjs'
import { DB_FEATURES, respondDbError } from '../dbErrors.mjs'
import {
  defaultLayout as defaultServicesLayout,
  normalizeLayout as normalizeServicesLayout,
} from '../servicesLayout.mjs'

/**
 * The customizable board layouts (issue #191, first router out of server.mjs):
 * the home dashboard (issue #52), the app's own Home layout, and the Student
 * Services board. Per-user widget order, size and visibility, stored as JSONB
 * on users. NULL means the user has never customized, so the client applies
 * the default layout. The validation rules live in src/dashboardLayout.mjs and
 * src/servicesLayout.mjs, shared verbatim with the frontend so the widget
 * catalogue cannot drift.
 *
 * The website's Customize saves users.dashboard_layout (/api/me/dashboard) and
 * the app's Home edit mode saves users.app_dashboard_layout
 * (/api/me/app-dashboard), so arranging Home on one leaves the other alone (the
 * owner, 2026-12-01). Both take the dashboard's catalogue and rules; the app
 * draws the widgets it supports and keeps the rest in their slots.
 *
 * Paths stay absolute (`/api/me/dashboard`) so docs/RATE_LIMITS.md and its
 * guard test read the same whether a route lives here or in server.mjs.
 *
 * @param {object} deps
 * @param {object} deps.supabase             the Supabase client
 * @param {Function} deps.requireAuth        loads req.currentUser or answers 401
 * @param {Function} deps.userWriteRateLimit the shared per-user write limiter
 */
export function createLayoutsRouter({ supabase, requireAuth, userWriteRateLimit }) {
  const router = express.Router()

  router.get('/api/me/dashboard', requireAuth, async (req, res) => {
    const stored = req.currentUser.dashboard_layout
    // Never customized: return the default so the client always has a layout.
    const layout = stored == null ? defaultLayout() : normalizeLayout(stored)
    res.json({ layout })
  })

  router.put('/api/me/dashboard', userWriteRateLimit, requireAuth, async (req, res) => {
    // Sanitize untrusted client input against the widget allowlist before storing.
    const layout = normalizeLayout(req.body?.layout)
    const { error } = await supabase
      .from('users')
      .update({ dashboard_layout: layout })
      .eq('id', req.currentUser.id)
    if (error) {
      console.error('PUT /api/me/dashboard:', error.message)
      return res.status(500).json({ error: { message: 'Could not save your dashboard layout.', status: 500 } })
    }
    res.json({ layout })
  })

  // The app's Home (db/supabase-app-home-layout.sql, README step 62). Before
  // that step runs the column is not on the user row, which reads as never
  // arranged, and a save answers 503 app_home_layout_schema_missing.
  router.get('/api/me/app-dashboard', requireAuth, async (req, res) => {
    const stored = req.currentUser.app_dashboard_layout
    const layout = stored == null ? defaultLayout() : normalizeLayout(stored)
    res.json({ layout })
  })

  router.put('/api/me/app-dashboard', userWriteRateLimit, requireAuth, async (req, res) => {
    const layout = normalizeLayout(req.body?.layout)
    const { error } = await supabase
      .from('users')
      .update({ app_dashboard_layout: layout })
      .eq('id', req.currentUser.id)
    if (error) return respondDbError(res, error, DB_FEATURES.app_home_layout)
    res.json({ layout })
  })

  router.get('/api/me/services', requireAuth, async (req, res) => {
    const stored = req.currentUser.services_layout
    // Never customized: return the default so the client always has a layout.
    const layout = stored == null ? defaultServicesLayout() : normalizeServicesLayout(stored)
    res.json({ layout })
  })

  router.put('/api/me/services', userWriteRateLimit, requireAuth, async (req, res) => {
    // Sanitize untrusted client input against the widget allowlist before storing.
    const layout = normalizeServicesLayout(req.body?.layout)
    const { error } = await supabase
      .from('users')
      .update({ services_layout: layout })
      .eq('id', req.currentUser.id)
    if (error) {
      console.error('PUT /api/me/services:', error.message)
      return res.status(500).json({ error: { message: 'Could not save your services layout.', status: 500 } })
    }
    res.json({ layout })
  })

  return router
}
