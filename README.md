# iSchoolie

iSchoolie is moving to a new setup, one step at a time (see [docs/MIGRATION_PLAN.md](docs/MIGRATION_PLAN.md)).
While that happens, the old website keeps running exactly as before.

| Folder | What it is | Status |
|---|---|---|
| **`app/`** | The app for Android, iPhone and the web (Expo). Was `mobile/` | Live (talks to the old website's server) |
| **`api/`** | The new server (NestJS). Every address starts with `/v1` | New: only `/v1/health` so far |
| **`shared/`** | Text rules, formatting and types used by both `app/` and `api/` | A copy of `web/src/shared` until `web/` retires |
| `web/` | The old website and server (Next.js) | Live, unchanged, retires at cutover |
| `docker/` | Database setup for local development | |
| `scripts/` | Small helper scripts | |
| `docs/` | Guides and plans | Older guides still say `mobile/` where they mean `app/` |

`app/`, `api/` and `shared/` are one **pnpm workspace** (one `pnpm-lock.yaml` at the top), built with
**Turborepo**. `web/` is left out on purpose: it keeps its own npm setup and deploys as before.

## What you need

- Node.js 24 (`node -v`)
- pnpm 12 (`npm install -g pnpm@12`)
- Docker Desktop, for the local database (PostgreSQL 17) and Valkey (used for limits and live updates)

## First time

Run these in the top folder.

```powershell
pnpm install
```

```powershell
pnpm setup
```

`pnpm setup` writes a `.env` file with a new random password for every service. It never
overwrites an existing `.env`, and `.env` is never committed.

## Every day

Start the database and Valkey (they keep running in the background):

```powershell
pnpm db:up
```

Bring the database's tables up to date (the first time, and whenever someone adds a migration):

```powershell
pnpm --filter @ischoolie/api db:migrate
```

Start the new server, then open http://127.0.0.1:3000/v1/health. It shows whether the database
and Valkey answer.

```powershell
pnpm --filter @ischoolie/api dev
```

Start the app (it still uses the old website's server):

```powershell
pnpm --filter @ischoolie/app start
```

Stop the database and Valkey (your data stays):

```powershell
pnpm db:down
```

The old website: see [web/README.md](web/README.md). It runs with npm inside `web/`, as before.

## Checks

The same checks run on GitHub for every push and pull request:

```powershell
pnpm check
```

That runs type checks, tests and builds for `app/`, `api/` and `shared/`, and makes sure
`shared/` still matches `web/src/shared`. On GitHub, CI also starts the real database and Valkey
from `docker-compose.yml` and scans for leaked secrets, vulnerable packages and risky code (see
`.github/workflows/ci.yml`).

## Safety rules built into this setup

- **Packages**: only versions published at least 7 days ago are installed, and no package may run
  an install script unless it's listed in `pnpm-workspace.yaml`. Dependabot proposes updates weekly.
- **Database roles**: the server connects as `ischoolie_app`, which can read and write rows but
  can't create, change or drop tables, and whose queries stop after 5 seconds. Only migrations use
  `ischoolie_owner`. The server refuses to start as the owner or a superuser.
- **The database checks permissions too** (row-level security): every query runs as one person,
  and the database itself refuses rows that person may not see or change, so a bug in the server
  can't show one school's students to another. History (audit, consent, verification) can only be
  added to. Plain-language details: [docs/DATABASE_SECURITY.md](docs/DATABASE_SECURITY.md).
- **Settings**: the server refuses to start if a setting is missing or still a placeholder, and
  in production if an allowed web address isn't `https`.
- **Local services** listen on 127.0.0.1 only, with random passwords.

## Where to change things

| What | Where |
|---|---|
| An app screen | `app/src/app/` |
| Text rules, dates, API types | `shared/src/` **and** `web/src/shared/` (keep both the same) |
| Server settings | `api/src/config/env.ts` |
| What every server response gets (security headers, allowed web addresses, size limit) | `api/src/app.ts` |
| Database roles | `docker/postgres/roles.sql`, `docker/postgres/database.sql` |
| Database tables | `api/src/db/schema.ts`, then `pnpm --filter @ischoolie/api db:generate --name=<what-changed>` |
| Who may see and change which rows | `api/drizzle/0001_row_level_security.sql` (add a new migration to change it) |

More: [app/README.md](app/README.md) · [api/README.md](api/README.md) · [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) (the old website)
