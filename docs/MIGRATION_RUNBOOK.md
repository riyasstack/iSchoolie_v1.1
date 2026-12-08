# Moving iSchoolie off Supabase — runbook

Production today: Next.js on Vercel (`ischoolie_v2.1`), data in **Supabase Postgres**
(project `elwhfprrylzzrmabbsus`), sign-in by **Supabase Auth**, uploads in the database
(`STORAGE_DRIVER=db`).

After the move: the same Next.js app on Vercel, with **one hosted PostgreSQL** (any provider
reachable from Vercel — e.g. Neon from the Vercel Marketplace, AWS RDS, Crunchy Bridge) holding
the app records and uploaded media (`StoredObject`), and **WorkOS AuthKit** holding sign-in
accounts, password hashes and sessions. (The first plan kept accounts and sessions in the same
database; you chose WorkOS instead, so they live there.) Prisma and the full migration history
stay.

Nothing in this document has been run against production. Every step that touches production
data, Vercel settings, WorkOS production, traffic or Supabase resources is marked **[approval]**.

---

## 1. What moves, and how

| | Supabase today | After the move | How |
|---|---|---|---|
| App data (profiles, posts, follows, DMs, …) | `public` schema | same tables, same ids | `copy-data` (row-for-row, foreign keys re-validated) |
| Sign-in accounts | `auth.users` | WorkOS users, `external_id` = the Supabase user id | `import-auth` |
| Email + password | bcrypt hash in `auth.users.encrypted_password` | the same hash, imported into WorkOS as `bcrypt` | `import-auth` |
| Google / GitHub logins | `auth.identities` | nothing to copy — WorkOS joins a Google/GitHub sign-in to the user with the same verified email | WorkOS dashboard |
| Profile ↔ account links | `AuthIdentity(provider "supabase", subject = Supabase user id)` | the same rows, relabelled `("workos", WorkOS user id)` | `import-auth` |
| Sessions | Supabase JWT cookies | **not moved** — everyone signs in again | — |
| Uploaded files | `StoredObject` (db driver), possibly some in Supabase Storage | `StoredObject`, same keys | `copy-data` + `import-media` |
| Emails (verification codes, password reset) | Supabase's mailer | WorkOS sends them | WorkOS dashboard |

### Profiles keep their ids

`User.id` never changes, so every post, follow, cheer, message, upload and notification stays
attached to the same person. Only the link changes: `import-auth` creates each person's WorkOS
user and points their `AuthIdentity` row at it. `verify` proves ownership per profile (posts,
follows, cheers, shares, saved posts, messages, uploads, conversations — same counts, same
owners) and that every link resolves to an existing WorkOS user.

### Can the passwords move? Yes — checked

Supabase Auth (GoTrue) stores **bcrypt** (`$2a$`, cost 10) — a standard, salted password hash.
WorkOS accepts bcrypt imports (`password_hash_type: "bcrypt"` on user creation) and checks the
password against it at sign-in, so people keep their passwords. The hash goes straight from the
source database to the WorkOS API over HTTPS; it never touches a file or a log, and it can't be
turned back into the password.

- `plan` counts hashes in any other format. Those aren't imported; the people concerned use
  **Forgot password?** on the sign-in page (WorkOS emails the reset link).
- People who never had a password (Google/GitHub only) keep using that provider, or set a
  password with *Forgot password?* or **Settings → Change password**.

### Who isn't imported (reported with counts by `plan`)

- deleted in Supabase (`deleted_at`), banned (`banned_until` in the future), anonymous users,
  phone-only users (no email);
- a second account with the same email (case-insensitive): the verified/older one wins;
- an email that already exists in WorkOS without being verified on **both** sides (see below).

Their profiles and content stay (owned by the same profile ids); `verify` reports links that
still say `supabase`.

### Sessions at the switch

Supabase sessions are JWTs signed by Supabase; the new app doesn't accept them. At the switch
**everyone is signed out** and signs in again on WorkOS's page with the same email + password,
Google or GitHub. Leftover `sb-<ref>-auth-token` cookies are deleted by the proxy on the first
page view. Nothing is lost: signing in again lands on the same profile.

### Account-takeover protections (during and after)

- **No hash exports at rest.** `import-auth` reads `auth.users` from the source database and
  sends each hash only to the WorkOS API; logs show counts only.
