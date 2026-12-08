# iSchoolie server (api/)

The new server, built with NestJS. It will take over from the old website's server (`web/`)
group by group (see [docs/MIGRATION_PLAN.md](../docs/MIGRATION_PLAN.md)). So far it has one
address:

| Address | What it tells you |
|---|---|
| `GET /v1/health` | `200` with `{"status":"ok","checks":{"database":"ok","valkey":"ok"}}`, or `503` naming what's down. Nothing else: no versions, settings or error details. |

## Run it

From the top folder, after `pnpm setup` and `pnpm db:up` (see the main README):

```powershell
pnpm --filter @ischoolie/api dev
```

It restarts when you save a file. Settings come from the `.env` file in the top folder.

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

`pnpm setup` fills all of them in for local development.

## The database

The tables are defined in `src/db/schema.ts` and built by the migrations in `drizzle/`:

- `0000_baseline.sql`: today's tables, exactly as the old app built them
- `0001_row_level_security.sql`: who may see and change which rows

How the database protects data is explained in plain words in
[docs/DATABASE_SECURITY.md](../docs/DATABASE_SECURITY.md).

| Task | Command |
|---|---|
| Bring a database up to date (runs as the owner role, never as the app) | `pnpm --filter @ischoolie/api db:migrate` |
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

These need a real PostgreSQL 17 (and Valkey) and run when the variables below are set. CI sets
them; locally they need `pnpm db:up`.
- `test/integration.test.ts`: database roles, Valkey, refusing to start as the owner
- `test/rls.test.ts`: row-level security; each run builds and drops a scratch database
- `test/schema-parity.test.ts`: the new migrations build exactly the old tables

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
| `src/main.ts` | Startup: settings, database role check, Valkey, listen |
| `src/app.ts` | Security headers, CORS, cross-site protection, body limit, `/v1` |
| `src/config/env.ts` | Settings and their checks |
| `src/infra/database.ts` | PostgreSQL pool and the role check |
| `src/infra/valkey.ts` | Valkey connection |
| `src/health/health.controller.ts` | `GET /v1/health` |
| `src/db/schema.ts` | The tables |
| `src/db/tx.ts` | `withActor`: every query runs as one person, in one transaction |
| `src/db/migrate.ts` | Applies migrations, as the owner role only |
| `src/institutions/roles.ts` | Permissions and role templates (same as the website's) |
| `drizzle/` | Migrations |
