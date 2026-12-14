---
name: verify
description: Check a change against the real running app, not the mocked e2e suite. Boots the Express backend and the Vite frontend locally, drives each changed route with curl and each changed page in a browser, and reports the evidence plus what stayed not verified. Use after a backend or frontend change, before the CI mirror, or when asked to verify or smoke test.
---

# Verify a change against the running app

The Playwright specs run against `e2e/fixtures/mock-backend.js`, so nothing in
CI goes through the real `server.mjs`. This skill does, and it adds to the CI
mirror in `CLAUDE.md` rather than replacing it. Keep it tight: two servers,
the changed surface only, a few minutes.

A check you could not run is **not verified**, with the reason. A check that
ran and passed is verified only with its evidence beside it.

## 1. List the changed surface

From the repository root:

```bash
git diff --name-only origin/develop...HEAD
```

Make a checklist with one item per changed route (`src/routes/*.mjs`,
`server.mjs`, or a `src/*.mjs` module a route calls; `docs/api-routes.md`
gives the path for each file) and per changed page
(`boilerindy-react/src/pages/`, or a component, hook or `lib/` file a page
renders). A change with neither, such as docs or a script, has nothing to
drive: say so and stop.

## 2. Check the environment

The backend reads `.env` at the root and the frontend reads
`boilerindy-react/.env`; both are gitignored, so a worktree starts without
them. Link them from the main checkout (`ln -s <main checkout>/.env .env`,
and the same inside `boilerindy-react/`). Check which names are set, never
the values:

```bash
grep -oE '^[A-Z_]+=.' .env | cut -d= -f1
```

- `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` set: the full backend runs.
- Either missing: `server.mjs` exits at boot. Boot it on placeholders instead
  (`SUPABASE_URL=http://127.0.0.1:9 SUPABASE_SERVICE_ROLE_KEY=placeholder`):
  routes that never touch the database still answer, and every database read
  answers 503 `database_unavailable`, which marks that check not verified.
- Many features sit behind a switch that `.env.example` leaves off
  (`CAMPUS_EVENTS_FEED`, `CAMPUS_ALERTS`, `LOGIN_TWO_FACTOR` and others), and a
  switched-off route answers an empty list without reading anything. Find the
  change's switch in `.env.example` and turn it on for the run on the command
  line (step 3).
- Password sign-in also needs `SUPABASE_ANON_KEY`; the frontend needs
  `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` to render signed-in UI.

Treat the database behind a real `.env` as live student data: drive reads
(GET, opening a page). A write (POST, PUT, PATCH, DELETE, a submitted form)
runs only when the user confirms the project is a dev one; otherwise it is
not verified.

## 3. Boot both servers

Ports 3000 and 5173 may belong to another session's servers, so check first
(`lsof -iTCP:3000 -sTCP:LISTEN`) and pick free ones. Start each in the
background:

```bash
PORT=3100 node server.mjs
VITE_API_PROXY=http://127.0.0.1:3100 pnpm -C boilerindy-react exec vite --port 5273 --strictPort
```

Variables on the command line win over both `.env` files, so a feature switch
goes in front the same way: `PORT=3100 CAMPUS_EVENTS_FEED=on node server.mjs`.
In the Claude desktop app, `preview_start` with `boilerindy-backend` and
`boilerindy-frontend` from `.claude/launch.json` starts the same two servers
on the default ports.

Ready when all three answer:

- the backend log prints `BoilerIndy backend listening on`;
- `curl -s localhost:5273/api/session` gives
  `{"authenticated":false,"session":null}` (the Vite proxy reaches the
  backend);
- `curl -s localhost:5273/api/health/db` gives 200. Anything else (a
  `database_error` from a project that refuses the query, a
  `database_unavailable` on placeholders) makes every database-backed check
  not verified, whatever that route answers: a 500, a 503 or an empty 200.

## 4. Drive each item

- **Route**: curl it through the frontend origin, the path a browser takes:
  `curl -si localhost:5273/api/...`. Keep the status line, the
  `Cache-Control` header and a short body excerpt. A session-free public read
  carries `public`; anything about one user carries none. Signed out, a
  signed-in route should answer 401 with the error envelope: that verifies
  the guard, and the behaviour behind it is not verified.
- **Page**: open `http://localhost:5273/<path>` in whatever browser tool the
  session has. Keep a screenshot or the page text of the changed element,
  console errors, and failed requests. In dev, React mounts twice, so an
  `ERR_ABORTED` followed by a 200 for the same URL is not a failure. On a
  preview page
  (`boilerindy-react/src/lib/publicPreview.ts`) signed out, the network log
  shows no `/api/me/*` request and no 401. With no browser tool, curl the API
  calls the page makes; the rendering is not verified.
- **Signed in**: use only a test account the user gave for this. Without one,
  everything behind sign-in is not verified (needs sign-in).

## 5. Report and stop

Stop the servers you started: `kill $(lsof -iTCP:3100 -sTCP:LISTEN -t)`, and
the same for 5273. Then report one row per checklist item from step 1; the
report is done when every item has a row:

| Item | How | Evidence | Result |
|---|---|---|---|
| `GET /api/dining` | curl via :5273 | `200`, `cache-control: public, max-age=120, s-maxage=300`, today's halls | verified |
| `/free-food` signed out | browser | preview bar shown, no `/api/me/*` or 401 in the network log | verified |
| `GET /api/campus-events` | curl, `CAMPUS_EVENTS_FEED=on` | `500`, `no-store`; `/api/health/db` was 503 | not verified (database) |
| `POST /api/board/posts` | none | live database, no dev project confirmed | not verified (write) |

Close with one line on what this run could not reach (sign-in, writes,
external feeds that were down) so the reader knows where the gaps are.