- **Unverified stays unverified.** People Supabase hadn't verified are imported unverified;
  WorkOS emails them a code at their first sign-in, and onboarding also refuses unverified emails.
- **No pre-registration capture.** Someone could sign up in WorkOS with another person's email
  before the import. `import-auth` only joins an existing WorkOS user to a profile when *both*
  Supabase and WorkOS had verified the address; otherwise it skips (and reports) that account.
  Google/GitHub sign-ins join an account only through a verified email (WorkOS identity linking).
- **Production is explicit.** With an `sk_live_` key, `import-auth` refuses to run without
  `--confirm-workos=production`, and every writing command needs `--confirm=<target db name>`.
- **Resets end every session**; changing the password from Settings needs a sign-in within the
  last 10 minutes. WorkOS rate-limits and screens its sign-in pages (no passwords reach the app).
- **During the cutover window** writes are frozen (§7 step 1) and Supabase sign-ups are paused,
  so nothing can appear on the old side after the final copy. A new WorkOS sign-up during the
  window can't create a profile until writes reopen. `import-auth` is safe to re-run: it finds
  the users it created by `external_id`.

### Uploads

Production already runs `STORAGE_DRIVER=db`, so its files are rows in `StoredObject` and move
with `copy-data` under the same keys — every `MediaAsset` reference keeps working. Files from
before that switch could be in Supabase Storage (bucket `ischoolie-media`): `plan` counts files
referenced but not in the database, and `import-media` copies them by key through Supabase
Storage's S3 endpoint. `verify` checks every referenced file exists, compares bytes (md5) with
the source, and with `--app-url` downloads public files through the app's authorized
`/api/media/:id` route.

Limits are unchanged: images 5 MB, GIFs 15 MB, videos 40 MB, 300 MB per member. Vercel rejects
request bodies over 4.5 MB, so files over 4 MB now upload in 4 MB parts (start → parts →
complete; each part retried; abandoned uploads purged after an hour). Downloads stream from the
database in 1 MB reads, and open-ended video ranges are answered 4 MB at a time.

---

## 2. Environments (kept apart)

| Environment | Database | Sign-in |
|---|---|---|
| Local development | `ischoolie` on the project-local PostgreSQL (`npm run db:start`) | live mode on :3001 → WorkOS **Staging**, or the local stand-in (`web/scripts/fake-workos.mjs`) without keys |
| Automated tests | `ischoolie_test` (same local server) | the local stand-in only (`npm test` refuses any database URL without "test") |
| Local rehearsal | `ischoolie_rehearsal_source` / `_target` (local) | the local stand-in on :4456 (`npm run migrate:rehearse` refuses non-local servers) |
| Staging | its own hosted database (or a provider branch) | WorkOS **Staging** — Vercel Preview variables |
| Production | the new hosted database | WorkOS **Production** — Vercel Production variables |

Never point local development, tests or staging at the production database or at WorkOS
Production.

---

## 3. Tooling

```bash
npm run migrate:supabase -- plan                                    # read-only dry run
npm run migrate:supabase -- copy-data    --confirm=<target db name> [--replace]
npm run migrate:supabase -- import-auth  --confirm=<target db name> [--confirm-workos=production]
npm run migrate:supabase -- import-media --confirm=<target db name>
npm run migrate:supabase -- verify       [--app-url=https://…]
```

Environment for the tool (shell only — never commit or paste into chat):

```bash
MIGRATION_SOURCE_URL='postgresql://postgres.<ref>:<password>@aws-0-ap-northeast-1.pooler.supabase.com:5432/postgres?sslmode=require'
MIGRATION_TARGET_URL='postgresql://<owner>:<password>@<host>/<db>?sslmode=require'   # direct, not pooled
WORKOS_API_KEY='sk_test_…'      # the WorkOS environment to import into (sk_live_… for production)
WORKOS_CLIENT_ID='client_…'
# Only if plan reports files outside the database (Supabase → Storage → Settings → S3 access keys):
SOURCE_S3_ENDPOINT='https://elwhfprrylzzrmabbsus.storage.supabase.co/storage/v1/s3'
SOURCE_S3_BUCKET='ischoolie-media'  SOURCE_S3_REGION='ap-northeast-1'
SOURCE_S3_ACCESS_KEY_ID='…'  SOURCE_S3_SECRET_ACCESS_KEY='…'
```

