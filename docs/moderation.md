# Reporting and moderation

How students report what other students post, and how an admin works the
queue (issue #192). A student can report a board post or reply, a lost and
found item, a guide recommendation, a study group, a marketplace listing, or
another user. Every report lands in one admin queue at `/admin/reports`, where
an admin opens the content, takes it down if it breaks the rules, and resolves
or dismisses the report. The Terms promise human moderation; the working
expectation is that every open report is looked at within 24 hours, and each
new report emails the abuse inbox so that does not rest on someone remembering
to open the queue (see [New report alerts](#new-report-alerts)). Anything
urgent, or anything the app cannot express, goes to `abuse@boilerindy.app`
(the Support page, `/support`, says so).

A student can also block another student. A block works both ways: the two
stop seeing each other's content, matches and connection requests everywhere
(see [Blocking users](#blocking-users)).

New marketplace photos can be held for an admin before other students see
them, behind `MARKETPLACE_PHOTO_REVIEW` (issue #504): an admin approves or
rejects them at `/admin/photos` (see [Photo review](#photo-review)).

## Tables

`db/supabase-report-and-block.sql` (README "Database setup" step 38, needs step
1 only) creates two tables. RLS is on and there are no policies: only the
server, with the service-role key, reads or writes them.

- `content_reports`: one row per reporter per target (`unique (target_type,
  target_id, reporter_id)`). `target_type` is one of `board_post`,
  `board_reply`, `lost_found`, `guide`, `study_group`, `marketplace`, `user`;
  `target_id` is the row's id in that type's table, with no foreign key, so a
  report outlives a purged target. `reason` is one of the reasons below,
  `details` free text up to 500 characters, `status` one of `open`, `resolved`,
  `dismissed`, and `resolved_at` and `resolved_by` record who closed it and
  when. A closed report is deleted 12 months after that, an open one never
  (see [What the Privacy page says](#what-the-privacy-page-says)).
- `blocked_users`: one row per block (`blocker_id`, `blocked_id`,
  `created_at`), primary key on the pair and no self-block. The server applies
  each row in both directions (see [Blocking users](#blocking-users)).

Until step 38 runs nothing breaks: `POST /api/reports` answers
`503 content_reports_schema_missing` for everything but a marketplace listing,
whose report keeps working through `marketplace_reports`, the admin Reports
page shows that reporting is not set up yet, the block routes answer
`503 blocked_users_schema_missing`, and every list reads as if nobody had
blocked anyone.

## Reasons

`src/contentReports.mjs` owns the list and the website reads it from there
(`src/marketplace.mjs` re-exports it), so a form can never offer a reason the
server refuses:

| Reason | Label on the website |
|---|---|
| `spam` | Spam |
| `scam` | Scam or fraud |
| `harassment` | Harassment |
| `prohibited` | Prohibited content |
| `other` | Something else |

`REPORT_TARGETS` in the same module maps each target type to its table, the
column that names its author (`creator_id` for study groups, `id` for a user,
`user_id` everywhere else), whether the table soft-deletes, and the column the
queue shows as its title.

## POST /api/reports

The one report route for every surface. Signed in; limited by `report`
(20 an hour per user, see [RATE_LIMITS.md](RATE_LIMITS.md)).

```json
{ "targetType": "board_post", "targetId": "<uuid>", "reason": "harassment", "details": "optional, up to 500 characters" }
```

| Answer | When |
|---|---|
| `200 { "ok": true }` | The report was filed. |
| `200 { "ok": true, "duplicate": true }` | This student already reported this target; nothing changed. |
| `400` "Choose what you are reporting." | `targetType` is missing or not one of the seven. |
| `400` "That id is not valid." | `targetId` is not a UUID. |
| `400` "Choose a reason for the report." | No `reason`. |
| `400` "Reason must be one of: spam, scam, harassment, prohibited, other." | Any other reason. |
| `400` "You cannot report yourself." | `targetType` is `user` and the id is the caller's. |
| `404` "That content is no longer available." | No such row, or it was taken down (soft-deleting tables are read live only). |
| `400` "You cannot report your own content." | The caller wrote it. |
| `401` | Not signed in. |
| `429` "Too many reports. Please try again in an hour." | Over the `report` limit. |
| `503 content_reports_schema_missing` | Step 38 has not run (not for a listing, above). |
| `500` "Could not send the report. Please try again." | Any other database failure. |

No answer names the author of anything, so reporting an anonymous board post
reveals nothing about who wrote it.

A new report (never a duplicate) also raises the alert email described under
[New report alerts](#new-report-alerts), after the answer has gone out. The email
never changes the answer.

## Marketplace listings

A listing has its own report route from before #192, `POST
/api/marketplace/:id/report` (`board-write` limit), with the same body shape
the marketplace always took (`reason`, optionally `details`, or the flattened
`other: <details>` string) and the same answers. A listing report through
either route goes through `recordListingReport` in `src/marketplaceReports.mjs`,
which writes both tables:

- `marketplace_reports` (`reason: details` in one column), which drives the
  automatic hide: at three distinct reporters the listing is hidden until an
  admin un-hides it or takes it down from Deleted content, "Hidden listings"
  (#204). A second report by the same student is a duplicate and is not
  counted. A row older than 12 months is deleted (see [What the Privacy page
  says](#what-the-privacy-page-says)), so the three reporters have to fall
  within a year; a listing that was already hidden stays hidden, and the
  "Hidden after N reports" count the seller and the admin see falls with the
  rows.
- `content_reports` (`target_type` `marketplace`), which puts the report in
  the queue. A duplicate queue row is ignored (an un-hide clears
  `marketplace_reports`, not the queue), and so is a missing table before
  step 38 runs.

## The admin queue

`src/routes/adminReports.mjs`, admin only.

`GET /api/admin/reports?status=open` lists up to 200 reports in one status
(`open` by default, or `resolved` or `dismissed`), newest first:

```json
{
  "reports": [
    {
      "id": "<uuid>",
      "targetType": "board_post",
      "targetId": "<uuid>",
      "reason": "harassment",
      "details": "names a classmate",
      "status": "open",
      "createdAt": "2026-09-27T10:00:00.000Z",
      "reporter": { "id": "<uuid>", "displayName": "Riley" },
      "target": { "title": "Selling my notes", "authorId": "<uuid>", "authorName": "Avery", "deleted": false, "hidden": false }
    }
  ]
}
```

`target` is the reported row as the queue sees it: the title (a reply's body,
a user's display name), the author, whether it was taken down (`deleted_at`
set) and, for a listing, whether reports hid it. It is `null` once the row is
gone for good, or while that feature's table is not installed. A status other
than the three answers `400` "Status must be open, resolved or dismissed."

`PATCH /api/admin/reports/:id` with `{ "status": "resolved" }` or
`{ "status": "dismissed" }` (`admin-write` limit) closes an open report and
records who closed it and when: `200 { "ok": true, "status": "resolved" }`,
`400` "Status must be resolved or dismissed." for anything else, `404` "No open
report with that id." when the report is already closed or does not exist.
Failures on both answer `content_reports_schema_missing` or `500` "Could not
load the reports. Please try again."

### Working a report

On `/admin/reports` each report shows the type, the content, the reason and
details, who reported it and how long ago; one older than a day is marked.

- **Open** previews the live content through `GET
  /api/admin/content/:type/:id` (board posts, lost and found items, guide
  recommendations, study groups and listings). A reply's text and a user's
  name are shown inline instead.
- **Take down** soft-deletes the content through the type's own `DELETE`
  route, or `POST /api/admin/hidden/marketplace/:id/takedown` for a listing,
  so it lands in Deleted content and can be restored. Replies and users have
  no takedown here.
- **Resolve** closes a report that was acted on; **Dismiss** closes one that
  needed nothing. Taking content down does not close its report.

There is no admin block: an admin's tools are the takedown and the queue.

## New report alerts

Each new report emails `abuse@boilerindy.app`, the address the Support page and
the Terms publish for reports, so the 24 hour look at `/admin/reports` does not
depend on someone remembering to open it. It is the timely response App Store
Guideline 1.2 asks of an app with user generated content. The code is
`src/reportAlerts.mjs`; the message is `contentReportAlertEmail` in
`src/email.mjs`.

**When.** After `POST /api/reports`, or the marketplace's own `POST
/api/marketplace/:id/report`, has saved a report and answered. A duplicate
(`{ "ok": true, "duplicate": true }`), a refusal, a missing target and a failed
save send nothing.

**What the message holds.** The target type as the queue names it (Board post,
User, and so on), the reason, the reporter's note folded to one line and cut to
200 characters, and a button to `/admin/reports` on `CLIENT_APP_URL`. Nothing
else: not the reporter's name, email or id, not the author, not the content. A
forwarded copy shows nothing the queue would not show an admin. The note is
escaped, so it cannot add markup or HTML links to the message (a mail client may
still make a plain web address in it clickable, so treat one the way you would in
the queue). The Privacy page says the same in the Resend line of "Who we share
data with" (`boilerindy-react/src/pages/Privacy.tsx`, pinned by `Privacy.test.tsx`),
so whatever this message gains, change that sentence and the page's date with it.

**Best effort.** The route answers first and never waits for the email. When
the send fails, it is logged as `[report-alert] could not send the new-report
email: ...` (a `console.error`, which Sentry picks up). When Resend is not
configured, `sendEmail` logs its usual `[email] ... skipping email` warning
instead. A hung request or a thrown error is the same. In every case the report
stays saved and the answer is unchanged. A failed send is not retried: the
queue still lists the report, and the next alert says how many arrived.

**Volume.** Resend's free plan allows 100 emails a UTC day, and the sign-in
codes share that quota (`login-code-mail` in [RATE_LIMITS.md](RATE_LIMITS.md)
caps them per account for the same reason), so a flood of reports must not
become a flood of mail. The alerts are spaced out in process:

- The first report after a quiet spell is mailed at once.
- Reports that arrive during the next 5 minutes wait, and go out together as
  one follow-up with the count, listing the first five.
- While reports keep arriving, the gap before the next message doubles: 5, 10,
  20, 40, then 60 minutes at most. A gap that ends with nothing waiting resets
  the next one to 5 minutes.
- A failed or skipped send still uses up its gap, so a failing provider is not
  hit by every report.

A report every minute for a whole day therefore sends 27 emails (at minutes 0,
5, 15, 35, 75, then hourly) and still announces every report, where a flat 5
minute gap would send 288. The limits on reports themselves (`report`, 20 an
hour per student; `board-write` for the marketplace route) are separate. The
state is in memory, per API instance: a restart starts afresh, and a follow-up
still waiting for its gap to end is lost with the process, while the report is
not.

**Setting it up.** Nothing to add on Render. The alerts use the
`RESEND_API_KEY` and `RESEND_FROM` that the sign-in codes already need, are sent
from `RESEND_FROM` with replies going to `MAIL_REPLY_TO`, and link through
`CLIENT_APP_URL`. The inbox is fixed in code (`REPORT_ALERT_INBOX`), so
`abuse@boilerindy.app` has to stay a live Cloudflare email route. There is no
switch; the cap above is the limit, and Cloudflare's routing or a mail filter
is the way to redirect or mute it.

## Blocking users

A block works both ways. Once either student blocks the other, neither sees
the other's board posts and replies, lost and found items, guide
recommendations, study groups or marketplace listings, neither appears in the
other's matches or connections, and neither can send the other a connection
request. Blocking also deletes the pair's `connections` rows in both
directions, so an accepted connection or a pending request ends with it;
unblocking does not bring them back. A student can block up to 500 users.

The routes are in `src/routes/blocks.mjs`. All of them need a signed-in
student, and the three writes are limited by `user-write` (see
[RATE_LIMITS.md](RATE_LIMITS.md)).

| Route | Answers |
|---|---|
| `GET /api/me/blocks` | `200 { "blocks": [{ "userId", "displayName", "createdAt" }] }`: the users the caller blocked, newest first. Blocks by other people take effect but are never listed. |
| `POST /api/me/blocks/:userId` | `200 { "ok": true }`, also for a repeat; `400` "You cannot block yourself."; `404` "User not found."; `400` "You have reached the limit of blocked users." |
| `POST /api/me/blocks/content/:targetType/:targetId` | Blocks whoever wrote the content: `200 { "ok": true }`; `400` "You have reached the limit of blocked users."; `400` "Anonymous posts cannot be blocked. Report it instead."; `404` "Not found." for a type other than `board_post`, `board_reply`, `lost_found`, `guide`, `study_group` and `marketplace`. |
| `DELETE /api/me/blocks/:userId` | `200 { "ok": true }`, also when there was no block. |

All four answer `503 blocked_users_schema_missing` before step 38 runs and
`500` "Could not update your blocked users. Please try again." on any other
database failure. A malformed id gets the `404` envelope.

Only friend matching shows user ids; no list of posts names its authors. So
a post is blocked by the post: the by-content route looks the author up on the
server, through the type's table and author column in `REPORT_TARGETS`. It
answers `200 { "ok": true }` whether the content still exists, is the caller's
own or was blocked, so the answer says nothing about who wrote what.

**Anonymous posts cannot be blocked** (owner decision, 2026-09-27). The Blocked
users list names everyone on it, so blocking the author of an anonymous board
post or reply would unmask them. Those answer `400` and are reported instead.
A block made any other way still hides that person's anonymous posts, because
the filter reads `user_id`, which an anonymous post keeps on the server.

### How the lists apply a block

`loadBlockedIds(supabase, userId)` in `src/blocks.mjs` reads every
`blocked_users` row the caller is on either side of, in one query, and returns
the other users as a set. Each list passes that set to
`excludeBlocked(query, column, blocked)`, which adds
`.not(column, 'in', '(...)')` to the query itself, so a page is still a full
page and `hasMore` stays exact. The set is applied on:

- the board: `GET /api/board/posts` (the posts and the reply previews under
  them) and `GET /api/board/posts/:id/replies`, on `user_id`;
- the lost and found, guide and marketplace lists, on `user_id`; a listing's
  detail answers `404` "Listing not found." across a block;
- both study group lists, on `creator_id`;
- friend matching: matches and the connections list skip the other user, and
  `POST /api/connections` gives its usual `{ "ok": true, "status": "pending" }`
  without writing anything (`canReceiveFriendRequest` refuses a blocked pair).

Before step 38 runs the set is empty, so every list works as before. Any other
failure to read it fails the list rather than show a blocked user's content;
lost and found answers its empty `unavailable` list. A post's `replyCount`
still counts replies from blocked users, whose text the thread leaves out.

## What the Privacy page says

The "Reports and blocking" section of the Privacy policy
(`boilerindy-react/src/pages/Privacy.tsx`, pinned by `Privacy.test.tsx`) and the
Delete account page (`boilerindy-react/src/pages/DeleteAccount.tsx`, pinned by
`DeleteAccount.test.tsx`) make promises that only this code can keep, so change
them together. The ones that
live in the schema and the routes are pinned by `test/reportsPrivacy.test.mjs`,
and the retention window by `test/retentionJobs.test.mjs`; each fails when one
stops being true:

- **What a report stores.** The target type and id, the reason, the note (up to
  500 characters), the time and the reporter's account, in `content_reports`; a
  listing report is also written to `marketplace_reports`, which drives the
  automatic hide.
- **Who reads it.** Admins only. The queue at `/admin/reports` shows the
  reporter's display name; the alert email (see [New report
  alerts](#new-report-alerts)) holds the type, the reason and the note and
  nothing else. No route a student can call returns who filed a report: the
  owner of a hidden listing is shown a count (`reportCount`), not reasons,
  notes or reporters.
- **How long a report is kept.** An open report stays until an admin resolves
  or dismisses it, and a closed one is deleted 12 months later by the
  `boilerindy-retention-content-reports` job in `db/supabase-retention.sql`
  (README "Database setup" step 51, daily; it counts from `resolved_at` and
  never touches an open report). The counter behind a listing's automatic hide
  goes at 12 months too (`boilerindy-retention-marketplace-reports`), since it
  holds the same reporter and note. No server code deletes a report. A report
  also goes with the account that filed it (`reporter_id` is `ON DELETE
  CASCADE` on both tables) and outlives the content it was about (`target_id`
  has no foreign key).
- **Blocks.** A block goes when its owner unblocks (`DELETE
  /api/me/blocks/:userId`) and when either account is deleted (both columns of
  `blocked_users` cascade). Nothing tells the blocked student.
- **On account deletion.** The Delete account page lists the reports a student
  filed and the students they blocked among what goes (both cascade from
  `users`), and names a report filed about the deleted account or its posts as
  the one thing that stays, until an admin closes it and for 12 months after
  (`target_id` has no foreign key, so deleting the account does not reach it).

To change how long reports are kept, change the interval in both jobs, the
"12 months" in the Privacy sentence and in the Delete account page's "What we
keep" with their pins in `test/retentionJobs.test.mjs`, the word in the
retention bullet above, and the Privacy page's "Last updated" date.
Re-run `db/supabase-retention.sql` in the SQL Editor afterwards: the jobs are
not applied by a deploy, and a job that is not scheduled deletes nothing, so
the policy would promise a deletion that never happens.

## What a client needs to call

The website and the native app (boilerindy-app#59) call `POST /api/reports`
with the target type and id of whatever the student is looking at, and show
the answer's message on a `400` or `404`. A `duplicate` answer reads as
success. Only admins call the queue routes.

To block, a client calls `POST /api/me/blocks/content/:targetType/:targetId`
with the same type and id it would report, or `POST /api/me/blocks/:userId`
where it holds a user id (friend matches, connections and requests), then
reloads the list it came from. An anonymous post offers Report only. Settings
lists `GET /api/me/blocks` with an Unblock for each row.

Every row a client offers these on says whether it is the student's own:
`isMine` on board posts and replies, guide recommendations, study groups and
listings, `isOwner` on lost and found items. Board posts and replies also
carry `anon` (replies since #192 PR 3, including the one `POST
/api/board/posts/:id/reply` answers with), so a client can leave Block out on
an anonymous one. None of them carries the author's id.

## On the website

`hooks/useReportAndBlock.tsx` in `boilerindy-react/` holds both actions for
every page, so a new surface only places the buttons.

- **Report** appears on every board post and reply, lost and found item, guide
  recommendation, study group and marketplace listing that is not the
  student's own, and as **Report user** on friend matches and connections. It
  opens the report dialog (`components/ReportDialog.tsx`): the five reasons in
  the server's order (read through `lib/reportReasons.ts`), details asked for
  on "Something else" and optional on the rest, sent to `POST /api/reports`.
  A refusal keeps the dialog open with the server's message; a report or a
  duplicate closes it and shows "Thanks, our team will review it." for a few
  seconds. The listing report goes through this route too, which keeps the
  automatic hide; `POST /api/marketplace/:id/report` stays for older clients.
- **Block author** sits next to Report on board posts and replies, lost and
  found items, guide recommendations, study groups and the listing detail,
  and uses the by-content route after the prompt "Block this author? You will
  no longer see each other's posts." The page then reads its list again, so
  the author's content leaves the screen. An anonymous board post or reply
  offers Report alone.
- **Block** on friend matches, connections and incoming requests blocks the
  person by id after "Block <name>? You will no longer see each other's
  posts, and any connection or request between you ends.", then matches and
  connections are read again.
- **Settings, Blocked users** (after Privacy) lists `GET /api/me/blocks`
  through the `['me', userId, 'blocks']` query (see
  [client-cache.md](client-cache.md)), with Unblock on each row
  (`DELETE /api/me/blocks/:userId`) and "You have not blocked anyone." when
  it is empty. Every block and unblock marks the per-user queries stale, so
  the list is current the next time Settings opens.

## Photo review

New marketplace photos wait for an admin before other students see them
(owner decision, 2026-10-24, issue #504), so the native app's store
submission can say how user-uploaded images are moderated (App Store
guideline 1.2, boilerindy-app#56). Listing text already has the word list,
Report and Block and the takedown; this covers the photos.

### Turning it on

1. Run `db/supabase-marketplace-photo-review.sql` (README "Database setup"
   step 46, needs steps 1 and 13). It adds `marketplace_listings.photos_review`
   (`pending`, `approved` or `rejected`, default `approved`, so every existing
   listing stays as it is), `photos_reviewed_at` and `photos_reviewed_by`.
2. Set `MARKETPLACE_PHOTO_REVIEW=on` on Render and let it restart. The switch
   is off by default, and while it is off nothing changes for students.

With the switch on and step 46 not run, the server warns at boot, and
posting or editing a listing with photos answers
`503 photo_review_schema_missing` (listings without photos still post). No
marketplace read ever needs the columns: without them every listing reads as
approved.

### What waits

With the switch on:

- A listing posted with photos waits (`pending`).
- An edit that adds a photo the listing did not have (a new upload, a new
  image link, a replaced cover) makes it wait again, even when its earlier
  photos were approved. Reordering or removing photos it already had, or
  editing its text, price or status, leaves the state alone.
- Removing every photo from a waiting or rejected listing approves it, since
  nothing is left to review.

With the switch off, a write never names the column, with two exceptions
that only a database with the column can reach: new photos on a rejected
listing are approved (the rejected ones were cleared), and clearing every
photo of a waiting listing approves it. Listings that were already waiting
stay in the queue until an admin decides, so turning the switch off never
shows photos nobody reviewed.

### Who sees what

Every read that returns a listing applies the state through `mapListingRow`
(`src/marketplace.mjs`): `GET /api/marketplace`, `GET /api/marketplace/:id`,
`GET /api/marketplace/mine`, and the listing that `POST /api/marketplace` and
`PATCH /api/marketplace/:id` answer with.

| Photos | Other students | The seller, and admins |
|---|---|---|
| `pending` | `images: []`, `imageUrl: null`, `photosPending: true` | the photos, `photosPending: true`, `photosReview: "pending"` |
| `approved` | the photos, `photosPending: false` | the photos, `photosPending: false`, `photosReview: "approved"` |
| `rejected` | no photos (they were cleared), `photosPending: false` | no photos, `photosPending: false`, `photosReview: "rejected"` |

The listing itself (title, price, description, contact) stays up while its
photos wait; hiding by reports, blocks and soft deletes work as before.

This hides photo URLs from the API; it does not delete or lock files. Photos
already uploaded stay public at their storage links, and a new upload is
public in the bucket from the moment it is uploaded. A managed upload's path
is unguessable (`managed/<seller id>/<time>-<random UUID>.jpg`) and only the
seller and admins are handed it until approval, but anyone with the link can
open it.

### The admin queue

`src/routes/adminPhotoReview.mjs`, admin only (`requireAuth`, then
`requireAdmin`), and the Photo review page at `/admin/photos`, next to
Reports. The overview's "Photos to review" card counts the queue:
`pendingPhotos` in `GET /api/admin/overview`, `null` while step 46 has not
run. The queue works whether the switch is on or off.

`GET /api/admin/photo-review` lists up to 200 live listings with pending
photos, the longest waiting first (by `updated_at`, which every seller edit
moves):

```json
{
  "listings": [
    {
      "id": "<uuid>",
      "title": "Mini fridge",
      "description": "Works, a little loud",
      "category": "furniture",
      "status": "active",
      "hidden": false,
      "createdAt": "2026-10-24T12:00:00+00:00",
      "updatedAt": "2026-10-24T15:04:05.123456+00:00",
      "images": ["https://.../marketplace-images/managed/..."],
      "seller": { "id": "<uuid>", "displayName": "Blake" }
    }
  ]
}
```

`POST /api/admin/photo-review/:id/approve` and
`POST /api/admin/photo-review/:id/reject` (`admin-write` limit, see
[RATE_LIMITS.md](RATE_LIMITS.md)) take the listing's `updatedAt` from the
queue, `{ "updatedAt": "2026-10-24T15:04:05.123456+00:00" }`, so a listing
the seller edited after the queue loaded is never decided on photos the
admin did not see:

| Answer | When |
|---|---|
| `200 { "ok": true, "photosReview": "approved" }`, or `"rejected"` | Decided. |
| `400` "Reload the photo queue and try again." | `updatedAt` is missing or not a date. |
| `404` "No listing with photos waiting for review." | Another admin decided first, the seller removed the photos, or the listing is gone. A malformed id gets the `404` envelope. |
| `409` "The seller changed this listing after the queue loaded. Reload to see the latest photos." | The listing still waits, but was edited after the queue loaded. |
| `503 photo_review_schema_missing` | Step 46 has not run. |

Both record `photos_reviewed_at` and `photos_reviewed_by`; deleting that
admin's account clears `photos_reviewed_by` and keeps the decision. Approve
shows the photos to everyone. Reject clears `image_url` and `image_urls`: the listing stays up
without photos, its seller is told an admin removed them, and new photos
wait again while the switch is on. On the page, Reject asks first, and a
listing waiting longer than a day is marked, like an overdue report.

**Rejected files are left in storage.** Reject removes the listing's
references, not the files. A managed upload that no listing references is
removed by `node scripts/cleanup-marketplace-photos.mjs --apply` once it is a
day old (see [marketplace-photos.md](marketplace-photos.md#cleanup)). That
script stays the one place listing photos are deleted, with its dry run and
its target-host confirmation, rather than a second, unconfirmed delete in a
request handler; the URL was never handed to other students; and an image
link from another site is not ours to delete. For an image that must go at
once, such as nonconsensual intimate imagery, reject it and then delete the
object by hand in the Supabase dashboard (Storage, `marketplace-images`, the
path after `/marketplace-images/` in its URL).

### On the website

- Other students see a "Photos under review" tile where a waiting listing's
  photos would be, on its card and its detail.
- The seller sees "Your photos are waiting for review." on the listing in
  My listings and on its detail, and "An admin removed this listing's photos."
  once they are rejected.

### What the native app needs

A follow-up in boilerindy-app: the same placeholder when `photosPending` is
true and `images` is empty, the seller's note when `isMine` and
`photosPending` are both true, and the removal note when `photosReview` is
`rejected`. A build without them shows a waiting listing like one without
photos (the category tile), which reveals nothing.
