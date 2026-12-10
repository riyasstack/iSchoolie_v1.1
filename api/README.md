# iSchoolie server (api/)

The new server, built with NestJS. It takes over from the old website's server (`web/`) at
cutover (see [docs/MIGRATION_PLAN.md](../docs/MIGRATION_PLAN.md)). Since Phase 4 it has all of the
old API's routes, at the same paths under `/v1` (the old ones were under `/api`), with the same
inputs and answers: posts, people, search, messages, lists, media, institutions and the rest. What
differs on purpose, and how that's tested: [docs/API_PARITY.md](../docs/API_PARITY.md).

Its own addresses, added in Phases 1 and 3:

| Address | What it does |
|---|---|
| `GET /v1/health` | `200` with `{"status":"ok","checks":{"database":"ok","valkey":"ok"}}`, or `503` naming what's down. Nothing else: no versions, settings or error details. |
| `GET /v1/auth/login`, `GET /v1/auth/app`, `GET /v1/auth/callback`, `POST /v1/auth/app/token`, `POST /v1/auth/logout` | Signing in and out (web and app) |
| `GET /v1/session` | Who you are, and what stage you're at |
| `GET /v1/onboarding`, `GET /v1/onboarding/handle`, `POST /v1/onboarding` | Creating your profile |
| `POST /v1/account/age` | Older profiles enter a date of birth |
| `GET /v1/consent`, `POST /v1/consent/code`, `POST /v1/consent/accept`, `POST /v1/consent/withdraw` | Parent or guardian consent for 13-17 year olds |

How sign-in, sessions, ages and consent work: [docs/AUTH.md](../docs/AUTH.md).

Every answer has the old API's shape: `{"data": …}` on success, and
`{"error": {"code", "message", "details", "requestId"}}` on failure, with the old error codes.
Every response has an `X-Request-Id` header, and answers are never cached (`private, no-store`).

## Run it

From the top folder, after `pnpm setup` and `pnpm db:up` (see the main README):

```powershell
pnpm --filter @ischoolie/api dev
```

It restarts when you save a file. Settings come from the `.env` file in the top folder.

### Demo mode

The same server can run as a demo instead of the real network: every visitor gets a private,
fictional campus for a week, can act as any of its people and can start over. Demo data lives in
its own database, `ischoolie_demo`, which `pnpm db:up` creates next to the real one. To run it:

```powershell
pnpm --filter @ischoolie/api db:migrate:demo
```

```powershell
pnpm --filter @ischoolie/api dev:demo
```

It listens on port 3001, with the settings from `.env` and then `.env.demo` (which `pnpm setup`
writes). Start a demo from a browser with `http://localhost:3001/v1/session/start`.

**If your local database is older than Phase 4** it has no demo database or demo role yet. Run
`pnpm setup` (it adds the missing lines to `.env` and writes `.env.demo`), then rebuild the local
database: `pnpm db:down`, delete the Docker volume `ischoolie_pgdata`, `pnpm db:up`, and run both
migrations again. This deletes your local test data only.

## What every request gets

- **Security headers** (Helmet): responses can't be framed, run as a page or loaded by other sites.
- **Allowed web addresses** (CORS): only the addresses in `CORS_ORIGINS` may call the server from
  a browser. Changes (POST, PUT, PATCH, DELETE) sent by a browser from any other site are refused
  with `403`.
- **Size limit**: request bodies are JSON only and at most 100 KB (`413` otherwise).
- **Versioned addresses**: everything is under `/v1`.
- **Input checks**: routes check their input with a Zod schema (`src/common/zod.pipe.ts`).

## Before it starts

The server stops with a clear message (never showing a password) when:

- a setting is missing, malformed or still a placeholder such as `change-me`
- in production: a web address in `CORS_ORIGINS` isn't `https`, or is a local address
- it is connected as a role that could get around the database's protections: the owner role
  (`DATABASE_OWNER_ROLE`), a superuser, a role with BYPASSRLS, or a role that owns any table
- the role has no statement time limit
- the database or Valkey doesn't answer

## Settings

| Setting | Example | Notes |
|---|---|---|
| `NODE_ENV` | `development` | `development`, `test` or `production` |
| `HOST`, `PORT` | `127.0.0.1`, `3000` | |
| `DATABASE_URL` | `postgresql://ischoolie_app:…@127.0.0.1:5432/ischoolie` | The restricted app role |
| `DATABASE_OWNER_ROLE` | `ischoolie_owner` | The role the server must never be |
| `VALKEY_URL` | `redis://default:…@127.0.0.1:6379` | Password required |
| `CORS_ORIGINS` | `https://app.ischoolie.in,https://admin.ischoolie.in` | Exact addresses, comma-separated |
| `WORKOS_CLIENT_ID`, `WORKOS_API_KEY` | from the WorkOS dashboard | Staging values locally; production refuses a staging (`sk_test_`) key |
| `WORKOS_REDIRECT_URI` | `https://api.ischoolie.in/v1/auth/callback` | This API's callback; also listed in the WorkOS dashboard |
| `WEB_APP_URL` | `https://app.ischoolie.in` | Where web sign-ins land; must be in `CORS_ORIGINS` |
| `APP_REDIRECT_URIS` | `ischoolie://auth` | The only addresses an app sign-in returns to (exact match) |
| `TRUST_CLOUDFLARE` | `false` | `true` only behind Cloudflare: rate limits then use `CF-Connecting-IP` |
| `SEED_MEDIA_DIR` | `web/assets/seed` (the default) | The fictional people's photos, GIFs and videos |
| `APP_MODE` | `live` (the default) | `demo` runs the demo instead; the WorkOS and app sign-in settings are then not needed |
| `DEMO_SEED_DATABASE_URL` | `postgresql://ischoolie_demo_seed:…@127.0.0.1:5432/ischoolie_demo` | Demo mode only: must be that role, on the same database as `DATABASE_URL` |
| `DEMO_RETENTION_DAYS`, `DEMO_PROVISION_LIMIT_PER_HOUR` | `7`, `20` | Demo mode only: how long an unused demo is kept; new demos per address per hour |

