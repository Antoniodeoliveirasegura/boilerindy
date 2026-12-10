# Shared campus events ingest

Issue #30. The cron route that reads Purdue's and IU's public events calendars
(and, with `CAMPUS_EVENTS_DOWNTOWN` on, White River State Park's and the
Central Library's: [Downtown events](#downtown-events)) into the shared
`campus_events` table every 6 hours,
with a dry run that writes
nothing. `/events` and `/free-food` list the table behind `CAMPUS_EVENTS_FEED`,
off by default: [campus-events-feed.md](campus-events-feed.md) is that read
path. The sources, and why they were chosen, are in
[shared-campus-events.md](shared-campus-events.md).

## How a run works

`POST /api/internal/campus-events/ingest` (`src/routes/campusEvents.mjs`),
bearer-authenticated with `PUSH_CRON_SECRET`, the same token as the reminder
runner and the calendar re-sync. With the secret unset the route does not
exist. With `SCHEDULED_JOBS_IN_PROCESS` on, the server also runs the same
ingest on its own timer, always a real run, which needs no token
([scheduled-jobs-in-process.md](scheduled-jobs-in-process.md)).

1. **Fetch** (`src/campusEventsIngest.mjs`). Every enabled source, one after the
   other, a page at a time with a second between pages (Purdue's robots.txt
   asks for that delay; every source gets it). A page that fails transiently is
   retried once after 1.5 s. A source that still fails, or answers something
   that is not its JSON (or not a calendar file), is reported in the summary,
   the run's log line says why (`iu_events=failed (responded 500: ...)`), and
   the run goes on with the others.
   - Purdue's events calendar (Localist): `purdue_events`, always on.
   - IU's events calendar (LiveWhale): `iu_events`, always on.
   - IU Indy athletics' schedule (a Sidearm calendar file): `iu_athletics`,
     always on. One request a run for the whole season's file; the home games
     from today to 60 days out are kept ([IU Indy athletics](#iu-indy-athletics)).
   - PurdueME's events calendar (The Events Calendar): `purdueme`, always on.
     Its "indianapolis" category for the next 60 days, 50 a page
     ([PurdueME](#purdueme)).
   - BoilerLink and TheSpot (Anthology Engage): `boilerlink` and `thespot`, each
     only when `CAMPUS_EVENTS_ENGAGE` names it (`boilerlink`, `thespot`, a comma
     list, or `on` for both). Both sites' robots.txt disallow `/api/`. Purdue's
     Student Activities and Organizations agreed on 2026-10-18 to BoilerIndy
     reading BoilerLink's public event search every 6 hours (about 15 requests
     a run, public events only, each linked back to its BoilerLink page), so
     production runs `CAMPUS_EVENTS_ENGAGE=boilerlink`. TheSpot's admins have
     not been asked.
   - White River State Park's events calendar (The Events Calendar):
     `wrsp_events`, only with `CAMPUS_EVENTS_DOWNTOWN` on. One request with no
     query string, since its robots.txt disallows every URL with one
     ([Downtown events](#downtown-events)).
   - The Central Library's events (the Indianapolis Public Library's Communico
     calendar file): `indypl_central`, only with `CAMPUS_EVENTS_DOWNTOWN` and
     `CAMPUS_EVENTS_LIBRARY` both on. One request for its teen and adult events
     over 60 days ([The Central Library](#the-central-library)).
   - Campus Bord, a student-run board of campus events: `campus_bord`, only
     with `CAMPUS_EVENTS_CAMPUS_BORD` on, and only by its own run once a day,
     at 11:15 in Indianapolis or by an admin's hand after that, as its owner
     asked; the 6-hourly runs never read it. One request
     ([Campus Bord](#campus-bord)).
2. **Plan** (`src/sharedEvents.mjs`, pure). Each listing becomes a row, the
   Indianapolis filter keeps or drops it, one source's repeated ids merge, and
   one event listed twice collapses into one row ([Duplicates](#duplicates)).
3. **Classify**, only with `CAMPUS_EVENTS_CLASSIFY` on (or `shadow`) and never
   in a dry run: Jev answers four questions about each new or edited listing
   and refines the rows ([Jev classification](#jev-classification)).
4. **Write**, unless it is a dry run. Every row is upserted on `dedupe_key` with
   `last_seen_at` set to the run's start, 500 to a request. Then, for each
   source fetched completely and with listings in it, the rows of that source
   whose `last_seen_at` is older are deleted: events the feed no longer lists,
   and rows the filter or the dedupe now drop. A source that failed, or answered
   nothing, is not swept, so an outage cannot empty it. A failed sweep is
   logged and left to the next run.

One run at a time: a second call while one is running answers 409, whether
either one came from the route or the in-process timer.

## What a row says

The columns are in `db/supabase-campus-events.sql`. Everything below is a rule
over the source's own data; with `CAMPUS_EVENTS_CLASSIFY` on, Jev refines four
of them (see [Jev classification](#jev-classification)).

| Column | Rule |
|---|---|
| `dedupe_key` | `<source_key>:<id>`: Localist's event instance id (one per occurrence), LiveWhale's event id, the Engage event id, the park's post id (one per occurrence), Campus Bord's event id. Without an id, the design doc's sha256 of the trimmed, lowercased title, the start and the trimmed, lowercased location. |
| `series_key` | `<source_key>:` and a hash of the organizer or group (the Localist event, the LiveWhale group, the Engage organization, the park's venue, Campus Bord's organizer) and the folded title, so a weekly practice is one series. |
| `content_hash` | sha256 of the title, description and location: the text Jev reads. A stored verdict is reused while it is unchanged. |
| `free_food` | The source's own word: its tag (LiveWhale's "Free food", Engage's "Free Food" benefit), a LiveWhale cost that names free food, or free entry (Localist's `free`, a LiveWhale cost that starts with "Free") together with food in the listing or its tags. Else the keyword matcher in `src/freeFood.mjs`, which Jev's answer replaces when it has one. Free entry alone is not free food: Purdue's hockey games carry `free`. The park's free entry ("Free Event", a cost of "Free") never counts, even with food in the listing ([Downtown events](#downtown-events)). Campus Bord's Food tag with "free" in the text counts as the matcher does, not as the source's word ([Campus Bord](#campus-bord)). |
| `category` | From the source's types (Localist event types, LiveWhale event types and fitness tags, the Engage theme, the park's categories that name a kind, Campus Bord's tags), with the keys of Jev's category question plus `deadline` for Purdue's "Dates and Deadlines". NULL when the source gives nothing usable. Jev may fill or replace it, never a deadline. |
| `venue_kind` | `online` (Localist's `virtual`, LiveWhale's online only, "Online" or "Zoom" as the location, "online only" in the title, the park's `is_virtual`), `downtown` (any other listing a downtown source keeps, README step 49), `indy_campus` (a campus building or room in the title or location, or within 2.5 km of campus), `west_lafayette` (a West Lafayette place in the location, or coordinates near that campus), `elsewhere` (another city in the location, or coordinates farther out), else `unknown`. Jev may turn `unknown` into `online` or `elsewhere`; `downtown` is not one of its answers. |
| `open_to_all` | `false` for a practice, rehearsal, officer or committee meeting, tryout or members-only session (by title); `true` when the source lists students or the public as the audience; NULL otherwise. Jev may close one (a staff luncheon) or open one. |
| `classifier` | Jev's stored verdict: the model, the question version, every answer with its probabilities, and `classified_at`. Written only with `CAMPUS_EVENTS_CLASSIFY` on or `shadow`; NULL otherwise, and again after the text changes. |
| `organization_key` | README step 48 (`db/supabase-club-follows.sql`, issue #16): the Engage organization that listed the event, `boilerlink:<organizationId>` or `thespot:<organizationId>`, which following a club reads ([clubs.md](clubs.md#following-a-club)). NULL for Localist and LiveWhale, and for an Engage listing whose `organizationId` is not a positive integer. A row that absorbs another source's copy of the event takes the copy's key when it has none. Written on every row of every run, so the first run after step 48 fills the stored rows. |

The Indianapolis filter decides in this order, and the summary counts each
reason:

1. `place`: a campus building, room code with a number ("ET 103", "IO 102") or
   landmark (Campus Center, The Jungle, Boiler Park), or Indianapolis itself,
   in the title or location. Kept.
2. `near`: coordinates within 2.5 km of the campus at 39.774, -86.1765. Kept.
3. `away`: West Lafayette or another city named in the location. Dropped, even
   for an Indianapolis organizer.
4. `org` (Engage only): an Indianapolis organization. On BoilerLink that is
   the club directory's flag (`isIndianapolisOrganization`, which also reads the
   organization's description), or the name alone when the directory does not
   list it; on TheSpot, IU Indianapolis's own instance, every organization.
   Kept, so an Indianapolis club's away game is kept too, with `venue_kind`
   `elsewhere`.
5. `scope`: the source's own query is about Indianapolis (Purdue's "Purdue in
   Indianapolis" group, IU's "IU Indianapolis" category, White
   River State Park's own calendar, Campus Bord's board of campus events) and
   the listing has no coordinates to check: a deadline, a virtual event, a room
   named only by its building, the park's Canal Walk. Kept.
6. Otherwise dropped: `far` when the coordinates are more than 2.5 km out (the
   State Fairgrounds, Mackey Arena), `unplaced` when nothing places it.

Far-away coordinates never outvote an organizer: Engage coordinates are often
wrong (TheSpot puts University Hall in Texas).

One more drop applies after those rules, to a LiveWhale listing they would
keep: `group`, when its `group_title` is one of `LIVEWHALE_EXCLUDED_GROUPS` in
`src/sharedEvents.mjs` (compared folded). Those are the groups whose listings
are not for Purdue students, 340 of the 647 IU listings in the 31 days from
2026-10-26 (335 drop as `group`; the place rules drop the other 5 first, as
`away` or `far`):

- the IU School of Medicine Calendar (110): room bookings, exam sittings, grand
  rounds and research seminars; the cancer center's seminars (3);
- IU Indianapolis Faculty Crossing Events (15): development sessions for
  faculty;
- Kelley School of Business Executive Education Programs Events (27): paid
  programs for working professionals;
- staff calendars: Human Resources' benefits webinars (31), financial system
  training (18), institutional survey support (17), the Center for Teaching
  and Learning (12), the UITS web team's office hours (5), research
  administration, compliance and software (17, 2 and 1) and the veterans
  faculty and staff council (1);
- Hands in Autism Events (24): a community program's support groups;
- the IU Alumni Association Calendar (18): alumni gatherings, most of them in
  other cities;
- IU Indianapolis University College Events (29): IU's own withdrawal and
  refund deadlines, which are not Purdue's, and health program site visits;
- IU Indianapolis Athletics Events (10): an away game reads "IU Indy Men's
  Basketball at Austin Peay" in Clarksville, Tenn., and the team name in the
  title passes the place rule as campus.

A listing the place rules already drop keeps its own reason (`away`, `far`).
Rows a run no longer plans are swept, so the first run after a change removes
the stored rows of a newly excluded group.

## Duplicates

One event can reach the plan under several ids: on two sources (Purdue Indy
Badminton's weekly hours on BoilerLink and TheSpot), under two titles
("What's Next? A Graduate School Preparation Panel" on Purdue's calendar is
PurdueME's "Grad School Prep Panel"), or twice on one source (Purdue's calendar
lists one Philharmonic concert at Hilbert Circle Theatre as two events).
`duplicateReason` in `src/sharedEvents.mjs` decides whether two rows are one
event, and `collapseDuplicates` keeps one row per event: the row of the source
listed first in `SOURCES`, which takes what it lacks (a place, an end, a
category, free food, a club, a description) from the copies it absorbs, never
Campus Bord's description, which shows only under its own credit
([Campus Bord](#campus-bord)). A row joins an event when it is a duplicate of
any row already in it.

Two rows must start in the same minute, or fall on the same campus day when one
of them is all-day. They are never one event when one is a deadline and the
other is not (Purdue's Martin Luther King Jr. Day and the park's free admission
that day), when two places of one kind disagree (rooms "ET 103" and "SL 165",
two campus buildings, two named venues), or when their titles carry different
numbers ("ME 323" and "ME 270" exam reviews at one hour). Otherwise the
collapse says why:

| `why` | When |
|---|---|
| `title` | The same title in the same minute, after folding case, accents and punctuation, spaces aside ("RealTalk" and "Real Talk"). |
| `similar title` | At least two words, and three quarters of the shorter title's words, match the other's, in the same minute. Dates, times and words like "the", "Purdue" or "session" are left out, and a word matches the start of a longer one ("grad", "graduate"). |
| `day` | The same or a similar title on the day of an all-day listing (PurdueME's all-day "Halloween Crawl" and Purdue's 10:00 "CoE Halloween Crawl"). |
| `place` | The same minute in the same room or named venue off campus, with a word of the title in common ("A Partners in Music Education Program Concert" and "...Symphony Orchestra Concert", both at Hilbert Circle Theater). A campus building alone is never enough: many events share Campus Center at once. |

Two rows of one source are one event only by `place`, with two words of the
title in common: one source can list two events with one title at once, in
different rooms. On the live listings of 2026-10-26 (Purdue's calendar, IU's,
the park's and PurdueME's) the rules found eight duplicates: the seven events
PurdueME and Purdue's calendar both list, and Purdue's second listing of its
concert. The read side applies the same rule to a student's own calendar
([campus-events-feed.md](campus-events-feed.md)).

## The dry run

`?dryRun=1` (or `true`), or a JSON body `{ "dryRun": true }`, runs the fetch
and the plan and answers every row a run would write, with no database call
at all, so it works before the migration has run:

```bash
curl -sS -X POST -H "Authorization: Bearer $PUSH_CRON_SECRET" \
  'https://boilerindy-api.onrender.com/api/internal/campus-events/ingest?dryRun=1' > dry-run.json
```

Read `sources` (what each signal kept and dropped), `dropped` (up to 50 dropped
listings with the reason), `collapsed` (each duplicate, the row it went into and
`why`, see [Duplicates](#duplicates)) and `rows`.
The live dry run of 2026-10-17, Engage off, answered in 14 s:

```json
{ "ok": true, "dryRun": true, "startedAt": "2026-10-17T13:37:46.235Z",
  "sources": [
    { "key": "purdue_events", "enabled": true, "ok": true, "complete": true, "pages": 1, "error": null,
      "listings": 55, "skipped": 0, "keptBy": { "place": 18, "scope": 20, "near": 3 }, "droppedBy": { "far": 10, "away": 4 },
      "merged": 0, "rows": 41 },
    { "key": "iu_events", "enabled": true, "ok": true, "complete": true, "pages": 4, "error": null,
      "listings": 320, "skipped": 0, "keptBy": { "place": 269, "near": 51 }, "droppedBy": {},
      "merged": 62, "rows": 258 },
    { "key": "boilerlink", "enabled": false },
    { "key": "thespot", "enabled": false }
  ],
  "collapsed": [],
  "dropped": [{ "source_key": "purdue_events", "title": "Winter Commencement", "starts_at": "2026-12-20T05:00:00.000Z",
    "location": "Guy J. Mackey Arena", "why": "away" }, "..."],
  "totals": { "rows": 299, "freeFood": 9,
    "venueKinds": { "indy_campus": 273, "online": 11, "unknown": 15 },
    "categories": { "sports_fitness": 107, "academic": 74, "none": 55, "career": 17, "social": 14,
      "arts_culture": 12, "deadline": 11, "wellness": 9 } },
  "rows": ["..."],
  "durationMs": 14372 }
```

The 14 Purdue listings dropped were the State Fairgrounds hockey games and the
World Food Championships, the Carmel Christmas show, a West Lafayette workshop
and the four Winter Commencement listings at Mackey Arena. The 62 IU merges are
multi-day exhibits listed once a day. A real run answers the same summary
without `rows`, plus `upserted`, `organizationKeys` and, per swept source,
`swept`, and with classification on, `classify` ([Jev
classification](#jev-classification)). A dry run never asks Jev: its rows are
the rules' answers, and with classification on it says
`"classify": { "skipped": "dry run" }`.

`organizationKeys` is `"written"`, or `"column_missing"` before README step 48
has added `campus_events.organization_key`: the first batch that names the
column fails on it, the log says once
`[club_follows] schema missing: run db/supabase-club-follows.sql in the
Supabase SQL Editor, then retry.`, and that batch and every later one go up
without it. The run otherwise writes and sweeps as before.

## Turning it on (owner)

1. Run `db/supabase-campus-events.sql` in the Supabase SQL Editor (README step
   43). Until then a real run answers 503 `campus_events_schema_missing`.
2. Run the dry run above and read it.
3. Schedule the cron with the snippet in `db/supabase-campus-events-ingest.sql`
   (README step 44): every 6 hours at minute 41. It needs the `pg_cron` and
   `pg_net` extensions from `db/supabase-keep-warm.sql`. Or let the API run it
   at the same slots with `SCHEDULED_JOBS_IN_PROCESS` on, and pause the job
   ([scheduled-jobs-in-process.md](scheduled-jobs-in-process.md)).
4. Set `CAMPUS_EVENTS_ENGAGE=boilerlink` (Purdue agreed on 2026-10-18), and
   add `thespot` only once TheSpot's admins have said yes. Turning a source off
   later leaves its rows in place, since a source that is not fetched is not
   swept: delete them with
   `delete from campus_events where source_key in ('boilerlink', 'thespot');`
   (or just the one key).
   (The read path stops listing them 26 hours after their last run anyway.)
5. Then turn on the read path, `CAMPUS_EVENTS_FEED`:
   [campus-events-feed.md](campus-events-feed.md#turning-it-on-owner).
6. Optionally, Jev: [Jev classification](#turning-jev-on-owner).
7. Optionally, the downtown source: [Turning downtown on](#turning-downtown-on-owner).
8. Optionally, Campus Bord: [Turning Campus Bord on](#turning-campus-bord-on-owner).

## Answers

| Status | When |
|---|---|
| 200 | The summary above. A source that failed is in it with `ok: false` and its `error`, and so is a downtown source left out before README step 49, with `schemaMissing` ([Before README step 49](#before-readme-step-49)). |
| 401 | `Invalid cron secret.` |
| 404 | `PUSH_CRON_SECRET` is unset: the route does not exist. |
| 409 | A run is already in flight. |
| 503 | `campus_events_schema_missing`: the migration has not run (a dry run still works). Otherwise a database 5xx or timeout that survived its retry, logged as a warning; the next run retries. |
| 500 | Any other database failure, logged as an error. |

## PurdueME

`purdueme` reads Purdue Mechanical Engineering's calendar, the source Campus
Bord's scrapers added: The Events Calendar's REST list on `purdueme.com`, the
same platform as White River State Park's. Its robots.txt disallows only
`/wp-admin/`, so unlike the park it is asked for what the ingest wants
(`query` on the source, `tribePageUrl`): the "indianapolis" category, today to
60 days out, 50 a page, up to `maxPages` (5).

- **West Lafayette's listings.** The category also carries events tagged with
  both campuses: on 2026-10-26, 12 of its 24, mostly exam reviews in PHYS,
  WTHR and FRNY. A listing tagged with one of the source's `awayCategories`
  (`west-lafayette`) counts as `away` unless it is online (the graduate school
  panel on Zoom) or a place puts it on this campus, so 11 drop and 13 rows are
  planned.
- **Duplicates.** Seven of those 13 are on Purdue's calendar too, under other
  titles or times ("Grad School Prep Panel", the all-day "Halloween Crawl"),
  and collapse into Purdue's rows ([Duplicates](#duplicates)). What PurdueME
  adds is its own: Pizza with a Professor, the Free Food Fridays in the ET
  Atrium, Beyond the Track, a second study abroad drop-in, INDOT x Purdue.
- Times are its wall clock in Indianapolis, as the park's; descriptions are
  empty; the free food comes from the keyword matcher ("Free Food Friday",
  "Pizza with a Professor"), never from a cost.

## IU Indy athletics

`iu_athletics` reads `https://iuindyjags.com/calendar.ashx/calendar.ics?sport_id=0`,
the Jaguars' whole season as one iCalendar file (Sidearm), parsed with
`node-ical` like a student's own feed (`icsListings` in
`src/campusEventsIngest.mjs`, `normalizeIcsEvent` in `src/sharedEvents.mjs`).
Its robots.txt allows every path and asks for 30 seconds between requests; a
run makes one. On 2026-10-26 the file held 207 events, 62 of them in the next
60 days, 23 of those home games on campus (James T. Morris Arena, the IU
Natatorium, Michael A. Carroll Stadium).

- **Home games only, by location.** Every title names the team ("IU Indy Men's
  Basketball at Austin Peay"), wherever the game is, so this source is placed
  by its location alone (`placeFromLocation`): "Indianapolis, Ind., James T.
  Morris Arena" is kept as `place`; "Clarksville, Tenn." drops as `unplaced`
  and "Muncie, IN" as `away`. That is why IU's own calendar leaves out its
  athletics group ([What a row says](#what-a-row-says)).
- **Results leave the title.** Sidearm puts "[W]", "[L]", "[T]" or "[N]" in
  front of a played game's title; the row keeps the plain title, so a result
  never forks it. The description drops its first line, which repeats the
  title, and keeps the TV, streaming and ticket lines.
- **All-day meets** (a tournament, a swim meet) are date-only in the file.
  `node-ical` builds those at midnight in the server's own time zone, UTC on
  Render, so the date as written becomes midnight on the campus clock, ending
  the next midnight, whatever the time zone.
- Ids: the file's UID, `vcal_<game id>-iuindyjags.com`; the link is the game's
  page. Category `sports_fitness`, never free food unless the text says so.

## Campus Bord

`campus_bord` reads Campus Bord (campusbord.com), a student-run board where
clubs and offices post campus events and its moderators approve them, only with
`CAMPUS_EVENTS_CAMPUS_BORD` on (`on`, `1` or `true`; off by default). Its owner
agreed by 2026-12-04 to its approved events being listed here, on terms the
source keeps:

- **Once a day.** The moderators approve the day's new events by 11:00, so the
  board is read by a full run of its own at 11:15 on the campus clock
  (`CAMPUS_BORD_READ_AT` in `src/sharedEvents.mjs`): 16:15 UTC in winter,
  15:15 in summer. The in-process timer starts it
  (`SCHEDULED_JOBS_IN_PROCESS`, [scheduled-jobs-in-process.md](scheduled-jobs-in-process.md)),
  and an admin may start it from the admin overview's Campus Bord card ("Read
  now") once 11:15 has passed while no read has succeeded that day, for a day
  the timer missed (a deploy at 11:15) or whose read failed. A failed read does
  not count. The router holds the rule (`readCampusBord` in
  `src/routes/campusEvents.mjs`): it knows today's read from its own record,
  or after a restart from the newest `last_seen_at` among Campus Bord's rows,
  and two reads at once cannot both pass. The 6-hourly runs, the cron route
  and dry runs never ask for the board: they neither fetch it nor name it in
  their summary, and leave its rows as they are. Without the in-process timer,
  only an admin's hand reads it. Since Cloudflare challenges the read from
  Render, a GitHub workflow makes it instead
  ([Reading Campus Bord from GitHub](#reading-campus-bord-from-github)), under
  the same rule.
- **Credit and a link.** Every row reads "via Campus Bord" and links to its
  page on the board, `https://campusbord.com/event/<id>`, and `/events` points
  clubs to the board's submit page while its rows are listed
  ([campus-events-feed.md](campus-events-feed.md#campus-bord)).
- **The title, the time, the place and a short blurb.** The description is cut
  at a word within 280 characters (`descriptionMax`), the rest staying on the
  board, and its text never fills another source's row: when an official
  calendar lists the same event, that row wins the collapse and may take Campus
  Bord's end, place or category, never its description (`creditedText`). The
  organizer and the image are not shown.
- **Stopping.** Back to `off`, the next deploy stops the read; see
  [Turning Campus Bord on](#turning-campus-bord-on-owner) for removing the rows.

The request is the board's own "load more" call, one `POST` to
`/api/event/get/0/100/0` (`campusBordPageUrl`): every approved event not over
yet, soonest first, up to 100. On 2026-12-04 it answered 9. A board of 100 or
more reads as incomplete ("campus_bord has more than 1 page") rather than
costing a second request: a real run writes what it read and does not sweep
the source.

- **Times.** The board answers each listing's day and times as text on the
  campus clock: `date` "Dec 4" (with the year, "Jan 5, 2027", only when it is
  not the current one), `start` and `end` "7:00 PM", sometimes with a narrow
  no-break space before the PM. `campusBordListings` reads them as Indianapolis
  wall-clock times; an end at or before the start is the next day's.
- **Place.** A room or building in the location places a listing (`place`:
  "SL 165", "Campus Center 450A"); with nothing to place it ("North Hall
  Classroom 1107") it is kept on the board's word (`scope`); West Lafayette or
  another city in the location drops it (`away`).
- **Kind.** From the board's tags, the specific before Social: Career
  (`career`), Academic (`academic`), Sport (`sports_fitness`), Cultural, Art
  and Music (`arts_culture`), Social (`social`). Food, Purdue and IU name none.
- **Free food.** The keyword matcher, or the Food tag with "free" in the text,
  both rules that Jev's answer replaces with `CAMPUS_EVENTS_CLASSIFY` on: food
  may be sold at a free event.
- Ids: the board's own, a sha256 for a batch upload or a UUID for an event
  posted by hand. A series is one title from one organizer. The website files
  the rows under the Purdue pill, since the board lists Purdue's clubs so far;
  the iOS app lists them under All.

### Reading Campus Bord from GitHub

Cloudflare answers every read of the board from Render with its "Just a
moment..." challenge (403), with the key its owner gave us (`?key=` and a
browser's user agent, as the owner asked on 2026-12-07) or without it. On 2026-12-10
the same request got the challenge from our AWS box and from a Vercel Function
as well, and the board's JSON from four GitHub runners on four different IPs.
So `.github/workflows/campus-bord-read.yml` reads it, at 16:20 UTC every day
(11:20 in Indianapolis in winter, 12:20 in summer), or by hand with "Run
workflow":

1. `GET /api/internal/campus-events/campus-bord` answers the card's status.
   With Campus Bord switched off, every run stops there with a notice, never
   asking the board. A scheduled run stops there too unless `canRead` is true
   (not before 11:15, nor after that day's read); a run by hand goes on, as it
   forces the read.
2. One `POST` to the board, the same request `campusBordPageUrl` builds, with
   `CAMPUS_BORD_KEY` when the repo has it. No retry.
3. `POST /api/internal/campus-events/campus-bord` with the board's answer as
   the body: the same once-a-day check and full run as any other read
   (`readCampusBord`), which reads the answer in place of fetching the board
   (`relayedCampusBordListings`). A body that is not the board's JSON fails the
   source; the server never fetches the board itself on this route. A run by
   hand posts to `?force=1`, which skips the read time and the once a day.

A forced read is one more request to the board, outside the owner's once a day
after 11:00, so keep it for a missed or failed day. Only a read at or after
11:15 holds the day, so one forced earlier leaves that day's scheduled read,
of the events approved by 11:00, still to come.

Both routes take `CAMPUS_BORD_RELAY_SECRET` as a bearer token, and without it
set they answer the 404. With it set, the in-process timer leaves the board
alone, the admin card counts the workflow as the daily read, and Read now
points to the workflow. A failed run (the board's challenge, or the API refusing
the answer) fails the workflow, which GitHub emails about. GitHub runs
scheduled workflows from `main` only and may delay them by hours; the terms ask
only for after 11:00.

### Turning Campus Bord on (owner)

1. Make a secret with `openssl rand -hex 32`. On Render set
   `CAMPUS_EVENTS_CAMPUS_BORD=on` and `CAMPUS_BORD_RELAY_SECRET=<it>` and
   redeploy ("Save and deploy", or Manual Deploy > Deploy latest commit: a
   restart alone keeps the old settings). `CAMPUS_BORD_KEY` is no longer read
   there and can go.
2. Give the workflow the same secret and the board's key as repo secrets
   (Settings > Secrets and variables > Actions, or `gh secret set
   CAMPUS_BORD_RELAY_SECRET` and `gh secret set CAMPUS_BORD_KEY`, each asking
   for its value).
3. Once the workflow is on `main`, wait for 16:20 UTC, or force a read now
   from Actions > Campus Bord read > Run workflow (or `gh workflow run
   campus-bord-read.yml`). Its log
   prints Campus Bord's line of the run, Render's log line ends with
   `campus_bord=<rows>`, the admin card says what it found, and `/events` lists
   the rows as "via Campus Bord" under Purdue, with the line pointing clubs to
   the board.

Without the relay secret, the server reads the board itself, by the in-process
timer at 11:15 (`SCHEDULED_JOBS_IN_PROCESS`, whose boot line `[scheduled-jobs]
...` then ends with "Campus Bord's daily read at 11:15 in Indianapolis, next
HH:MM UTC") or by Read now; that works only once Cloudflare lets Render through.

Back to `off`, the reads stop (the workflow's runs then stop at the status
check) and the rows age out of every read within 26 hours; `delete from
campus_events where source_key = 'campus_bord';` removes them at once. If the
board's owner asks us to stop, do both, and disable the workflow.

## Downtown events

Issue #30's first source beyond campus is White River State Park's events
calendar (its section in [shared-campus-events.md](shared-campus-events.md)
has the URL, robots.txt and terms): the Indiana State Museum and its IMAX, the
Indianapolis Zoo, the Eiteljorg, the NCAA Hall of Champions, Military Park and
the Canal Walk. Its rows are `venue_kind` `downtown` with `source_key`
`wrsp_events`, so the read labels them "Downtown" and gives them a pill of
their own ([campus-events-feed.md](campus-events-feed.md#downtown-events)).

`CAMPUS_EVENTS_DOWNTOWN` (`on`, `1` or `true`; off by default) turns it on,
and, with `CAMPUS_EVENTS_LIBRARY` on as well, the Central Library
([The Central Library](#the-central-library)).
With it off the ingest neither fetches a downtown source nor names one in its
summary, and every read leaves their rows out, so a run and its answer are
what they were before the sources existed.

### The Central Library

`indypl_central` reads the Indianapolis Public Library's calendar file for its
Central Library, only with `CAMPUS_EVENTS_LIBRARY` on as well as the downtown
switch: on 2026-10-18 the owner held this feed for a permission email to the
library, so it stays off until the library has said yes (README's environment
table). The file is Communico's "Subscribe" feed (40 E. St. Clair Street, 1.8
km from campus): `https://attend.indypl.org/feeds?data=<base64 JSON>`, the JSON
naming location 1590, the ages "Adults" and "Teens" (the owner's call: no
children's programs), and 60 days (`communicoFeedPath` in
`src/sharedEvents.mjs`). robots.txt blocks only its search pages; no key, and
no reuse terms found. On 2026-10-26 it held 96 teen and adult events (130 for
every age): author talks, the Indy Cinema Series, writing and conversation
circles, STEM and technology workshops, teen hangouts.

- Each event is placed by its coordinates (GEO, 1.8 km out: `near`) and is
  `venue_kind` `downtown`, labeled "Downtown" under the Downtown pill like the
  park's.
- The file has no URL per event, so the link is the event's page,
  `https://attend.indypl.org/event/<UID>` (the source's `eventUrl`). The
  location reads "Central Library", the library's dangling " - " dropped.
- A weekly program ("Explore STEM + More", 14 times in 60 days) is one series,
  listed once at its next occurrence.
- Free food comes from the keyword matcher alone, which reads "Bring your
  favorite snacks" as food; with `CAMPUS_EVENTS_CLASSIFY` on, Jev's answer
  replaces it.

### What a downtown row says

| Column | Rule |
|---|---|
| `dedupe_key` | `wrsp_events:<post id>`, one per occurrence. |
| `series_key` | `wrsp_events:` and a hash of the venue and the folded title: the two Twilight Tales nights at the Indiana State Museum are one series, listed once. |
| `starts_at`, `ends_at` | `start_date` and `end_date` read as Indianapolis wall-clock times. The site's zone is set to "UTC+0" and every listing repeats its local time as `utc_start_date`, so the "UTC" fields are ignored: Día de Muertos at the Eiteljorg, "2026-10-24 10:00:00", starts at `2026-10-24T14:00:00.000Z`. An all-day listing runs from local midnight to the last second of its last day. |
| `location` | The venue, its street address and its city ("Indiana State Museum, 650 West Washington Street, Indianapolis"), or the venue alone without an address (the Canal Walk). |
| `description` | The organizer's text alone: the page's empty date line, its RSVP and ticket buttons, and the venue, price and "Add to calendar" blocks are dropped. |
| `venue_kind` | `downtown`, unless the listing is online (`is_virtual`). |
| `free_food` | Never from free entry, the "Free Event" category or a cost of "Free", even with food in the listing: on 2026-10-24 that rule would have marked the Book Fair (sweet treats from its vendors), the MLK Day free admission (it collects for Gleaners Food Bank) and Trail & Treat. Only the keyword matcher counts, or Jev's answer with classification on. |
| `category` | From the park's categories that name a kind, in this order: Charity (`service`), Run and Indianapolis Indians (`sports_fitness`), Concert, IMAX, Eiteljorg and Indiana State Museum (`arts_culture`), Community Event (`social`). The zoo, the NCAA Hall of Champions and "Free Event" give none. |
| `open_to_all` | `false` for a members-only title, as on every source; NULL otherwise. |

The fetch keeps the listings from today on the campus calendar to 60 days out
(`days` in `SOURCES`, `src/sharedEvents.mjs`), the window a query string would
have asked for. The Indianapolis filter then keeps a listing with Indianapolis
in its venue's address (`place`) or nothing to place it (`scope`), and drops
one naming another city (`away`).

### The downtown dry run

With the switch on, the dry run above reads the park too and names it last in
`sources`. On the listings of 2026-10-24 (`test/fixtures/campus-events-wrsp.json`),
read at 17:30 in Indianapolis:

```json
{ "key": "wrsp_events", "enabled": true, "ok": true, "complete": true, "pages": 1, "error": null,
  "listings": 19, "skipped": 0, "keptBy": { "place": 18, "scope": 1 }, "droppedBy": {}, "merged": 0, "rows": 19 }
```

`totals.venueKinds.downtown` is 19, and none has free food.

The list comes in start order, so one longer than its one robots-allowed page
is still read whole while that page runs past the 60 days
(`tribePageRunsPastWindow` in `src/campusEventsIngest.mjs`). It has been
longer since 2026-11-24, when the park moved its old Indianapolis Indians home
games to the 2027 season: 97 listings on 2026-11-30, the first page of 50
running to June 10. Before it was read that way, every run from 18:41 UTC
that day logged `wrsp_events=failed`, still wrote the park's rows and never
swept them.
`complete: false` with "wrsp_events has more than 1 page" now means the 60
days alone hold more than 50 listings, or the page came out of start order: a
real run writes the ones it has and does not sweep the source, and its log
line says `wrsp_events=failed (has more than 1 page)`.

### Before README step 49

Step 49 (`db/supabase-campus-events-downtown.sql`) widens the `CHECK` on
`venue_kind`. Until it has run, every downtown row fails that check, and the
batch it is in with it. So with the switch on, a real run first upserts one
downtown row on its own:

- When `campus_events_venue_kind_check` refuses it (Postgres 23514), the run
  leaves the downtown source out: none of its rows are written and it is not
  swept; its summary entry has `ok: false`, its `error` and `schemaMissing:
  "db/supabase-campus-events-downtown.sql"`; the totals count what is written;
  the route's log line says `wrsp_events=skipped`; and the server logs one
  warning (not sent to Sentry):
  `[campus-events] wrsp_events left out: campus_events does not allow venue_kind 'downtown' until db/supabase-campus-events-downtown.sql (README step 49) has run: run it in the Supabase SQL Editor.`
  Every other source is written and swept as before, and the run answers 200.
- When it is written, the run writes every row, that one again.
- Any other refusal fails the run, as a failed write always does.

A dry run touches no database, so it plans the downtown rows either way.

### Turning downtown on (owner)

1. Run `db/supabase-campus-events-downtown.sql` in the Supabase SQL Editor
   (README step 49). It writes no rows and is safe to rerun.
2. Set `CAMPUS_EVENTS_DOWNTOWN=on` on Render and redeploy.
3. Run the dry run above and read the `wrsp_events` entry and its rows.
4. Start a real run with the same curl without `?dryRun=1`, or wait for the
   next cron tick. Its summary should show `wrsp_events` with `ok: true` and
   `swept`. Then open `/events`: the park's events read "Downtown", under a
   Downtown pill.

Back to `off`, the next deploy stops the fetch and hides the rows from every
read. They stay in the table, since a source that is not fetched is not
swept; `delete from campus_events where source_key = 'wrsp_events';` removes
them.

The Central Library, once the library has answered the permission email:

1. With downtown on, set `CAMPUS_EVENTS_LIBRARY=on` on Render and redeploy.
2. Run the dry run and read the `indypl_central` entry: about 96 rows, every
   one `near`, `venue_kind` `downtown`.
3. The next run writes them; `/events` lists them as "Downtown" with the park's.

Back to `off`, the fetch stops and the rows age out of every read within 26
hours; `delete from campus_events where source_key = 'indypl_central';` removes
them at once.

## Jev classification

Off by default. With `CAMPUS_EVENTS_CLASSIFY=on` and `TYPESAFE_API_KEY` set,
each real run asks Jev, TypeSafe's decision model (`src/campusEventsClassify.mjs`
over `src/jevClient.mjs`), four questions about every listing it holds no
current verdict for, and combines the answers with the rules above. `shadow`
asks and stores the same verdicts but changes no column, so they can be read
before they count. With the switch on and no key, the server says so once at
boot and the ingest keeps to its rules. Classify at ingest, never at read: the
Events and Free Food reads only see the stored columns.

### What Jev reads and answers

The state is the listing's own public text as named fields: `title`,
`location`, `starts` (campus time) and `description` (cut at 1,500
characters). Nothing about any student is sent, and the Privacy page names
TypeSafe for this. The questions are `EVENT_QUESTIONS`:

| Key | Type | Asks |
|---|---|---|
| `category` | choice | The main kind of event, with the `category` keys except `deadline`. |
| `free_food` | noul | Attendees are offered food or drinks at no cost. |
| `where` | choice | Where it takes place, with the `venue_kind` keys. |
| `open_to_all` | noul | A student who is not a member of the organizing group could show up. |

The model is pinned (`JEV_MODEL`, `jev-1.13.0`), never an alias: `jev-latest`
moves when TypeSafe ships, and the thresholds were tuned on this version.

### How the answers combine with the rules

| Column | With a verdict (`THRESHOLDS`) |
|---|---|
| `free_food` | The source's own word stays true. Otherwise Jev's `free_food` at 0.7 or above: Jev stands in for the keyword matcher, which reads the same text. |
| `open_to_all` | A rule's `false` (a practice, a rehearsal) stays. Jev under 0.2 makes it `false`, at 0.8 or above `true`; in between the rule's answer stands. A deadline is left alone. |
| `category` | A deadline stays. An empty one takes Jev's pick at a probability of 0.7 or more; the source's is replaced at 0.9 or more. |
| `venue_kind` | Only an `unknown` one, and only to `online` or `elsewhere` at 0.9 or more. Jev never says `indy_campus` here. |

The thresholds come from the evals of 2026-10-18: Jev on the 305 rows a run
plans with BoilerLink on (Purdue 40, IU 194, BoilerLink 71) against the rules,
and on 170 BoilerLink listings against their organizers' tags.

- Free food at 0.7 added the free food the rules missed ("enjoy some free
  Caribou Coffee", "coffee and cookies", "grab some coffee") and took none
  away: every free food row that day rested on the source's own word, which
  Jev cannot see (a "Free food" tag, a "Brunch" tag on a free event). Between
  0.5 and 0.7 sat a brown bag talk, a chili cook-off and a staff luncheon.
- Under 0.2 on `open_to_all` were only an instructors' monthly meeting, a staff
  luncheon and a faculty and staff lunch, which are now not listed. Practices
  and rehearsals scored 0.19 to 0.33; the title rule already has them.
- The category replacements at 0.9 were all right or defensible: ten "1:1
  Workshops: Mental Well-being" from academic to wellness, a "Campus Cleanup"
  from wellness to service. Fills under 0.7 changed when the order of the
  options was reversed.
- `where` put 60 of 100 West Lafayette events on this campus and the downtown
  Westin `elsewhere` at 0.86, so it only ever fills an `unknown` venue.
- Two identical runs over the 234 Purdue and IU rows moved the free food
  probabilities by 0.003 on average and flipped no decision; reversing the
  options flipped one free food answer that sat on the line (0.68 against 0.70).

Of those 305 rows, turning it on changes: free food on 3 more (Honors House
Coffee, an office hours with coffee and cookies, Coffee & Careers); 3 rows
closed, so no longer listed (the three above); `open_to_all` from NULL to
`true` on 27; 50 categories; no venue.

### Which rows are asked

A row whose stored `classifier` answers the same `content_hash`, under today's
`JEV_MODEL` and questions (`classifier.questions` is a hash of them), reuses it:
its columns are refined again from the stored answers, so changing a threshold
asks nothing. Every other row is asked: a new listing, an edited one (the
trigger in `db/supabase-campus-events.sql` clears a verdict when the text
changes without a new one), or one answered by another model or other
questions. Rows go soonest first, 4 at a time, at most 400 a run
(`CLASSIFY_MAX_ROWS`) and for at most 90 s (`CLASSIFY_BUDGET_MS`); what is left
is asked on the next run. On 2026-10-18 a call took about 0.2 s, so a first run
over 305 rows asks for about 15 s.

A call that fails after its retries (429, 529, a 5xx, a timeout: three retries
with backoff) leaves its row to the rules, without a verdict, until the next
run. A bad key or a malformed question (401, 422) stops the asking at once, as
do five failures in a row; the run goes on and writes the rules' rows, and the
server logs why. Only a failed read of the stored verdicts fails the run, as a
failed write would. Rows with and without a verdict are upserted in separate
batches, so a row asked in vain never erases a stored verdict.

A real run's answer carries `classify`: `mode`, `model`, `rows`, `reused`,
`asked`, `answered`, `failed`, `deferred` (left for the next run), `stopped`
(`row cap`, `time budget`, `Jev error: ...`, `5 failed calls in a row`, or
null), `inputTokens`, `changed` (rows per column the verdicts changed, or in
shadow would change), `examples` (up to 20 of those changes) and `durationMs`.
The server log line ends with `jev on: N reused, N asked, N failed, N left for
the next run`.

### Turning Jev on (owner)

1. Create a key at [console.typesafe.ai/keys](https://console.typesafe.ai/keys)
   and set `TYPESAFE_API_KEY` on Render.
2. Set `CAMPUS_EVENTS_CLASSIFY=shadow` and redeploy. The next run (or one
   started with the curl above, without `?dryRun=1`) asks about every row and
   stores the verdicts without changing a column; its `classify.changed` and
   `examples` say what `on` would change.
3. Read the stored verdicts, then set `CAMPUS_EVENTS_CLASSIFY=on` and redeploy.
   The next run applies them without asking again.

```sql
select title, free_food, open_to_all, category, venue_kind,
       classifier->'answers'->'free_food'->>'p' as free_food_p,
       classifier->'answers'->'open_to_all'->>'p' as open_p,
       classifier->'answers'->'category'->>'choice' as jev_category
from campus_events
where classifier is not null
order by (classifier->'answers'->'free_food'->>'p')::numeric desc
limit 50;
```

Back to `off`, the next run writes the rules' answers; the stored verdicts
stay, and turning it on again reuses them.

Cost: about 1,240 input tokens a row at $0.042 per million, so a full pass over
305 rows is about $0.016, and later runs ask only about new and edited
listings, well under a dollar a month.

### Changing the model or the questions

Re-run an eval like the one of 2026-10-18 first (issue #30 has the method and
the numbers), then change `JEV_MODEL`, `EVENT_QUESTIONS` and `THRESHOLDS`
together in one change. A verdict records the model and a hash of the
questions, so the next runs ask again about every row, 400 a run, and verdicts
of two versions are never mixed.

## Known limits

- Without Jev, free food a listing offers without the matcher's words or a
  free flag ("enjoy some free Caribou Coffee") is missed. With it on, Jev
  reads the text, but not a source's tags: a tag it cannot see still counts
  through the source's own word.
- An Indianapolis club's away game is kept (`venue_kind` `elsewhere`), and an
  event whose start moves by an hour on a source without stable ids becomes a
  new row (the old one is swept on the next complete run).
- A multi-day LiveWhale event (an exhibit running for weeks) is one row
  spanning only the days inside the 31-day window, so its start moves forward
  with each run and its end is the window's. Localist's `distinct=true` gives
  the same "next occurrence" view of a recurring event.
- IU Indianapolis's own events are open to Purdue Indianapolis students (the
  owner's call on #30, 2026-10-18); the rows carry `source_key = 'iu_events'`,
  and the read path labels them "IU event" to say where they come from.
- Each source is ingested in full every run. At today's volumes that is 11 page
  requests with Engage off (Purdue's calendar, IU's 7 pages, PurdueME and the
  Jaguars' file) and about 25 more with it on, one more for the park with
  `CAMPUS_EVENTS_DOWNTOWN` on, and one for the Central Library with
  `CAMPUS_EVENTS_LIBRARY` on too. Campus Bord is the exception: one request,
  in its own run once a day.
- Campus Bord's text carries no end date, and the board dates an event under
  way since an earlier day as today, so a listing over several days reads as
  one day, today's while it runs.
- Read once a day, Campus Bord's rows are about 24 hours old at each read, and
  the read path hides a row 26 hours after the run that last saw it. A daily
  read that fails or never runs leaves them unlisted from 13:15 in
  Indianapolis the next day until Read now or the following day's read.
- White River State Park is read as its one robots-allowed page, the 50
  soonest listings over two years (27 on 2026-10-24, 97 on two pages on
  2026-11-30). That page holds all of the 60 days while it runs past them;
  should the 60 days alone outgrow it, the source reads as incomplete and is
  not swept, and reading past it would take the park's leave for a query
  string.
- The park's free admission days (MLK Day, the NCAA Hall of Champions' Free
  Day) are listed as events, without free food.

## Tuning

Constants at the top of `src/campusEventsIngest.mjs` (`PAGE_DELAY_MS`,
`PAGE_TIMEOUT_MS`, `MAX_PAGES`, `UPSERT_BATCH_SIZE`) and the source table in
`src/sharedEvents.mjs` (`SOURCES`: the Localist window of 120 days, the LiveWhale
window of 31 days, the athletics, PurdueME and the park's windows of 60 days).
`MAX_PAGES.tribe` stays 1: a second page needs the query string the park's
robots.txt disallows; a source's own `maxPages` (PurdueME's 5) overrides its
platform's. The Events Calendar's paging also ends at a page that runs past
the window, since its list is in start order. `MAX_PAGES.ics` is 1: a
calendar file is one request. `MAX_PAGES.campusbord` is 1, and
`CAMPUS_BORD_READ_AT` sets the one read a day its owner asked for.
`complete: false` with "more than N
pages" means a source outgrew its page cap. The cron's `pg_net` timeout is 180
seconds. A run with Engage off took 14 s on 2026-10-17; with it on a run reads
about 24 pages a second apart, so it should still finish well inside that.
Jev's model, thresholds, row cap, time budget and concurrency are the
constants at the top of `src/campusEventsClassify.mjs`.
