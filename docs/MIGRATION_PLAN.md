# iSchoolie migration plan (Phase 0 audit)

*Written 8 December 2026 on branch `phase-0-audit`. This phase changes no code. It maps what exists
today, lists every API route and its access rule, compares the website with the Expo app, lists
every dependency on the services we are leaving, rates the security and privacy gaps, and names
the risks of each phase.*

**How to read this.** Section 1 is the map. Section 2 is the route inventory that Phase 4 ports
route by route. Section 3 compares the website with the app (the Phase 7 checklist). Section 4 is
what has to be replaced. Section 5 is the gap list, with a severity and the phase that closes each
gap. Section 6 is the risks per phase. Section 7 lists what I need from you.

---

## 0. Numbers checked against the code

| Item | Brief says | Code says | Note |
|---|---|---|---|
| Database tables | 72 | **72** models in `web/prisma/schema.prisma`, 11 migrations | Matches (corrected in Phase 2: an earlier count of 12 included `migration_lock.toml`) |
| Website pages | 88 | **88** `page.tsx` files (5 of them are pop-up versions of another page) | Matches |
| Expo screens | 7 | **7** (`(tabs)/index`, `(tabs)/me`, `sign-in`, `auth`, `compose`, `post/[id]`, `user/[handle]`) | Matches |
| API routes | 161 | **218**: 143 in `web/src/server/api/routes.ts`, 70 in `web/src/server/institutions/routes.ts`, 5 Next.js route handlers outside the API | **Doesn't match.** See 7.1 |

---

## 1. Current architecture

```mermaid
flowchart LR
  subgraph Clients
    WB[Website<br/>Next.js pages<br/>ischooliev21.vercel.app]
    EW[Expo web app<br/>ischoolie.expo.app<br/>EAS Hosting]
    PH[Phone app<br/>Android / iPhone<br/>EAS Build + EAS Update]
  end
  subgraph Vercel["Vercel (web/)"]
    PX[proxy.ts<br/>WorkOS AuthKit on every request]
    API["/api/[...path]<br/>one dispatcher, 213 routes"]
    AR["/auth/* route handlers<br/>callback, sign-out, password, app hand-off"]
    CR["/api/cron/jobs<br/>Vercel Cron, daily"]
  end
  WO[WorkOS AuthKit<br/>staging]
  NE[(Neon Postgres<br/>72 tables<br/>+ file bytes in StoredObject)]
  AB[Ably<br/>live events]

  WB -- cookie wos-session --> PX --> API
  EW -- Bearer token, CORS --> API
  PH -- Bearer token --> API
  EW -. PKCE hand-off .-> AR
  PH -. PKCE hand-off .-> AR
  PX <--> WO
  AR <--> WO
  API --> NE
  CR --> NE
  API -- REST publish, ids only --> AB
  AB -- subscribe, own channel --> WB
```

### Where the code lives

