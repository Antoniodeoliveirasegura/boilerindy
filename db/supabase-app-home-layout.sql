-- The app's own Home layout: users.app_dashboard_layout (the owner's call of
-- 2026-12-01, for the BoilerIndy iPhone app). Until now the app's Home edit
-- mode and the website's Customize saved one layout per account,
-- users.dashboard_layout (README step 9), so arranging Home on the phone
-- rearranged the website's Home too, and the reverse. From here the app reads
-- and writes this column through GET and PUT /api/me/app-dashboard, and the
-- website keeps users.dashboard_layout through /api/me/dashboard. Same JSONB
-- shape and the same normalization (src/dashboardLayout.mjs); NULL means the
-- app's Home has never been arranged, and it gets the default layout.
--
-- Every account that already has a saved layout starts the app from it: the
-- UPDATE copies dashboard_layout into the new column, so nobody's Home changes
-- on the day the app moves over. Run this before the website release that adds
-- the routes, and release the app after both.
--
-- Until it runs nothing breaks: GET /api/me/app-dashboard answers the default
-- layout, and PUT answers 503 app_home_layout_schema_missing.
--
-- Adds a column, not a table, so step 50 needs no re-run. Idempotent and safe
-- to re-run: the copy only fills an account whose app layout is still empty.

ALTER TABLE users ADD COLUMN IF NOT EXISTS app_dashboard_layout JSONB;

UPDATE users
SET app_dashboard_layout = dashboard_layout
WHERE app_dashboard_layout IS NULL
  AND dashboard_layout IS NOT NULL;

-- Verify: how many accounts have each layout.
-- SELECT count(*) FILTER (WHERE dashboard_layout IS NOT NULL) AS website_layouts,
--        count(*) FILTER (WHERE app_dashboard_layout IS NOT NULL) AS app_layouts
-- FROM users;