The source is only read (read-only sessions and transactions). `copy-data` runs in one target
transaction (all or nothing) and refuses a non-empty target unless `--replace`. `import-auth`
creates WorkOS users one by one and relabels each link right after; if it stops halfway, run it
again.

**Local rehearsal** (done — see §11):

```bash
npm run db:start                       # separate terminal
npm run migrate:rehearse               # Supabase-shaped source → migrate → verify (WorkOS stand-in)
node scripts/dev-rehearsal.mjs         # live server on :3002 + the stand-in on :4456
MIGRATION_REHEARSAL=1 E2E_BASE_URL=http://localhost:3000 npx playwright test --project=rehearsal
```

---

## 4. Before the day

1. **[approval]** Create the production PostgreSQL (PostgreSQL 15+, `pg_trgm` available, same
   region as the Vercel functions, e.g. Tokyo `hnd1` for `ap-northeast-1`). Create a second
   database (or branch) for staging. Note the *pooled* URL (runtime) and the *direct* URL
   (migrations, the tool).
2. **[approval]** WorkOS, in both the Staging and the Production environment (details in
   [AUTH_INTEGRATION.md](AUTH_INTEGRATION.md#workos-dashboard)):
   - Redirects: redirect URI `https://ischooliev21.vercel.app/auth/callback` (Staging: the preview
     URL and `http://localhost:3001/auth/callback`), sign-in endpoint `…/signin`, sign-out redirect
     `https://ischooliev21.vercel.app` (the origin, exactly; Staging: `http://localhost:3001`);
   - Authentication: Email + Password, **Email verification** on, Google and GitHub;
   - Sessions: access token duration (a few minutes), inactivity timeout, maximum session length;
   - Emails: optionally send from your own domain (WorkOS's sender works out of the box).
3. **[approval]** Google / GitHub (only if `plan` reports such logins, or you want the buttons):
   create a Google OAuth client and a GitHub OAuth app for production with the redirect URI
   WorkOS shows for each provider, and enter their ids/secrets in the WorkOS dashboard (not in
   Vercel or the repo). Provider user ids don't need to match the old ones: WorkOS links by
   verified email.
4. Get the Supabase *session pooler* connection string (Supabase → Connect → Session pooler) for
   `MIGRATION_SOURCE_URL`. The direct host `db.<ref>.supabase.co` is IPv6-only.
5. Install PostgreSQL 17 client tools for the backup (already on this machine:
   `C:\Program Files\PostgreSQL\17\bin`).

## 5. Dry run, backup, staging rehearsal

### 5a. Dry run (read-only, any time)

```bash
npm run migrate:supabase -- plan
```

Read the report: schema version, rows per table, accounts to import / skip (with reasons),
password-hash formats, Google/GitHub counts, emails that already exist in WorkOS, files outside
the database. Resolve every ✗ before continuing.

### 5b. Backup (read-only on Supabase)

1. Supabase → Database → Backups: confirm a recent daily backup exists.
2. Logical dump including Auth and Storage metadata:

   ```bash
   "C:\Program Files\PostgreSQL\17\bin\pg_dump.exe" --format=custom --no-owner --no-privileges \
     --schema=public --schema=auth --schema=storage --file=supabase-YYYYMMDD.dump "$MIGRATION_SOURCE_URL"
   ```

   It contains password hashes and personal data: keep it encrypted, outside the repo, and delete
   it when Supabase is retired.

### 5c. Staging rehearsal (production data, staging database, WorkOS Staging)

1. `DATABASE_URL=<staging direct URL> npx prisma migrate deploy` (creates the schema, all 8 migrations).
2. Run with `MIGRATION_TARGET_URL=<staging direct URL>` and the **Staging** `WORKOS_API_KEY`:
   `copy-data --confirm=<staging db>` → `import-auth --confirm=<staging db>` →
   `import-media --confirm=<staging db>` (if needed) → `verify`. Note how long `copy-data` and
   `import-auth` take: that sizes the maintenance window.
3. **[approval]** Vercel → Settings → Environment Variables → **Preview** scope: the variables
   from §6 with staging values (`DATABASE_URL` = staging pooled URL, WorkOS Staging keys,
   `NEXT_PUBLIC_WORKOS_REDIRECT_URI` = the preview's stable URL + `/auth/callback`, registered in
   WorkOS Staging). Deploy this branch as a preview.
4. On the preview: sign in with your real email and old password (it's a copy), open your posts,
   DMs and media; sign up a new test account (verification code), onboard, post, upload a GIF
   over 4 MB, message someone, log out/in, change the password from Settings; try *Forgot
   password?*; browse signed out and check that actions ask you to sign up.
5. `npm run migrate:supabase -- verify --app-url=https://<preview host>`.
6. Don't send real traffic to the target before `copy-data`: the app creates an empty network on
   first request, and `copy-data` would then refuse to run (by design) until `--replace`.

## 6. Vercel environment variables (Production)

| Variable | Value | Type |
|---|---|---|
| `APP_MODE` | `live` | config |
| `DATABASE_URL` | new database, **pooled** URL (`?sslmode=require`) | **secret** |
| `DIRECT_URL` | new database, direct URL — only for running migrations from CI/your machine; optional at runtime | **secret** |
| `WORKOS_CLIENT_ID` | WorkOS Production → API keys (`client_…`) | config |
| `WORKOS_API_KEY` | WorkOS Production → API keys (`sk_live_…`) | **secret** |
| `WORKOS_COOKIE_PASSWORD` | 32+ random characters (`node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`) | **secret** |
| `NEXT_PUBLIC_WORKOS_REDIRECT_URI` | `https://ischooliev21.vercel.app/auth/callback` | config |
| `STORAGE_DRIVER` | `db` (unchanged) | config |
| `DB_POOL_MAX` | `5` (unchanged) | config |
| `DB_PIN_TIMEZONE` | `false` behind poolers that reject startup options; database TimeZone must be UTC | config |
| `INLINE_JOBS`, `REALTIME`, `FORCE_SECURE_COOKIES` | `true`, `off`, `true` (unchanged) | config |
| `CRON_SECRET` | optional, unchanged | **secret** |

**Remove** after the switch: `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`,
`SUPABASE_POOLER_HOST`, the `S3_*` variables, and anything the Supabase↔Vercel integration
synced (`POSTGRES_*`, `SUPABASE_*`) — disconnect that integration first so it doesn't re-add them.

## 7. Cutover (production) — the exact steps

Plan a 30-minute window; staging timings tell you the real length.

1. **[approval] Freeze writes.** Vercel → Firewall → Custom rule: *If* request path starts with
   `/api/` *and* method is one of POST, PUT, PATCH, DELETE *and* IP address is not `<your public
   IP>` → **Deny**. Reads keep working for everyone; nobody but you can change data (on the old
   site now, and on the new one until step 9). Signing in still works (WorkOS's page and a `GET`
   callback); the exception lets you onboard, post and upload in step 8.
2. **[approval] Pause Supabase sign-ups.** Supabase → Authentication → Sign In / Providers →
   turn off "Allow new users to sign up".
3. `npm run migrate:supabase -- plan` (with the Production `WORKOS_API_KEY`) → expect "No blockers".
4. `DATABASE_URL=<prod direct URL> npx prisma migrate deploy`.
5. **[approval — writes production data and WorkOS Production]**
   ```bash
   npm run migrate:supabase -- copy-data    --confirm=<prod db name>
   npm run migrate:supabase -- import-auth  --confirm=<prod db name> --confirm-workos=production
   npm run migrate:supabase -- import-media --confirm=<prod db name>    # only if plan reported files outside the database
   npm run migrate:supabase -- verify                                    # must end "Everything matches."
   ```
6. **[approval — Vercel settings]** Set the Production variables from §6 (new `DATABASE_URL`,
   `WORKOS_*`, `NEXT_PUBLIC_WORKOS_REDIRECT_URI`). Changing variables doesn't touch the running
   deployment.
7. **[approval — switches traffic]** Deploy this code to production: merge to `main` (Git-linked
   project deploys automatically) or promote the verified preview built with the production
   variables.
8. Check production from your allow-listed IP while everyone else is still frozen:
   - `curl https://ischooliev21.vercel.app/api/health` → 200;
   - `npm run migrate:supabase -- verify --app-url=https://ischooliev21.vercel.app`;
   - log in with your own email and old password, open your posts, a DM, an image and a video;
   - try *Forgot password?* and confirm WorkOS's email arrives; try Google/GitHub if used.
9. **[approval] Reopen writes**: delete the firewall rule. Post, message and upload once yourself.
10. Watch Vercel logs for `auth.callback` and `auth.proxy` entries and 5xx, and the WorkOS
    dashboard's sign-in events.

## 8. Rollback

- **Before step 9 (writes still frozen):** Vercel → Deployments → the previous production
  deployment → **Instant Rollback**. It runs the old build with its old environment, against
  Supabase, which was only ever read. Turn Supabase sign-ups back on and remove the firewall
  rule. No data is lost. The imported WorkOS users stay unused (delete them in WorkOS if you
  abandon the move).
- **After step 9:** new posts, messages and accounts exist only in the new database and WorkOS.
  Prefer fixing forward. If you must roll back, keep writes frozen, take a dump of the new
  database first, and plan a manual merge of the new rows — there's no automated reverse copy.
  This is why step 8's checks happen before writes reopen.

## 9. After the switch

- Keep Supabase untouched and read-only for two weeks as a fallback.
- **[approval — deletes resources]** Then: take a final `pg_dump`, delete the Supabase project
  (and the unused `supabase-amethyst-door` integration resource), revoke Supabase Storage S3 keys,
  remove the Supabase MCP server from `.mcp.json`, delete the local backup files.
- Rotate any secret that ever lived in Supabase dashboards or the old Vercel variables.

## 10. pgAdmin with a read-only account

Run as the database owner (once per database):

```sql
CREATE ROLE ischoolie_readonly WITH LOGIN PASSWORD '<generate a long random password>'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
ALTER ROLE ischoolie_readonly SET default_transaction_read_only = on;
GRANT CONNECT ON DATABASE <db> TO ischoolie_readonly;
GRANT USAGE ON SCHEMA public TO ischoolie_readonly;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO ischoolie_readonly;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO ischoolie_readonly;
-- Keep raw file bytes out of casual browsing (sizes and keys stay visible).
REVOKE SELECT ON "StoredObject" FROM ischoolie_readonly;
GRANT SELECT (key, size, "createdAt") ON "StoredObject" TO ischoolie_readonly;
```

No password hashes or session tokens are in this database any more (WorkOS holds them). It
still holds personal data (emails in `AuthIdentity`, messages), so treat the read-only login like
any production credential.

(`ALTER DEFAULT PRIVILEGES` applies to tables the running role creates later; run it as the role
that runs migrations.)

pgAdmin → **Register → Server**: *Connection*: host = the **direct** (non-pooled) host, port
5432, maintenance database = `<db>`, username `ischoolie_readonly`, don't save the password (or
keep it in the OS keychain). *Parameters*: SSL mode **require** (or `verify-full` with the
provider's CA). Store the password in a password manager, never in the repo.

## 11. What was verified (locally) and what wasn't

Verified on this machine (see `docs/TEST_RESULTS.md`), with sign-in going to a local WorkOS
stand-in (`web/scripts/fake-workos.mjs`) through the real WorkOS SDKs:

- `npm run migrate:rehearse`: a Supabase-shaped source (today's schema, `auth.users` with bcrypt
  passwords, Google/GitHub identities, 9 kinds of accounts, a LIVE network with posts, a photo, a
  6 MB video, follows, cheers, DMs, and one file only in "Supabase Storage") → `plan` (no
  blockers) → `copy-data` (48 tables, counts match, all foreign keys re-validated) →
  `import-auth` (4 WorkOS users, 3 keeping their Supabase passwords; 3 links relabelled; 5
  skipped with reasons) → `import-media` (the Storage-only file copied) → `verify` ("Everything
  matches", per-profile ownership identical) → `import-auth` again (idempotent) → `verify` again.
- Browser tests against the migrated database (:3002): sign-in with the old Supabase password,
  same profile and content, photos/video/Storage photo open through `/api/media`, DM intact,
  posting and uploading afterwards; GitHub-only and Google logins land in the same profiles;
  the unverified account confirms an emailed code first; deleted/banned/duplicate accounts can't
  sign in; old Supabase cookie cleared.
- Browser tests on the local live server (:3001): sign-up → emailed code → onboarding → a 5 MB
  GIF through the composer (parted upload, byte-identical download, 4 MB ranges) → DM → log
  out/in → password change from Settings (old password refused); duplicate sign-up refused;
  access-token expiry with parallel requests; guest restrictions; forged callbacks.

Not verified (needs your WorkOS keys, real third parties or production): sign-in through real
WorkOS (hosted pages, its emails, bcrypt import acceptance on its side), real Google/GitHub
consent, Vercel's own request/response limits, and anything against the real Supabase project or
a hosted target database.