| Part | Path | What it does |
|---|---|---|
| API dispatcher | `web/src/server/api/http.ts` | Request IDs, logs, CSRF check (Origin + `x-ischoolie-csrf`, skipped for bearer tokens), guest and onboarding gate, zod errors, unique-violation → 409 |
| Route tables | `web/src/server/api/routes.ts`, `web/src/server/institutions/routes.ts` | 213 routes mapped to service calls |
| Who is asking | `web/src/server/auth/context.ts` | Demo: signed cookie → `DemoSession`. Live: bearer → `AppSession`, else WorkOS session → `AuthIdentity` → `User` |
| App sign-in | `web/src/server/auth/app-session.ts`, `web/src/app/(auth)/auth/app/approve/route.ts` | PKCE hand-off, one-time code (5 min), token hashes only, WorkOS revocation checked every 15 min |
| WorkOS | `web/src/proxy.ts`, `web/src/server/auth/workos.ts`, `web/src/app/(auth)/auth/*` | `@workos-inc/authkit-nextjs` session in a cookie, refresh, sign-out, password change |
| Social rules | `web/src/server/services/*.ts`, `policy.ts` | Visibility, blocks, mutes, reply audience, ownership |
| Institution rules | `web/src/server/institutions/access.ts` | `staffAccess` (active membership + roles + teaching assignments), `need(permission)`, `classAbilities`, `needPlatform`, `record` (audit + notices) |
| Roles and permissions | `web/src/lib/institutions.ts` | 18 role templates, 17 permissions, zod schemas |
| Shared with the app | `web/src/shared` | Text rules, DTO types, formatting (`@shared/*` in the app) |
| Rate limits | `web/src/server/api/ratelimit.ts` | Fixed window in the `RateLimit` table |
| Jobs | `web/src/server/jobs.ts`, `web/scripts/worker.ts`, `web/src/app/api/cron/jobs/route.ts` | `Job` table with `FOR UPDATE SKIP LOCKED`; on Vercel run by cron and after responses (`INLINE_JOBS`) |
| Live events | `web/src/server/realtime.ts` | Ably when `ABLY_API_KEY` is set, otherwise Postgres LISTEN/NOTIFY → SSE |
| Files | `web/src/server/storage/{index,db,s3}.ts`, `web/src/server/institutions/files.ts` | `local`, `db` (bytes in `StoredObject`) or `s3` |
| Media | `web/src/server/services/media.ts` | Magic-byte sniffing, sharp re-encode, 4 MB upload parts (Vercel's body limit), range reads |
| Link previews | `web/src/server/services/link-preview.ts` | Worker-only SSRF-safe fetch with a pinned socket |
| Expo app | `mobile/src/app`, `mobile/src/lib/{api,session}.ts(x)` | 7 screens, bearer token in secure-store (phone) or localStorage (web) |
| CI | `.github/workflows/ci.yml` | Lint, typecheck, tests against Postgres 17, Expo web export, `npm audit` (warning only) |

### Tenancy today

Every table has `workspaceId`. Demo visitors each get a `DemoWorkspace`, and everyone real shares
one `LIVE` workspace, **in the same database**. Composite foreign keys `(workspaceId, id)` stop rows
from being linked across workspaces, and institution rows carry `institutionId`. Reads are scoped in
application code only. The database has **no Row-Level Security** that the app role is subject to.

---

## 2. API route inventory (218)

### Legend

| Who | Meaning |
|---|---|
| **Public** | `auth: false`. No session is resolved. |
| **Guest** | Live mode: readable without signing in (`GUEST_READ_ROUTES`, or `guest: true`). Members get the same route, with their own view. |
| **Onboarding** | Signed in to WorkOS without a profile yet (`onboarding: true`). |
| **Member** | Signed-in member with a profile. This is the default for every route not marked otherwise. Guests get `401 SIGN_UP_REQUIRED`; onboarding viewers get `403 ONBOARDING_REQUIRED`. |
| **Demo** | Only works in demo mode (`ctx.capabilities`). |
| **Staff: x** | `staffAccess()` (active, unexpired membership in a non-revoked institution) plus permission `institution.x`. **W** means the write gate: the institution must be VERIFIED right now (suspended is read-only). A missing membership answers 404, so a stranger can't tell that the institution exists. |
| **Platform** | `needPlatform()`: a reviewer or admin `PlatformGrant`. Anyone else gets 404. **Admin** means `ADMIN` only. |

Every non-GET route needs the CSRF check (same Origin + `x-ischoolie-csrf: 1`) unless it carries a
bearer token or is marked *no CSRF*. Every input goes through zod. **RL** shows the rate limit as
*limit / window*, keyed per actor unless it says IP. **Idem** means a retry can't create a
duplicate. The Rule column summarizes the service code and the existing tests; in Phase 4 a parity
test proves each one.

### 2.1 Health, session, demo (10)

| Method | Path | Who | Rule |
|---|---|---|---|
| GET | `/health` | Public | Runs `SELECT 1`. **Also returns the mode, the names of missing WorkOS variables and any env variable names matching `/ably/i`** (gap S-13) |
| GET | `/session/start` | Public, no CSRF | Demo: creates a workspace and sets the cookie. Top-level navigation only (`sec-fetch-dest`). RL 20/h per **IP** + 2000/h global |
| POST | `/session/start` | Public | Same, JSON. Same limits |
| GET | `/session` | Guest | Own session summary |
| GET | `/session/badges` | Guest | Own unread counts |
| GET | `/stream` | Member | SSE of own events, ids only. Returns 204 unless the transport is SSE |
| GET | `/realtime/token` | Member | Ably token: subscribe only, own channel `isc:<ws>:<user>`, 1 h |
| GET | `/session/identities` | Member | Seeded identities in own workspace (demo) |
| POST | `/session/actor` | Demo | Switch to a seeded identity in own workspace |
| POST | `/session/reset` | Demo | Body must be `{confirm:"RESET"}`; resets own workspace |

### 2.2 App sign-in and onboarding (6)

| Method | Path | Who | Rule |
|---|---|---|---|
| POST | `/app/token` | Public, no CSRF | Swaps a one-time code + PKCE verifier for a session token. The code works once, unexpired, for its challenge. RL 30/10 min per **IP** |
| POST | `/app/demo` | Public, no CSRF | Demo workspace for the app; demo provisioning limits apply |
| DELETE | `/app/session` | Public, no CSRF | Deletes the session matching the bearer token's hash |
| GET | `/onboarding` | Onboarding | Own WorkOS email and a suggested name. 409 once a profile exists |
| GET | `/onboarding/handle` | Onboarding | Is this username free (shared rules) |
| POST | `/onboarding` | Onboarding | Creates `User` + `Preferences` + `AuthIdentity` once per account. Verified email required. RL 20/h |

### 2.3 Timelines (3)

| Method | Path | Who | Rule |
|---|---|---|---|
| GET | `/timeline/home` | Guest | For you: ranked (recency × engagement × source). Visibility, blocks, mutes and muted words applied |
| GET | `/timeline/latest` | Guest | Follows + own, newest first |
| GET | `/timeline/new` | Guest | Count of newer posts since a time |

### 2.4 Posts (21)

| Method | Path | Who | Rule |
|---|---|---|---|
| POST | `/posts` | Member | Thread / reply / quote / poll. Suspended can't post. Reply audience is checked again here. A quote must be visible. Attachments must be owned. RL 60/10 min. **Idem** on `(authorId, clientKey)` |
| GET | `/posts/:id` | Guest | Visible posts only (protected → approved followers; blocks both ways) |
| GET | `/posts/:id/detail` | Guest | Ancestors + replies; `hidden=1` lists hidden replies |
| DELETE | `/posts/:id` | Member | Author only. Soft delete (tombstone), pin cleared |
| PUT, DELETE | `/posts/:id/like` | Member | Visible post. RL 300/10 min |
| PUT, DELETE | `/posts/:id/repost` | Member | Visible; protected posts can't be reposted. RL 200/10 min |
| PUT, DELETE | `/posts/:id/bookmark` | Member | Visible post; private to the viewer |
| PUT, DELETE | `/posts/:id/pin` | Member | Author only |
| PUT, DELETE | `/posts/:id/hide` | Member | Only the author of the conversation's first post |
| PUT, DELETE | `/posts/:id/mute-conversation` | Member | Own setting |
| POST | `/posts/:id/vote` | Member | One vote per person; closed polls refused; the author can't vote |
| GET | `/posts/:id/likes` | Guest | Visible post; protected lists refused |
| GET | `/posts/:id/reposts` | Guest | Same |
| GET | `/posts/:id/quotes` | Guest | Same, filtered by visibility |
| GET | `/posts/:id/activity` | Member | Author only |

### 2.5 Bookmarks (2)

| Method | Path | Who | Rule |
|---|---|---|---|
| GET | `/bookmarks` | Member | Own bookmarks, filtered by current visibility |
| DELETE | `/bookmarks` | Member | Clear own bookmarks |

### 2.6 People and follows (20)

| Method | Path | Who | Rule |
|---|---|---|---|
| GET | `/users/:handle` | Guest | Profile; blocks hide it |
| GET | `/users/:handle/timeline` | Guest | Tabs posts / with_replies / media / likes; a protected account → approved followers only |
| GET | `/users/:handle/followers` | Guest | Protected → followers only; search inside, paged |
| GET | `/users/:handle/following` | Guest | Same |
| PUT | `/users/:handle/follow` | Member | Not suspended, not blocked. Protected → follow request. RL 200/h |
| DELETE | `/users/:handle/follow` | Member | Unfollow, or cancel own request |
| PUT, DELETE | `/users/:handle/notify` | Member | Post alerts; you must follow them |
| PUT, DELETE | `/users/:handle/block` | Member | Also removes them from own lists and list subscriptions |
| PUT, DELETE | `/users/:handle/mute` | Member | Viewer-only filtering |
| GET | `/users/:handle/lists` | Guest | Their public lists (all of them if it's you) |
| GET | `/users/:handle/memberships` | Guest | Public lists they're on (plus your own private ones) |
| GET | `/users/:handle/list-membership` | Member | Which of **your** lists contain them |
| GET | `/follow-requests` | Member | Received and sent |
| POST | `/follow-requests/:handle/accept` | Member | Only requests to you |
| POST | `/follow-requests/:handle/reject` | Member | Only requests to you |
| GET | `/suggestions` | Guest | Excludes self, followed, blocked, muted, suspended |
| GET | `/mentions` | Member | @-mention suggestions |

### 2.7 Me and settings (10)

| Method | Path | Who | Rule |
|---|---|---|---|
| PATCH | `/me/profile` | Member | Own profile; the avatar/banner must be own READY image. RL 30/10 min |
| PATCH | `/me/account` | Member | Own account: protected on/off, who can message you, username (shared rules) |
| GET | `/me/preferences` | Guest | Own preferences, or defaults for a guest |
| PATCH | `/me/preferences` | Member | Own |
| GET | `/me/muted-words` | Member | Own |
| POST | `/me/muted-words` | Member | Own; scope and duration |
| DELETE | `/me/muted-words/:id` | Member | Own row only |
| GET | `/me/blocked` | Member | Own |
| GET | `/me/muted` | Member | Own |
| GET | `/me/reports` | Member | Reports you filed (receipts) |

### 2.8 Notifications (2)

| Method | Path | Who | Rule |
|---|---|---|---|
| GET | `/notifications` | Member | Own; all or mentions; mutes and muted words applied |
| POST | `/notifications/read` | Member | Own; returns badges |

### 2.9 Search and explore (8)

| Method | Path | Who | Rule |
|---|---|---|---|
| GET | `/search` | Guest | top / live / user / image / video; pg_trgm; visibility applied; saves a recent search for members only. RL 120/min |
| GET | `/search/typeahead` | Guest | Visibility applied |
| GET | `/search/history` | Member | Own recent and saved searches |
| DELETE | `/search/history` | Member | Clear own |
| DELETE | `/search/history/:id` | Member | Own row only |
| PUT | `/search/saved` | Member | Own |
| DELETE | `/search/saved` | Member | Own |
| GET | `/explore/trends` | Guest | Aggregates over visible posts |

### 2.10 Messages (16)

| Method | Path | Who | Rule |
|---|---|---|---|
| GET | `/conversations` | Member | Own inbox or requests |
| POST | `/conversations` | Member | Up to 50 handles. Blocked, suspended and DM policy (`FOLLOWING`) checked. Reuses an existing 1:1 |
| GET | `/conversations/:id` | Member | Participant only (404 otherwise) |
| PATCH | `/conversations/:id` | Member | Participant: rename, mute, own draft |
| DELETE | `/conversations/:id` | Member | Leave; the admin role passes to the next member |
| GET | `/conversations/:id/messages` | Member | Participant; only messages after own `hiddenBefore` |
| POST | `/conversations/:id/messages` | Member | Participant; restrictions (blocks, requests); attachments must be owned. RL 120/10 min. **Idem** on `(senderId, clientKey)` |
| POST | `/conversations/:id/read` | Member | Participant; own read position |
| POST | `/conversations/:id/typing` | Member | Participant. RL 60/min |
| POST | `/conversations/:id/request` | Member | Accept or delete a request sent to you |
| POST | `/conversations/:id/members` | Member | Participant; blocks checked; group size cap |
| DELETE | `/conversations/:id/members/:handle` | Member | Group admin only |
| GET | `/conversations/:id/media` | Member | Participant |
| DELETE | `/messages/:id` | Member | Hide for me; message must be in a conversation you're in |
| PUT | `/messages/:id/reaction` | Member | Same |
| GET | `/dm/recipients` | Member | Search people you can message |

### 2.11 Lists, topics, moments (25)

| Method | Path | Who | Rule |
|---|---|---|---|
| GET | `/lists` | Member | Own lists + subscribed + suggested public ones |
| POST | `/lists` | Member | Cover must be own READY image. Count cap. RL 30/h |
| GET | `/lists/:id` | Guest | Private → owner only; blocks and protected owner respected |
| PATCH | `/lists/:id` | Member | Owner only |
| DELETE | `/lists/:id` | Member | Owner only |
| GET | `/lists/:id/timeline` | Guest | Same visibility as GET |
| GET | `/lists/:id/members` | Guest | Same |
| GET | `/lists/:id/followers` | Guest | Same |
| PUT, DELETE | `/lists/:id/members/:handle` | Member | Owner only; not blocked either way, not suspended |
| PUT, DELETE | `/lists/:id/subscription` | Member | Not your own list; visible list |
| PUT, DELETE | `/lists/:id/pin` | Member | Own or subscribed list |
| GET | `/topics` | Guest | Catalogue + own follows |
| GET | `/topics/:slug` | Guest | |
| GET | `/topics/:slug/timeline` | Guest | Visibility and mutes applied |
| PUT, DELETE | `/topics/:slug/follow` | Member | Own |
| GET | `/moments` | Guest | Published ones + own |
| POST | `/moments` | Member | RL 30/h |
| GET | `/moments/:id` | Guest | Unpublished → owner only; protected posts hidden |
| PATCH | `/moments/:id` | Member | Owner only |
| DELETE | `/moments/:id` | Member | Owner only |
| POST | `/moments/:id/publish` | Member | Owner only |

### 2.12 Drafts and scheduled posts (9)

| Method | Path | Who | Rule |
|---|---|---|---|
| GET | `/drafts` | Member | Own |
| POST | `/drafts` | Member | Own. RL 600/10 min |
| PUT | `/drafts/:id` | Member | Own row only |
| DELETE | `/drafts/:id` | Member | Own row only |
| GET | `/scheduled` | Member | Own |
| POST | `/scheduled` | Member | Own; time zone; job with a unique key. RL 60/h |
| PUT | `/scheduled/:id` | Member | Own; pending only; the new time replaces the old job |
| DELETE | `/scheduled/:id` | Member | Own; cancel |
| POST | `/compose/validate` | Member | Validates the post shape only (no write) |

### 2.13 Media and GIFs (10)

| Method | Path | Who | Rule |
|---|---|---|---|
| POST | `/media` | Member | Multipart. Type by magic bytes; images re-encoded (EXIF and location removed); size caps (image 5 MB, GIF 15 MB, video 40 MB); 300 MB per member. RL 60/10 min |
| POST | `/media/uploads` | Member | Starts a multi-part upload (4 MB parts, a Vercel workaround). RL 60/10 min |
| PUT | `/media/uploads/:id/parts/:n` | Member | Own upload only |
| POST | `/media/uploads/:id/complete` | Member | Own upload; same checks as `/media` |
| GET | `/media/:id` | Guest | **Every read is authorized**: post visibility, conversation membership, or owner for unattached files. Range reads; `no-store` for private ones |
| PATCH | `/media/:id` | Member | Alt text; owner only |
| DELETE | `/media/:id` | Member | Owner only; unattached files only |
| GET | `/gifs` | Member | Bundled GIF list |
| GET | `/gifs/:file` | Guest | Bundled GIF bytes (public seed asset) |
| POST | `/gifs` | Member | Copies a bundled GIF into own uploads |

### 2.14 Reports (1)

| Method | Path | Who | Rule |
|---|---|---|---|
| POST | `/reports` | Member | Target must exist and be visible; category + details. RL 30/h. **Nobody reviews them yet** (gap S-9) |

### 2.15 Institutions: public and joining (5)

| Method | Path | Who | Rule |
|---|---|---|---|
| GET | `/institutions` | Guest | Directory of VERIFIED institutions; filters |
| GET | `/institutions/:slug` | Guest | Public page; your own status if signed in |
| POST | `/institutions/:slug/membership-requests` | Member | Ask to join as staff. RL 20/day |
| GET | `/institutions/:slug/enrollment-options` | Member | Classes you can claim a seat in |
| POST | `/institutions/:slug/enrollment-claims` | Member | Student claim (roster match or code). One record per person per institution. RL 10/h |

### 2.16 Institutions: the signed-in person (11)

| Method | Path | Who | Rule |
|---|---|---|---|
| GET | `/me/workspaces` | Member | Own memberships, student records, claims, guardian links, platform role |
| POST | `/me/memberships/:id` | Member | Own membership only: accept / decline / cancel / leave |
| POST | `/me/enrollment-claims/:id` | Member | Own claim only: answer or cancel |
| GET | `/me/student/:id` | Member | Own ACTIVE student record only |
| POST | `/me/student/:id/guardians` | Member | Own record; at most 6 guardians |
| POST | `/me/student/:id/guardians/:link` | Member | Own record; the student's consent (needed at 18+ or with no birth date). Writes a `ConsentEvent` |
| POST | `/me/guardian` | Member | Accept a guardian code. RL 10/h |
| GET | `/me/guardian/:id` | Member | Own ACTIVE link; **only the granted scopes** |
| DELETE | `/me/guardian/:id` | Member | Own link: leave |
| POST | `/me/guardian/:id/files` | Member | Own link in PENDING_REVIEW; at most 5 files. Private-file RL 40/h |
| GET | `/private-files/:id` | Member | Evidence → applicant or platform reviewer. Guardian evidence → that guardian, or staff with `guardians.review`. Class resource → class readers (staff, enrolled student, guardian with the resources scope) |

### 2.17 Institution applications (7)

| Method | Path | Who | Rule |
|---|---|---|---|
| POST | `/institution-applications` | Member | New application or ownership request. RL 10/day |
| GET | `/institution-applications/:id` | Member | Applicant, or platform reviewer |
| PATCH | `/institution-applications/:id` | Member | Applicant; only while editable |
| POST | `/institution-applications/:id/submit` | Member | Applicant; duplicate checks |
| POST | `/institution-applications/:id/withdraw` | Member | Applicant |
| POST | `/institution-applications/:id/files` | Member | Applicant; evidence is a private file. RL 40/h |
| DELETE | `/institution-applications/:id/files/:file` | Member | Applicant; while editable |

### 2.18 Verification center (8)

| Method | Path | Who | Rule |
|---|---|---|---|
| GET | `/platform/applications` | Platform | Review queues |
| POST | `/platform/applications/:id/assign` | Platform | Assign to self |
| POST | `/platform/applications/:id/note` | Platform | Adds a `VerificationEvent` |
| POST | `/platform/applications/:id/request-info` | Platform | Send back for changes |
| POST | `/platform/applications/:id/reject` | Platform | Reject |
| POST | `/platform/applications/:id/approve` | Platform | Creates the institution, owner membership and badge |
| GET | `/platform/institutions` | Platform | Filter by status |
| POST | `/platform/institutions/:id/status` | Platform; **Admin** for revoke | Suspend / reinstate / revoke; you can't act on an institution you belong to |

### 2.19 Institution workspace (W = `/workspace/institutions/:id`) (39)

| Method | Path | Who | Rule |
|---|---|---|---|
| GET | `W` | Staff | Any active membership |
| GET | `W/overview` | Staff | Counters shown only for the permissions you hold |
| PATCH | `W/profile` | Staff: profile.update, W | |
| PUT, DELETE | `W/official-account` | Staff: profile.update, W | |
| GET | `W/audit` | Staff: audit.read | Append-only log |
| GET | `W/members` | Staff: members.read | Shows the review queue only with members.approve |
| POST | `W/members` | Staff: members.invite, W | RL 200/day per institution |
| POST | `W/members/:member/review` | Staff: members.approve, W | Not yourself; only an owner can change an owner |
| PUT | `W/members/:member/roles` | Staff: roles.manage, W | Only owners grant roles with institution-wide access; not yourself; one owner always remains |
| POST | `W/members/:member/status` | Staff: members.revoke, W | Suspend / reinstate / revoke, with a note; same owner rules |
| GET | `W/structure` | Staff | Any member |
| POST | `W/structure/:kind` | Staff: structure.manage, W | Years, terms, departments, programs, subjects |
| PUT | `W/structure/:kind/:item` | Staff: structure.manage, W | Body is `z.unknown()` here and validated per kind in the service |
| DELETE | `W/structure/:kind/:item` | Staff: structure.manage, W | |
| GET | `W/classes` | Staff | All classes with classes.read, otherwise only the classes you teach |
| POST | `W/classes` | Staff: classes.create, W | |
| GET | `W/classes/:class` | Staff | `classAbilities`: teaches it, or classes.read |
| PATCH | `W/classes/:class` | Staff: classes.update, W | |
| POST | `W/classes/:class/teachers` | Staff: classes.assign_teacher, W | |
| DELETE | `W/classes/:class/teachers/:item` | Staff: classes.assign_teacher, W | |
| POST | `W/classes/:class/resources` | Staff, W | Teaches this class, or announcements.publish; optional private file |
| DELETE | `W/classes/:class/resources/:item` | Staff, W | Class teacher, or announcements.publish (or the author) |
| GET | `W/announcements` | Staff | Scoped to classes you can read |
| POST | `W/announcements` | Staff, W | Institution-wide → announcements.publish; one class → teaches it |
| DELETE | `W/announcements/:item` | Staff, W | Author, or announcements.publish |
| GET | `W/students` | Staff | Whole roster → students.read; one class → teaches it. Records (admission number, birth date, account link) → class teacher or students.read |
| POST | `W/students` | Staff: students.manage, W | |
| POST | `W/students/import` | Staff: students.manage, W | |
| POST | `W/students/:student/move` | Staff: students.manage, W | Transfer between classes |
| POST | `W/students/:student/status` | Staff: students.manage, W | Suspend / reactivate / withdraw / unlink; guardians notified |
| POST | `W/students/:student/code` | Staff, W | students.verify_enrollment, or class teacher of the student's class |
| GET | `W/enrollment` | Staff | students.verify_enrollment, or class teacher for own class |
| POST | `W/enrollment/:claim` | Staff, W | Same; approval records the verification method (database check) |
| GET | `W/guardians` | Staff: guardians.review | |
| POST | `W/guardians` | Staff: guardians.review, W | Invite for an ACTIVE student |
| POST | `W/guardians/:link/code` | Staff: guardians.review, W | |
| POST | `W/guardians/:link/decision` | Staff: guardians.review, W | Validates the relationship; scopes chosen per link |
| DELETE | `W/guardians/:link` | Staff: guardians.review, W | Revoke an ACTIVE link |

### 2.20 Route handlers outside the API dispatcher (5)

| Method | Path | Who | Rule |
|---|---|---|---|
| GET | `/auth/callback` | Public | WorkOS code exchange; PKCE + sealed state; sets `wos-session` (SameSite=Lax) and a recent-sign-in cookie |
| POST | `/auth/signout` | Session | Same-origin; clears cookies, then WorkOS logout |
| POST | `/auth/password` | Session | Same-origin; sign-in within the last 10 minutes, else a new sign-in; then the WorkOS reset page |
| POST | `/auth/app/approve` | Member | Same-origin form; redirect must be `ischoolie://auth` or `<APP_WEB_ORIGINS>/auth`; creates the one-time code. RL 20/h |
| GET | `/api/cron/jobs` | Vercel Cron | `Authorization: Bearer <CRON_SECRET>`; runs due jobs (up to 100 or 50 s) |

---

## 3. Website pages compared with the Expo app

Status: **Built** = in the app today · **Part** = partly · **—** = website only. 88 pages, 7 screens.

| Area | Website pages | App today |
|---|---|---|
| Entry, sign-in | `/`, `/signin`, `/signup`, `/onboarding`, `/auth/app`, `/auth/forgot`, `/auth/reset`, `/offline` | **Built**: `sign-in`, `auth` (PKCE return). **—**: sign-up and onboarding screens (the app sends people to the website) |
| Home | `/home` | **Built**: `(tabs)/index` with For you / Latest |
| Post page | `/[handle]/status/[id]`, `/i/status/[id]`, `/…/hidden`, `/…/likes`, `/…/reposts`, `/…/quotes` | **Part**: `post/[id]` (post + replies). **—**: hidden replies, engagement lists |
| Media viewer | `/…/photo/[n]`, `/…/video/[n]` + 2 pop-up versions | **Part**: photos inline; videos open on the website |
| Compose | `/compose/post` + pop-up, `/compose/drafts`, `/compose/scheduled` | **Part**: `compose` (text, photos, replies, polls). **—**: drafts, scheduling, GIFs, video, quote |
| Profiles | `/[handle]`, `/with_replies`, `/media`, `/likes`, `/followers`, `/following`, `/lists`, `/lists/memberships` | **Part**: `user/[handle]` (posts, follow, block, report), `(tabs)/me`. **—**: other tabs, followers lists |
| Follow requests, discovery | `/i/follower_requests`, `/i/connect` | **—** |
| Explore and search | `/explore`, `/search`, `/search-advanced` | **—** |
| Notifications | `/notifications`, `/notifications/mentions` | **—** |
| Messages | `/messages`, `/messages/[id]`, `/[id]/info`, `/compose`, `/requests` | **—** |
| Bookmarks | `/i/bookmarks` | **—** (saving works from the post card) |
| Lists | `/i/lists`, `/[id]`, `/[id]/edit`, `/[id]/members`, `/[id]/followers`, `/create` | **—** |
| Topics | `/i/topics`, `/i/topics/[slug]` | **—** |
| Moments | `/i/moments`, `/[id]`, `/[id]/edit`, `/create` | **—** |
| Settings (14 pages) | `/settings`, `profile`, `account`, `privacy_and_safety`, `notifications`, `content`, `display`, `accessibility`, `data`, `muted_keywords`, `blocked/all`, `muted/all`, `demo` (+ layout) | **Part**: log out on `(tabs)/me`. **—**: everything else |
| Help and dialogs | `/help`, `/i/display` + pop-up, `/i/keyboard_shortcuts` + pop-up | **—** |
| Institutions, public | `/institutions`, `/institutions/[slug]`, `/for-schools`, `/for-colleges`, `/for-institutions` | **—** |
| Institutions, applying | `/institutions/register`, `/institutions/applications/[id]` | **—** |
| Workspaces | `/workspace`, `/workspace/student/[institutionId]`, `/workspace/guardian/[linkId]`, `/workspace/institution/[institutionId]/[[...section]]` (one page with many sections: overview, profile, members, structure, classes, students, enrollment, guardians, announcements, audit) | **—** |
| Verification center | `/institutions/verification`, `/admin/institutions`, `/admin/institutions/[id]` | **—** (target: an admin subdomain behind Cloudflare Access) |

API routes the app calls today: `/session`, `/app/token`, `/app/demo`, `/app/session`,
`/timeline/:tab`, `/posts` (+ `/:id`, `/detail`, like/repost/bookmark, `/vote`), `/users/:handle`
(+ `/timeline`, `/follow`, `/block`), `/media`, `/reports`. Phase 4 ports these first, so the app
can switch over early.

---

## 4. What we depend on that the new stack replaces

### 4.1 Vercel

| Dependency | Where | Replacement |
|---|---|---|
| Hosting of the website and API | Project with Root Directory `web`; `web/vercel.json`; root `vercel.json` fails the build on purpose if Root Directory is wrong | NestJS `api/` on the Oracle VM; Expo web on Cloudflare Pages |
| **Migrations on every production deploy** | `web/package.json` `vercel-build` → `web/scripts/vercel-migrate.sh` runs `prisma migrate deploy` | Drizzle migrations run by the owner role (Phase 2). **Conflicts with rule 5** (see 7.2) |
| Vercel Cron (daily) | `web/vercel.json` → `/api/cron/jobs` with `CRON_SECRET` | pg-boss (Phase 5) |
| Jobs run after responses | `INLINE_JOBS`, `after()` in `web/src/server/jobs.ts` and `realtime.ts` | pg-boss workers |
| 4.5 MB request body limit | `web/src/server/services/media.ts:271` (multi-part uploads); `/media/uploads*` routes | Plain uploads to the API; keep the part routes during the move |
| Environment variables | Vercel dashboard: WorkOS keys, `APP_WEB_ORIGINS`, `ABLY_API_KEY`, `CRON_SECRET`, `SESSION_SECRET`, database URLs | SOPS + age (Phase 9) |
| Public production settings | `web/.env.production` (tracked; WorkOS client ID and redirect URI, no secrets) | API env validation |
| API address inside the app | `mobile/eas.json` and `mobile/.env.production` → `https://ischooliev21.vercel.app`; CI `EXPO_PUBLIC_API_URL` | New API subdomain |
| Function region | `docs/DEPLOY_VERCEL.md` (Tokyo `hnd1` suggested) | Oracle Mumbai or Hyderabad |
| Render (prepared, not live) | `render.yaml`, `docs/DEPLOY_RENDER.md` | Not needed; retire in Phase 12 |

### 4.2 Neon

| Dependency | Where | Replacement |
|---|---|---|
| The production database (72 tables, all data, **all uploaded file bytes**) | Created by Vercel's Neon integration. **Never uninstall it: that deletes the database** | Self-hosted Postgres 17; pg_dump/pg_restore (Phase 11) |
| Connection variables from the integration | `web/src/server/database/db-url.ts` (`POSTGRES_PRISMA_URL`, `POSTGRES_URL`, `DATABASE_URL_UNPOOLED`, `POSTGRES_URL_NON_POOLING`), `web/prisma.config.ts` | One `DATABASE_URL` for the app role and one for the owner role |
| Pooler quirks | `DB_PIN_TIMEZONE=false`, `uselibpqcompat`, `DB_POOL_MAX` | A direct connection; `SET TIME ZONE 'UTC'` on the role |
| Supabase-era code paths | `db-url.ts` (`SUPABASE_POOLER_HOST`), `web/scripts/migrate-from-supabase.ts`, `rehearse-migration.ts`, `docs/MIGRATION_RUNBOOK.md` | Decision 3 settles whether the Supabase move is still needed |

### 4.3 Ably

| Dependency | Where | Replacement |
|---|---|---|
| Server publishes (REST batch, after the response) | `web/src/server/realtime.ts` (`publishToAbly`, `ablyTokenRequest`) | Socket.IO + Valkey adapter (Phase 6) |
| Token route | `GET /realtime/token` | Socket.IO handshake auth |
| Browser client | `web/src/features/common/realtime.tsx` and its users (`messages.tsx`, `notifications.tsx`, `home.tsx`, `compose-views.tsx`, `posts/cache.ts`, `components/providers.tsx`) | Socket.IO client in `app/` |
| Health output | `/health` lists `ably` variable names | Removed |
| Phone app | Uses no live events today (polling and refetch) | Socket.IO in Phase 6 |

### 4.4 EAS Hosting

| Dependency | Where | Replacement |
|---|---|---|
| Expo web at `ischoolie.expo.app` | `mobile` script `deploy:web` (`eas-cli deploy --prod`), `app.json` `web.output: "server"` | Cloudflare Pages (static export) + a Pages Function for share previews |
| CORS allowlist for that address | `APP_WEB_ORIGINS` (Vercel), `web/src/server/api/cors.ts` | API CORS allowlist for our own subdomains |
| PKCE web redirect | `allowedAppRedirect` in `app-session.ts` (`<origin>/auth`) | Same rule, new origins |
| CSP in the HTML shell | `mobile/src/app/+html.tsx` (meta tag + hydration hash) | `_headers` on Pages |
| Token in localStorage | `mobile/src/lib/session.tsx:32` | HttpOnly cookie on our subdomain (Phase 3) |

### 4.5 EAS Update (OTA)

| Dependency | Where | Replacement |
|---|---|---|
| `expo-updates` plugin, `updates.url`, `runtimeVersion` fingerprint | `mobile/app.json` | Removed; store releases only (Phase 7) |
| Channels `preview` and `production` | `mobile/eas.json` | Builds keep the channels harmlessly, or drop them |
| Scripts | `update:preview`, `update:production` in `mobile/package.json` | Removed |

EAS **Build** and **Submit** stay: they make the store builds and are free within limits.

### 4.6 Files stored in the database

| Dependency | Where | Replacement |
|---|---|---|
| `STORAGE_DRIVER=db` in production | Vercel env; `render.yaml` | R2 for public post media; private bucket or disk for private files (decision 2) |
| `StoredObject` table (bytes, uncompressed) | `web/src/server/storage/db.ts`, migrations `20261126140000_stored_objects`, `20261130091000_stored_object_external_storage` | Copy-out script (Phase 5), keep the table until Phase 12 |
| Private files (evidence, guardian proof, class resources) | `web/src/server/institutions/files.ts`, `PrivateFile` model | Permission-checked API route, unchanged rules |
| Upload parts | `ws/<workspace>/uploads/<id>/` keys | Direct uploads |
| Seed media | `web/assets/seed` (read-only) | Bundled with the API image |

---

## 5. Gaps

Severity: **Critical** = could harm a child or break the law now; fix before launch.
**High** = a real weakness against section 7, ASVS L2, MASVS or DPDP. **Medium** = should close
before launch. **Low** = clean-up or defence in depth. "Fix in" is the phase that closes the gap.

| ID | Severity | Gap | Standard | Where | Fix in |
|---|---|---|---|---|---|
| S-1 | **Critical** | **No age capture and no guardian-consent gate for the campus network.** Anyone can onboard and post, message and be messaged with no age or consent check. Only `StudentRecord.birthDate` exists, and it's entered by staff | DPDP §9(1) (verifiable parental consent for under-18s), brief §7.5 | `web/src/server/auth/auth.ts` (`createMemberProfile`), `User` model | 3 (needs decisions 1 and 4) |
| S-2 | **Critical** | **Student data is probably stored outside India**, and with processors that have no DPA yet (Neon, Vercel, WorkOS, Ably, Expo). The docs point to Tokyo (`hnd1`, `ap-northeast-1`) | DPDP §16 + data-residency decision, brief launch blocker 7 | `docs/DEPLOY_VERCEL.md:21`, `docs/MIGRATION_RUNBOOK.md`, Neon console | Decision 2, then 9 and 11 |
| S-3 | High | **No Row-Level Security** that applies to the app. Isolation between workspaces and institutions is in application code only; one missed `where` leaks data. The app connects with the same (owner) URL that runs migrations | ASVS V4.1.3, V8.2; rule 2 | `web/src/server/database/db.ts`, `db-url.ts`; every service | 2 |
| S-4 | High | **Append-only history isn't append-only.** Triggers block `UPDATE` but not `DELETE` or `TRUNCATE`, and `ConsentEvent` / `AuditEvent` / `VerificationEvent` are deleted by cascade when a workspace, institution or guardian link is deleted | Brief §7.4, ASVS V7.3.3 | `web/prisma/migrations/20261203120000_institutions/migration.sql:825-831`; `schema.prisma` (`ConsentEvent` onDelete Cascade at :1642, :1644; workspace cascade on all three) | 2 |
| S-5 | High | **Rate-limit keys trust `X-Forwarded-For`.** A client can choose its own IP, which defeats the per-IP limits on `/app/token` and demo provisioning | ASVS V11.1.4, V2.2.1 | `web/src/server/api/routes.ts:34-37` | 3 |
| S-6 | High | **The Expo web app keeps its bearer token in `localStorage`**, where any script on the page (an XSS, a bad dependency) can read it. Mitigated by the 7/30-day limits and CSP | ASVS V3.2.3 | `mobile/src/lib/session.tsx:32-34` | 3 |
| S-7 | High | **No "download my data", "correct my data" or "delete my account"**, and no grievance contact. Deleting a profile today needs a database operator | DPDP §11, §12, §13 | none (`/settings/data` is "Data usage" only: `web/src/features/settings/settings.tsx:580`) | 8 |
| S-8 | High | **Message bodies and private files are stored in plain text** in the same database as everything else (`Message.text`; `StoredObject.data` holds verification evidence and guardian proof when `STORAGE_DRIVER=db`) | ASVS V6.1.1, V8.3.4; DPDP §8(5) | `schema.prisma` (`Message`, `StoredObject`), `web/src/server/storage/db.ts` | 5, 6 |
| S-9 | High | **Reports aren't reviewed by anyone.** No moderation queue, no reviewer role, no actions; a report of a message doesn't give reviewers the message | Child-safety duty; brief launch blocker 6 | `web/src/server/services/account.ts` (`createReport`) | 6 (attachments), 8 (queue) |
| S-10 | High | **"For you" ranks minors' feeds with behavioural signals** (engagement boost, "liked by 2+ follows") | DPDP §9(3) | `web/src/server/services/timelines.ts` | 8 |
| S-11 | Medium | **App sessions notice a WorkOS logout or password reset only every 15 minutes**, so a revoked session works for up to 15 minutes | Brief §7.2 ("next request"), ASVS V3.3.1 | `web/src/server/auth/app-session.ts:151` (`CHECK_MS`) | 3 (our own sessions, revoked at once) |
| S-12 | Medium | **No multi-factor sign-in required** for platform reviewers and admins or institution owners | ASVS V2.1 / V4.3.1 (admin interfaces), V2.8 | WorkOS dashboard; `needPlatform` in `institutions/access.ts:76` | 3 + 7 (Cloudflare Access on admin) |
| S-13 | Medium | `/health` is public and returns the mode, the names of missing WorkOS variables, and any env variable **names** that match `ably` | ASVS V14.3.2 | `web/src/server/api/routes.ts:60-73` | 1 |
| S-14 | Medium | **Videos are stored exactly as uploaded**: their metadata (location, device) is kept, and poster frames are made in the browser | Brief §7.7 (spirit), DPDP §8(5) | `web/src/server/services/media.ts:4-6` | 5 |
| S-15 | Medium | **Demo and live share one database**; only `workspaceId` separates fictional demo users from real children | Rule 2, defence in depth | `web/src/server/services/workspace.ts`, `auth/context.ts` | 4.11 (separate database and role) |
| S-16 | Medium | **No staff MFA or second reviewer for high-risk decisions** (approve, revoke, guardian approval) | ASVS V1.11.2 / V11.1.6 | `web/src/server/institutions/applications.ts`, `guardians.ts` | 8 (policy needed) |
| S-17 | Medium | **Department heads see every class**, not only their department (least privilege) | ASVS V4.1.3 | `web/src/server/institutions/access.ts:57` (`classAbilities`) | 4.9 (parity first, then a fix behind a flag) |
| S-18 | Medium | **No retention rules**: verification evidence, guardian proof, rejected applications and old consent files stay forever | DPDP §8(7) | `web/src/server/institutions/files.ts` | 8 |
| S-19 | Medium | **No push or email**, so guardian contact checks and invitations rely on in-app alerts or a call-back | Brief §5 | n/a | 6 |
| S-20 | Medium | **Over-the-air updates are on** with no code signing configured, so app code can change without a store review | MASVS-CODE-4 / RESILIENCE; target "stores only" | `mobile/app.json` (`expo-updates`, `updates.url`) | 7 |
| S-21 | Medium | **The app has no certificate pinning, root or jailbreak detection, app attestation or screen-capture protection** on private screens | MASVS-NETWORK-2, RESILIENCE-1/2, PLATFORM-3 | `mobile/` (none present) | 7 |
| S-22 | Medium | **No scanning for abuse material (CSAM) on public media** | Child safety | `media.ts` | 9 |
| S-23 | Medium | **Backups and restores aren't tested**; there's no point-in-time recovery proof | ASVS V12 / ops; brief launch blocker 2 | Neon | 9, 10 |
| S-24 | Low | **CI has no secret scanning, SAST or container scanning**, and `npm audit` only warns | ASVS V14.2.1, V10.3 | `.github/workflows/ci.yml` | 1 |
| S-25 | Low | **Session cookies are SameSite=Lax** (CSRF is still blocked by Origin + header) | ASVS V3.4.3 | `routes.ts:46`, `auth/callback/route.ts:23`, `auth/signout/route.ts:26` | 3 (Strict on our own subdomains) |
| S-26 | Low | **Rate limits live in Postgres** (an extra write per limited request; fixed windows allow a 2× burst at the edges) | Performance | `web/src/server/api/ratelimit.ts` | 1/3 (Valkey) |
| S-27 | Low | **Structure routes accept `z.unknown()`** at the route and validate inside the service | ASVS V5.1.3 (shape validated at the edge) | `institutions/routes.ts:509-510` | 4.9 |
| S-28 | Low | **A file named `potgresql connection.txt` sits in the repo folder** (ignored by git, not committed). It probably holds a database connection string | Secrets hygiene | repo root | You: move it out of the folder |
| S-29 | Low | **The GitHub repository and `main` aren't protected yet** (per the brief) | Supply chain | GitHub settings | You (brief launch blocker 3) |

**Already in good shape** (keep it this way while porting): server-side permission checks on every
request; 404 rather than 403 for things you may not know exist; composite foreign keys between
workspaces; database checks for enrollment verification and guardian-link activation; hashed
tokens and codes everywhere; PKCE hand-off with a one-time code; strict redirect allowlist;
idempotent posting, messaging and scheduled publication; magic-byte sniffing and image re-encoding;
the SSRF-safe link-preview fetcher; private-file authorization per owner type; ids-only live events;
CSP on both sites; no secrets in `EXPO_PUBLIC_*` (only the API address).

---

## 6. Risks by phase

| Phase | Main risks | How we limit them |
|---|---|---|
| **1 Monorepo** | Moving `mobile/` to `app/` and `web/src/shared` to `shared/` breaks the live app's build, the `@shared/*` alias or EAS settings (project ID, owner); switching npm to pnpm changes the resolved versions; Vercel's Root Directory `web` must keep working | Leave `web/` untouched and keep it building with npm; move with `git mv` so history follows; keep `app.json` IDs; lock files committed; CI builds both old and new before merge |
| **2 Drizzle** | `drizzle-kit pull` misreads composite foreign keys, enums, partial or GIN indexes and triggers, so the next generated migration tries to "fix" the schema; RLS with FORCE breaks the old Prisma app if the role is changed under it; **Vercel runs `prisma migrate deploy` on every push to main** | Pull from a **copy**; compare `pg_dump --schema-only` before and after (must be identical); Prisma keeps using the owner URL until cutover; RLS policies are added for the new app role only; decide 7.2 before anything merges to main |
| **3 Auth** | Two session systems at once; users locked out; consent gate locks existing under-18 accounts; WorkOS redirect URIs must include new hosts; cookies across subdomains | New sessions only for the new API; existing app tokens keep working until the switch; the gate applies to new sign-ups first and existing accounts get a grace path (decision 1); you add the redirect URIs |
| **4 Route port** | Behaviour drift (counts, cursors, error codes, ordering); 218 routes is a lot of surface; idempotency keys differ between APIs; performance of RLS on heavy queries (timelines, search) | A parity test per route that calls both APIs against the same database; group-by-group flags in the app; EXPLAIN checks on feed and search with RLS on |
| **5 Files and jobs** | Copying files out of `StoredObject` misses or corrupts some; two job systems run the same job twice (scheduled posts); R2 egress or the CSAM tool needing a custom domain | Copy, then verify with a checksum per object; keep the table until Phase 12; only one runner per job type at a time (old cron off for a type once pg-boss owns it); idempotent handlers already exist |
| **6 Realtime and messages** | Encrypting message bodies needs a migration of existing rows and key handling; 5,000 sockets on one free Arm VM; Socket.IO auth mistakes leak events | Encrypt new messages first, then backfill in batches with a reversible flag; key in SOPS, not in the database; k6 test before Ably is removed; ids-only payloads |
| **7 App parity** | 81 website pages to rebuild; security libraries (freeRASP, pinning, app integrity) break dev builds or need native config; turning OTA off means every fix needs a store review; keeping the bundle ID and package name | One area at a time behind flags; pin the backup key as well as the current one; release cadence planned; `com.ischoolie.app` unchanged |
| **8 DPDP** | Legal text is placeholder until a lawyer reviews it; deletion vs append-only audit (what to keep); feed changes for minors change engagement | Deletion removes personal data and keeps non-identifying audit rows (to confirm with a lawyer); lawyer list delivered |
| **9 Infrastructure** | Oracle Always Free capacity in Mumbai/Hyderabad can be unavailable; free VMs can be reclaimed when idle; a single VM is a single point of failure; Cloudflare free-plan limits (Access seats, WAF rules) | Nightly encrypted off-site backups; a tested restore on a fresh VM; runbook for re-creating the VM; staying within free limits checked step by step, and I stop and tell you if anything needs money |
| **10 Verification** | Findings late in the project; no second reviewer available | Security checks in CI from Phase 1; the review list is short and specific |
| **11 Cutover** | Data loss or drift during the copy; downtime longer than planned; WorkOS production keys or DNS mistakes; users must sign in again | Rehearse on copies with row counts and checksums; read-only window; rollback plan that points DNS back; **nothing runs against production without your "go"** |
| **12 Cleanup** | Removing Neon or Vercel before backups are proven; uninstalling the Neon integration deletes the database | Only after you confirm; backups verified first; you click the buttons |

---

## 7. What I need from you

### 7.1 Route count (please confirm)

The brief says 161 API routes; the code has **218** (213 in the two route tables plus 5 Next.js
route handlers). The 161 may count each toggle pair (PUT + DELETE) once, or predate the institution
routes. I plan to port all 218. Is that right?

### 7.2 Rule 5 vs today's deploys (needed before Phase 2 merges)

Every push to `main` runs `prisma migrate deploy` on Vercel (`web/scripts/vercel-migrate.sh`).
While the 11 existing migrations are applied this does nothing, but it is still "running prisma
migrate". My proposal:

1. Phase branches are not merged into `main` until we agree on this.
2. Before Phase 2 merges, change `vercel-build` to stop running migrations (a one-line change in
   `web/package.json`). From then on Drizzle migrations are run by hand with the owner role, and
   Prisma only mirrors them with `prisma db pull`.

### 7.3 The five decisions, and when each is needed

| # | Decision | Needed before | Affects |
|---|---|---|---|
| 1 | Under-18s locked until a guardian consents? | Phase 3 | Onboarding, consent gate, gap S-1 |
| 2 | Must student data stay in India? | Phase 3 (auth provider) and Phase 5 (private files) | WorkOS vs Better Auth; R2 vs Oracle Object Storage; gap S-2 |
| 3 | Is there real production data to migrate (including Supabase-era)? | Phase 5 (file move rehearsal), Phase 11 | Whether `migrate-from-supabase.ts` still matters; how big the cutover is |
| 4 | Minimum age (proposal 13+) | Phase 3 | Onboarding age check |
| 5 | At cutover, sign everyone in again? | Phase 11 | Session migration code (none if yes) |

### 7.4 Things only you can do (not urgent for Phase 1)

- Move `potgresql connection.txt` out of `D:\ecosystem`.
- Make the GitHub repository private and protect `main` (require the CI check).
- Check the Neon project's region (Neon console → project settings) and tell me.
- Create an Oracle Cloud account (Always Free) when we reach Phase 9, and confirm a Mumbai or
  Hyderabad Arm instance is available.

---

## 8. Phase 1 starting point

Branch `phase-1-monorepo` from this one. First commits: pnpm workspace + Turborepo skeleton,
`git mv mobile app`, a **copy** of `web/src/shared` in `shared/` (so `web/` stays untouched; a CI
check keeps the two copies identical until `web/` retires), then the NestJS `api/` skeleton with env
validation, Helmet, CORS, the 100 KB limit, `/v1` and `/v1/health`, then `docker-compose.yml`, CI
and Dependabot.