Demo mode also refuses to start if its database holds the real network.

`pnpm setup` fills all of them in for local development, except the two WorkOS values, which you
copy from the WorkOS dashboard (Staging > API Keys). If your `.env` is older than Phase 3, add
the sign-in lines from `scripts/setup-local.mjs` to it by hand (setup never overwrites it).

## The database

The tables are defined in `src/db/schema.ts` and built by the migrations in `drizzle/`:

- `0000_baseline.sql`: today's tables, exactly as the old app built them
- `0001_row_level_security.sql`: who may see and change which rows
- `0002_accounts_and_sessions.sql`, `0003_accounts_security.sql`: sessions, dates of birth and
  guardian consent (Phase 3), with their row-level security
- `0004_phase4_functions.sql`: small database functions and rules the ported routes need (Phase 4)

How the database protects data is explained in plain words in
[docs/DATABASE_SECURITY.md](../docs/DATABASE_SECURITY.md).

| Task | Command |
|---|---|
| Bring a database up to date (runs as the owner role, never as the app) | `pnpm --filter @ischoolie/api db:migrate` |
| The same for the demo database | `pnpm --filter @ischoolie/api db:migrate:demo` |
| Once, on an empty database: create the live workspace (changes nothing if there is one) | `pnpm --filter @ischoolie/api db:bootstrap` |
| Change a table: edit `src/db/schema.ts`, then | `pnpm --filter @ischoolie/api db:generate --name=<what-changed>` |
| Check the schema and the migrations agree (CI does this) | `pnpm --filter @ischoolie/api db:check` |

Rules for migrations:
- Only add things, or make the change reversible. Never drop or rename a column in the same
  release as the code that stops using it.
- Never run `prisma migrate` again: while the old website exists, this folder owns the schema.
- Every query in the API goes through `withActor` (`src/db/tx.ts`). Outside it, the database
  shows no rows at all.

## Tests

```powershell
pnpm --filter @ischoolie/api test
```

These run anywhere:
- `test/env.test.ts`: settings
- `test/app.test.ts`: headers, CORS, cross-site protection, size limit, `/v1`, health
- `test/zod.pipe.test.ts`
- `test/valkey.test.ts`
- `test/roles.test.ts`
- `test/auth-units.test.ts`: ages, tokens and codes, cookies, client address, rate limits

These need a real PostgreSQL 17 (and Valkey) and run when the variables below are set. CI sets
them; locally they need `pnpm db:up`.
- `test/integration.test.ts`: database roles, Valkey, refusing to start as the owner
- `test/rls.test.ts`: row-level security; each run builds and drops a scratch database
- `test/schema-parity.test.ts`: the new migrations build exactly the old tables
- `test/auth.test.ts`: every sign-in, session, onboarding, age and consent route, including one
  person not reaching another's data (WorkOS is faked)
- `test/parity/`: the old API and the new one answer the same requests the same way, and every old
  route exists (these also need the old app's packages: `npm ci` in `web/`)
- `test/demo.test.ts`: demo mode, and the seed role reaching demo databases only

```powershell
$env:TEST_DATABASE_URL = "<DATABASE_URL from .env>"
$env:TEST_OWNER_DATABASE_URL = "<MIGRATION_DATABASE_URL from .env>"
$env:TEST_SUPERUSER_DATABASE_URL = "postgresql://postgres:<POSTGRES_PASSWORD from .env>@127.0.0.1:5432/postgres"
$env:TEST_VALKEY_URL = "<VALKEY_URL from .env>"
pnpm --filter @ischoolie/api test
```

## Files

| Path | What |
|---|---|
| `src/main.ts` | Startup: settings, database role check, Valkey, live workspace, listen |
| `src/app.ts` | Security headers, CORS, cross-site protection, body limit, `/v1` |
| `src/config/env.ts` | Settings and their checks |
| `src/infra/database.ts` | PostgreSQL pool and the role check |
| `src/infra/valkey.ts` | Valkey connection |
| `src/health/health.controller.ts` | `GET /v1/health` |
| `src/db/schema.ts` | The tables |
| `src/db/tx.ts` | `withActor`: every query runs as one person, in one transaction |
| `src/db/migrate.ts` | Applies migrations, as the owner role only |
| `src/institutions/roles.ts` | Permissions and role templates (same as the website's) |
| `src/auth/` | Sign-in routes, sessions, who's asking (`viewer.ts`), WorkOS, cookies, rate limits |
| `src/accounts/` | Onboarding, date of birth, guardian consent |
| `src/db/bootstrap.ts` | Creates the live workspace on an empty database |
| `src/common/` | The old API's answer and error format, input checks |
| `src/social/` | The campus network: posts, people, timelines, search, messages, lists, media (`routes/` has the addresses) |
| `src/institutions/` | Institutions, applications, the verification center and the institution workspace |
| `src/demo/` | Demo mode: the fictional campus (`fixtures.ts`, `seeder.ts`), demo sessions, its routes |
| `drizzle/` | Migrations |
