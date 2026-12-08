# Test and measurement results

Recorded 24 Nov 2026 and updated 26 Nov 2026 on Windows 11 (Node 24.20, PostgreSQL 17 embedded, Chromium 159 via
Playwright 1.65.1). These are the results of runs actually executed during the build.

## Moving off Supabase with WorkOS AuthKit (1 Dec 2026) — latest results

Sign-in moved to WorkOS AuthKit (replacing the Better Auth version of 30 Nov), parted uploads
for serverless request limits, and the Supabase → PostgreSQL + WorkOS migration tool. Real
WorkOS was not used (no keys on this machine): the live and rehearsal servers signed in through
a local WorkOS stand-in (`web/scripts/fake-workos.mjs`) via the real `@workos-inc/authkit-nextjs` and
`@workos-inc/node` SDKs. Production was not touched.

| Suite | Result |
|---|---|
| `npm test` (unit + integration) | **131 passed / 0 failed** (15 files) — `auth-live` now maps WorkOS users (unverified emails can't onboard); new `recent-auth` (session-bound, signed, 10-minute proof for password changes); the Better Auth `passwords`/`email` suites were removed with that code |
| `npx playwright test --project=live` (:3001 + stand-in :4455, 1 worker) | **11 passed / 0 failed** (1.6 min) — private page → AuthKit sign-up → emailed code → onboarding (name from WorkOS) → back to the page → 5 MB GIF in parts (byte-identical, 4 MB ranges) → DM → log out (WorkOS logout) → log in → change password from Settings → old password refused, new accepted; duplicate sign-up refused and Google with the same email opens the same profile; access token expired → 6 parallel requests all stay signed in, cookie rotated; guest browsing and prompts; private pages → `/signin?next=` → AuthKit with an HttpOnly PKCE cookie; forged and cancelled callbacks; client-sent `x-workos-*` headers ignored |
| `npm run migrate:rehearse` | plan (no blockers; WorkOS reachable) → copy-data (48 tables, counts match, FKs re-validated) → import-auth (4 WorkOS users, 3 with their Supabase bcrypt passwords; 3 profile links relabelled; 5 skipped with reasons) → import-media (1 file from fake Supabase Storage) → verify "Everything matches" → import-auth again (0 created, 4 found by external id) → verify "Everything matches" |
| `MIGRATION_REHEARSAL=1 … --project=rehearsal` (:3002 + stand-in :4456) | **6 passed / 0 failed** — Ana signs in with her Supabase password: same profile, posts, photo, 6 MB video, Storage photo, DM, then posts again; Gus (GitHub only) continues with GitHub into his profile; Gia's password and Google reach the same profile; Uma (unverified) confirms an emailed code, then onboards; deleted/banned/duplicate refused; old `sb-…` cookie cleared |
| `migrate:supabase -- verify --app-url=http://localhost:3002` (after those tests) | health OK; 4/4 public files open through `/api/media` signed out; every WorkOS link resolves. Row counts differ only by the tests' own new activity (Uma's profile, Ana's new photo post) |
| `npx playwright test --project=desktop --project=mobile` (demo, :3000) | **32 passed** — 30 in the full run; 2 needed the job worker (`npm run worker`, scheduled posts) or hit a dropped dev-server connection, and passed on re-run with the worker running |
| Production build (`APP_MODE=live`, no `DATABASE_URL`, no WorkOS keys) | pass; includes `/auth/callback`, `/auth/password`, `/auth/signout` and the proxy |
| Lint / types | 0 errors / pass |

Not run: sign-in through real WorkOS (hosted pages, WorkOS-sent emails, its acceptance of the
bcrypt imports), real Google/GitHub consent, Vercel's own limits, anything against the real
Supabase project or a hosted target database. The first full live run was lost to the dev
machine running out of memory with two dev servers; the results above are from one server at
a time.

## Authentication phase (26 Nov 2026)

Supabase Auth live mode, read-only guests, onboarding. All runs below were executed after
the auth work landed.

| Suite | Result |
|---|---|
| `npm test` (unit + integration) | **115 passed / 0 failed** (12 files) — adds `web/tests/integration/auth-live.test.ts` (23) and `web/tests/unit/auth-paths.test.ts` (2) |
| `npx playwright test` (all projects) | **39 passed / 0 failed** (5.9 min): 30 demo desktop, 1 mobile, 8 `live-guest` (live server on :3001) |
| Lint / types | 0 errors / pass |
| Production build (`APP_MODE=live`, `NEXT_DIST_DIR=.next-build`) | pass; includes `/signin`, `/signup`, `/onboarding`, `/auth/{callback,confirm,forgot,reset,signout}` |

What the new tests cover: guest reads (public Home, post detail with no view-event write,
profiles, search with no recent-search write, explore); 14 guest writes/private reads
refused with `401 SIGN_UP_REQUIRED` and row counts unchanged; protected accounts hidden
from guests; onboarding viewers limited to reads + `/onboarding` (`403
ONBOARDING_REQUIRED`); one profile per Supabase identity; taken/reserved/malformed
usernames; members get no demo controls; `next=` open-redirect protection; in the
browser: sign-up prompts on like/reply/repost/follow, private pages → `/signin?next=…`,
sign-in/sign-up/forgot pages and validation, callback errors.

Not run (needs real third-party accounts, see AUTH_INTEGRATION.md): a real email
confirmation, and Google/GitHub OAuth round trips — both providers are still disabled in
the Supabase project. Supabase claims were injected in integration tests exactly as
`getClaims()` returns them.

Issue found and fixed during this run: setting `distDir` unconditionally in
`next.config.ts` (even to the default `.next`) made the Turbopack dev server send a full
page reload after every request, so pages never finished loading. `distDir` is now set
only when `NEXT_DIST_DIR` is given; both dev servers then ran side by side without reloads.

## Static checks

| Check | Command | Result |
|---|---|---|
| Lint | `npm run lint` | 0 errors, 0 warnings |
| Types | `npm run typecheck` | pass |
| Production build | `npm run build` | pass, no warnings (includes `/favicon.ico`, `/robots.txt`) |
| Seed integrity | `npm run seed:check` | pass — 27 users, 126 posts (1 deleted tombstone), 3 polls, 6 conversations, ~360 notifications; seeds in ~0.5 s |

## Unit + integration (`npm test`) — 90 passed / 0 failed (10 files)

Added on 26 Nov (second pass): `web/tests/unit/link-preview.test.ts` (SSRF address policy incl.
cloud-metadata and IPv4-mapped addresses, metadata parsing), `web/tests/integration/link-preview.test.ts`
(pending preview + job on publish, private targets refused, DNS-rebinding answers refused,
redirect loops, non-HTML, oversized images, card rendering and image storage),
`web/tests/integration/realtime.test.ts` (LISTEN/NOTIFY delivery after commit, ids only, no
duplicate events) and `web/tests/integration/storage-contract.test.ts` (same contract for the local
and S3 adapters; the S3 run uses an in-process S3-compatible server, not real AWS), plus a
video-poster test in `coverage.test.ts`.

- `web/tests/unit/text.test.ts` — weighted 280 count (URLs = 23, emoji/CJK = 2), entity
  extraction, `javascript:`/`data:` never linked, reserved handles, muted-word matching, RTL.
- `web/tests/unit/policy.test.ts` — protected/blocked/suspended access, all three reply
  audiences, feed/notification filters, protected reposts.
- `web/tests/unit/search-and-time.test.ts` — search operators, advanced-search round trip,
  DST-correct time-zone conversion for scheduling.
- `web/tests/unit/rich-text.test.tsx` — user text never rendered as HTML, safe link attributes, RTL.
- `web/tests/integration/services.test.ts` (real PostgreSQL `ischoolie_test`, two seeded workspaces):
  idempotent posting; server-side media ownership; synchronized like/repost/bookmark counts and
  deduplicated notifications; reply-audience enforcement; forged delete/pin refused; hidden
  replies; one vote per actor, closed polls and author votes refused; follow counts; protected
  content hidden in URL/timelines/likes/connections/search/media until approval; protected
  repost refused; block and mute effects; notification preferences; private lists; Moment
  ordering, protected-post rejection and render-time visibility; idempotent DMs, read state,
  non-member access refused, message requests, DM policy; scheduled publication exactly once,
  superseded/canceled jobs skipped; cross-workspace reads/writes refused and rejected by
  composite foreign keys.

## Browser journeys (`npm run test:e2e`) — 31 passed / 0 failed (final clean run, 5.0 min)

Second-pass additions in `ui-flows.spec.ts`: copy link (clipboard contents) and native share
(payload), realtime delivery (a message sent from a separate process appeared in the open chat
in 0.96 s while the fallback poll was 30 s), video poster capture from a real WebM, and the
full emoji picker (search, categories, recents, 2-per-emoji weighting). A real public page
(example.com) was also previewed once end to end through the worker.


`web/tests/integration/coverage.test.ts` (added 26 Nov, 18 tests) covers engagement lists,
owner-only post activity, reports, delete tombstones, conversation mute, the profile bell,
topic follows in Home, suggestions, the new-posts count, unprotect/handle rules, group
management, direct-conversation removal, reactions, delete-for-me, sharing, uploads
(re-encoding, content sniffing, scope rules, owner-only access, video byte ranges) and
bundled GIFs. `web/tests/e2e/ui-flows.spec.ts` (8 tests) drives the matching screens:
engagement pages, hidden replies, activity dialog, delete and report, conversation mute
and list membership from the post menu, share by message, GIF/poll/schedule pickers,
reactions/rename/snooze/delete-for-me, topics/connect/new-posts pill, and the
sensitive-media setting.


Desktop (1280×900): journeys 1–14 and 17 from the brief (publish & reload; like/repost/
bookmark/quote sync; follow/unfollow; protected request → approve as the other seeded actor;
poll vote + server rejections; image upload with alt text + viewer; drafts + worker-published
schedule; lists incl. private restriction across actors and visitors; Moments; direct + group
messages with retry dedupe and unread state; profile edit + theme/autoplay preferences;
block effects; deep links + reload + Back/Forward; failed-mutation rollback + offline;
keyboard skip link, j/k, shortcuts dialog, typing guard). Security: two isolated sessions,
cross-session post/conversation/private-attachment access refused, client-supplied
author/workspace ids ignored, forged edit refused, CSRF (missing header / foreign Origin)
refused, no-cookie and forged-cookie requests → 401, actor switch limited to the
workspace; cookie HttpOnly + SameSite=Lax. Mobile (Pixel 7): bottom nav, drawer, FAB
composer, inbox → conversation → back, message input inside the viewport.
Responsive: Home, Explore, post detail, profile, composer, Notifications, Messages, Lists,
Bookmarks, Settings at 320/360/390/430/768/1024/1280/1440/1920 px — **no horizontal
overflow**; screenshots at 390 and 1280 in `docs/screenshots/`, plus Home in all three
themes at 390 and 1440.

Bugs found by these runs and fixed: compose modal closing itself (an effect returned its
close function, which React ran as cleanup); focal post not reading the shared cache;
DB session time zone (Asia/Calcutta) skewing `CURRENT_TIMESTAMP` defaults and the job
claim by 5.5 h; global `a { color: inherit }` outside Tailwind's layers overriding link
colors; Explore layout shift. On 26 Nov: `/favicon.ico` and `/robots.txt` rendered a profile
page (now a real icon, a robots file, and a 404 for non-handle paths); conversations
didn't open at the newest message once images loaded; a seeded group chat had a reply
timestamped before its question. Second pass: a dev-server reload loop caused by Next's dev MCP
log file (disabled via `experimental.mcpServer: false`, then confirmed stable under the exact
conditions that looped); build-output tracing of the whole project from the local storage
adapter (now excluded).

## Performance (production build, `web/scripts/measure-performance.ts`)

Local machine, server on localhost (no network throttling, no CPU throttling), headless
Chromium. "Cold" = first visit, which includes provisioning and seeding a new demo
workspace; "warm" = later navigations in the same session (full page loads).

| Load | TTFB ms | FCP ms | LCP ms | CLS |
|---|---|---|---|---|
| desktop cold `/` | 681 | 1224 | 1728 | 0.041 |
| desktop warm `/home` | 32 | 160 | 352 | 0.042 |
| desktop warm `/explore` | 22 | 112 | 188 | 0.002 |
| desktop warm profile | 21 | 108 | 224 | 0.043 |
| mobile cold `/` | 287 | 416 | 672 | 0 |
| mobile warm `/home` | 11 | 92 | 224 | 0 |
| mobile warm `/explore` | 10 | 96 | 168 | 0 |

Full table: `docs/performance-run.txt`. Explore CLS was 0.19 (desktop) / 0.62 (mobile)
before the fix. These numbers are local measurements, not field data or Lighthouse scores.
