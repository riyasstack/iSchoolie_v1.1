# Deploying to Vercel (live mode, one hosted PostgreSQL)

Project: **ischoolie_v2.1** (team `green-9edc`), Git-linked to `riyasstack/iSchoolie_v1.1`
branch `main` — every push to `main` deploys to production.

Production URL: **https://ischooliev21.vercel.app** (deployment-specific URLs such as
`ischooliev21-xxxx-green-9edc.vercel.app` sit behind Vercel's login protection).

> The current production deployment still uses Supabase (database + Auth). Moving it to this
> setup is a planned cutover: follow [MIGRATION_RUNBOOK.md](MIGRATION_RUNBOOK.md). This page
> describes the target setup.

## 1. Project settings

- **Root Directory: `web`** (Settings → Build and Deployment). Without it, every deployment stops
  on purpose and the previous version stays live.
- **Include files outside the root directory in the Build Step: on** (Vercel default, same page).
  The build also turns the Expo app (`mobile/`) into a web page served at **`/app`**.
- Framework preset: Next.js (also set by `web/vercel.json`)
- Build command: `npm run vercel-build` (set by `web/vercel.json`). It first builds the Expo app
  for the browser into `web/public/app` (`web/scripts/build-app.mjs`). Production builds finish by
  applying pending database migrations; if that fails, the new version isn't published.
- Install command / output directory: defaults
- Function region: the same region as the database (e.g. `hnd1` for Tokyo).

## 2. Database

One hosted PostgreSQL 15+ reachable from Vercel (e.g. Neon through the Vercel Marketplace,
AWS RDS, Crunchy Bridge) holds everything: app records, sign-in accounts and sessions, and
uploaded files (`STORAGE_DRIVER=db`). It needs the `pg_trgm` extension (created by the
migrations) and TimeZone UTC.

- Runtime: `DATABASE_URL` = the **pooled** connection string (`?sslmode=require`). Hosting
  integrations' `POSTGRES_PRISMA_URL` / `POSTGRES_URL` are read when `DATABASE_URL` isn't set.
- Migrations: a **direct** connection — `DIRECT_URL`, `DATABASE_URL_UNPOOLED` (Neon) or
  `POSTGRES_URL_NON_POOLING` (see `web/src/server/database/db-url.ts`).
- Staging and local development use their own databases; never point them at production.

## 3. Environment variables (Production)

Config (non-secret):

```env
APP_MODE=live
WORKOS_CLIENT_ID=client_…            # WorkOS Production environment
NEXT_PUBLIC_WORKOS_REDIRECT_URI=https://ischooliev21.vercel.app/auth/callback
STORAGE_DRIVER=db
DB_PIN_TIMEZONE=false
DB_POOL_MAX=5
REALTIME=off
INLINE_JOBS=true
FORCE_SECURE_COOKIES=true
```

Secrets (type *Secret*, added by the project owner — never committed or pasted into chat):

| Variable | What it is |
|---|---|
| `DATABASE_URL` | pooled connection string to the production database |
| `WORKOS_API_KEY` | WorkOS Production API key (`sk_live_…`): password changes from Settings, account import |
| `WORKOS_COOKIE_PASSWORD` | 32+ random characters (encrypts the session cookie; changing it signs everyone out) |
| `CRON_SECRET` | optional, for the daily cron (`/api/cron/jobs`) |
| `ABLY_API_KEY` | live messages, typing and read receipts in real time: an API key from an [Ably](https://ably.com) app (free tier is enough to start). Without it, chats update by polling |

For **Preview** (staging) use a separate database and the WorkOS **Staging** environment's
keys, with `NEXT_PUBLIC_WORKOS_REDIRECT_URI` = the preview's stable URL + `/auth/callback`.

In the WorkOS dashboard (each environment), register the redirect URI above, the sign-in
endpoint `https://ischooliev21.vercel.app/signin` and the sign-out redirect
`https://ischooliev21.vercel.app` (the origin, exactly), and turn on Email + Password (with email verification),
Google and GitHub. Google/GitHub OAuth credentials go into WorkOS, not Vercel. See
AUTH_INTEGRATION.md.

## 4. Migrations

Production deployments apply them (`web/scripts/vercel-migrate.sh`). To run them yourself, use a
direct connection:

```bash
DIRECT_URL="postgresql://…direct-host…/db?sslmode=require" npm run db:migrate
```

`prisma migrate deploy` applies only pending migrations and keeps the full history in
`_prisma_migrations`.

## 5. Notes

- Uploads: images ≤ 5 MB, GIFs ≤ 15 MB, videos ≤ 40 MB, 300 MB per member. Vercel rejects
  request bodies over 4.5 MB, so files over 4 MB upload in 4 MB parts; downloads stream in
  1 MB database reads and video ranges are served 4 MB at a time.
- The LIVE network is created on first request. For fictional starter content so guests have
  something to browse, run once from your machine with `DATABASE_URL` pointing at the database:
  `npm run live:bootstrap -- --sample`.
- Hobby plan crons run once a day; due jobs (scheduled posts, link previews, cleanup of
  abandoned uploads) also run in the background after API requests (`INLINE_JOBS=true`).
- Realtime is off on Vercel (`REALTIME=off`): badges and new messages update by polling.
- Read-only database access for pgAdmin: see MIGRATION_RUNBOOK.md §10.
