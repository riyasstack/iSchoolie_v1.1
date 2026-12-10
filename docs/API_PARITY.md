# The new API answers like the old one

*Phase 4 of the migration (see [MIGRATION_PLAN.md](MIGRATION_PLAN.md)).*

The old server's routes (`web/src/server/api/routes.ts`) now also exist in the new server
(`api/`), at the same paths under `/v1` instead of `/api`. They take the same inputs and give the
same answers, including the same error codes and messages. The old site keeps running as it is
until cutover; nothing in `web/` changed.

## How we know

| Check | What it proves |
|---|---|
| `api/test/parity/inventory.test.ts` | Every one of the old dispatcher's 213 routes exists in the new API, except the 5 listed below as moved on purpose. |
| `api/test/parity/*.test.ts` | The old API and the new one get the same requests, on the same data, and must give the same answers (status and body). See below. |
| `api/test/demo.test.ts` | Demo mode: the new seeder writes exactly what the old one wrote, row for row. |
| `api/test/rls.test.ts` | The database still refuses what it should, with the new Phase 4 rules. |

How the parity tests work:

1. A scratch database is built by the migrations and filled by the old app's own seeder (27
   fictional people with their posts, follows, blocks, lists, messages and so on).
2. A second database is made as an exact copy of it.
3. The old API runs in the test process against the first copy, as on Vercel.
4. The new API runs against the second copy, as the restricted app role, under row-level
   security.
5. Every request goes to both, as the same person. The answers must match.

Some things differ by nature, and the comparison allows for them:

- new random ids, which are paired up the first time each side creates one
- request ids
- "now" timestamps, which may differ by up to a minute
- one-time codes
- `/api/` links, which read as `/v1/`

## Routes moved or replaced on purpose

| Old route | Now |
|---|---|
| `GET /api/stream`, `GET /api/realtime/token` | Phase 6 (Socket.IO). Until then the session says `realtime: "off"`, and the apps refresh as they do today without Ably. |
| `POST /api/app/token` | `POST /v1/auth/app/token` (Phase 3: the app proves it started the sign-in, with PKCE). |
| `GET`/`POST /api/onboarding` | `GET`/`POST /v1/onboarding` (Phase 3). Creating a profile now also needs a date of birth. |
| `/auth/callback`, `/auth/signout`, `/auth/password`, `/auth/app/approve` (outside the API) | `/v1/auth/callback`, `/v1/auth/logout`, `/v1/auth/password`, `/v1/auth/app` (Phase 3). |
| `GET /api/cron/jobs` (Vercel Cron) | Phase 5 (pg-boss). Until then the old site's job runner keeps working through the same `Job` table. |

## Small differences on purpose

- **Health.** `GET /v1/health` keeps the Phase 1 answer (`{status, checks}`). The old one also
  listed setting names, which tells an attacker too much (gap S-13).
- **Cross-site protection.** The old API wanted an `x-ischoolie-csrf` header on writes. The new one
  checks the browser's own `Sec-Fetch-Site` and `Origin` headers instead, so apps need no extra
  header.
- **Media links** start with `/v1/media/` instead of `/api/media/`.
- **A stable order** where the old API had none. The old API sometimes asked the database for "the
  first 20" without saying in what order, so two identical requests could get different people:
  typeahead, mention suggestions, message recipients, list members, conversation participants and
  hashtag ties. The new API sorts them (by name, handle or id). Same results, same order every time.
- **Finishing a large upload.** If saving the finished file fails, the half-done upload is kept so
  you can try again, instead of being thrown away.
- **Old sign-in accounts from before WorkOS** (the Supabase era) aren't relabelled. That waits for
  decision 3 in the migration plan, before Phase 5.

## Demo mode

The old site could run as a demo instead of the real network (`APP_MODE=demo`): every visitor got
a private copy of a fictional campus to try things in. The new server does the same, with one
big change: **demo data lives in its own database** (`ischoolie_demo`), never in the real one
(security item S-15).

- The routes are the same as before: `GET`/`POST /v1/session/start`, `POST /v1/app/demo`,
  `DELETE /v1/app/session`, `GET /v1/session/identities`, `POST /v1/session/actor`,
  `POST /v1/session/reset`. All the social and institution routes work in a demo too.
- A demo lasts 7 days after its last use (`DEMO_RETENTION_DAYS`). Expired demos are deleted when
  the server starts and every hour, with their files and scheduled posts.
- One address may start 20 demos an hour (`DEMO_PROVISION_LIMIT_PER_HOUR`), and everyone together
  2,000 an hour.
- Each demo may store 300 MB of uploads, as before.

Differences from the old demo:

- The demo cookie is `__Host-isc_demo`: HttpOnly, Secure and `SameSite=Strict` (the old one was
  `Lax`). It holds a random 256-bit token; only its hash is stored, so the old signing secret
  (`SESSION_SECRET`) isn't needed any more.
- A token the server doesn't know answers `SESSION_EXPIRED` (the old one said
  `SESSION_REQUIRED` when the signature was wrong, which can't happen now).
- `DELETE /v1/app/session` ends the app's demo. The old route ended live app sessions only, so in
  the old demo it did nothing.
- Sign-in routes (`/v1/auth/*`, `/v1/onboarding`, `/v1/account/*`, `/v1/consent/*`) don't exist in
  demo mode.
