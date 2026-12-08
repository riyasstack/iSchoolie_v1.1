# Authentication (WorkOS AuthKit)

iSchoolie has two modes, chosen by `APP_MODE` (independent of `NODE_ENV`):

| Mode | Who you are | Sign-in |
|---|---|---|
| `demo` | An anonymous, isolated sandbox per browser (HMAC-signed `isc_session` cookie → `DemoSession` → private workspace of fictional people). | None. `/signin` and `/signup` explain that no account is needed. |
| `live` | One shared network (the single `LIVE` workspace). Visitors are **guests** (read-only) until they sign up. | [WorkOS AuthKit](https://workos.com/docs/authkit) hosted pages: email + password (with an emailed verification code), Google, GitHub, forgot password, sign out. |

An unset or unknown `APP_MODE` is a configuration error. Live mode never falls back to demo
mode. Moving the existing Supabase-era accounts into WorkOS is covered in
[docs/MIGRATION_RUNBOOK.md](MIGRATION_RUNBOOK.md).

WorkOS holds the accounts: password hashes, verified emails, Google/GitHub links and sessions.
The app's PostgreSQL holds profiles and everything people post, linked to the WorkOS user id.
Passwords are typed on WorkOS's pages and never reach the app server.

## What's built

| Piece | Where |
|---|---|
| AuthKit on every live request (pages **and** API): verifies the session, refreshes it before it expires, hands it to `withAuth()`; `/signin` and `/signup` start the hosted sign-in; private pages → `/signin?next=…`; leftover Supabase cookies cleared | `web/src/proxy.ts` (`@workos-inc/authkit-nextjs`) |
| Callback: PKCE + sealed `state` check, code exchange, session cookie, return to where sign-in started; failures → `/signin?error=<code>` | `/auth/callback` — `web/src/app/(auth)/auth/callback/route.ts` (`handleAuth`) |
| Session → viewer (`guest` / `onboarding` / `member`) | `web/src/server/auth/workos.ts` (`signedInAccount`) → `web/src/server/auth/context.ts` → `web/src/server/auth/auth.ts` |
| Account ↔ profile link | `AuthIdentity` (`provider` = `"workos"`, `subject` = WorkOS user id, `userId` unique) |
| Sign out | `POST /auth/signout` (same-origin): clears the cookie, then the browser visits WorkOS's logout URL (ends the WorkOS session) and comes back to the site's origin (a registered sign-out redirect) |
| Change or set a password | Settings → Your account → *Change password* → `POST /auth/password`: if the last sign-in was more than 10 minutes ago, AuthKit asks to sign in again (OIDC `max_age`); then WorkOS's hosted reset page for that account. A reset ends every session. |
| Pages | `/signin`, `/signup` (only render problems — the proxy goes straight to AuthKit), `/onboarding`; `/auth/forgot` and `/auth/reset` lead to AuthKit |
| API gating for guests | `web/src/server/api/http.ts` (`assertViewerAllowed`) + `GUEST_READ_ROUTES` in `web/src/server/api/routes.ts` |
| Local WorkOS stand-in (tests, rehearsal, development without keys) | `web/scripts/fake-workos.mjs` |

### Flow

1. **Guest** (no session): reads the public timeline, post pages, profiles, followers/following,
   lists, topics, moments, Explore and Search. Protected accounts stay hidden as for any
   non-follower. Any action opens the **sign-up prompt**; account pages (`/messages`,
   `/notifications`, `/i/bookmarks`, `/settings`, `/compose`, create/edit pages, `/onboarding`)
   redirect to `/signin?next=…`.
2. **Sign up / log in**: *Log in* and *Sign up* go to `/signin` / `/signup`, which the proxy
   sends to AuthKit's sign-in or sign-up screen. There: email + password (WorkOS emails a code to
   confirm a new address), *Continue with Google / GitHub*, *Forgot password?*. AuthKit returns
   through `/auth/callback` to the page that started, which forwards to `next`.
3. **Onboarding**: a signed-in account without a profile picks a name and an available
   `@username` (suggested from the WorkOS name/email). This creates `User` + `Preferences` +
   `AuthIdentity` in the LIVE workspace, once per account. Unverified emails can't onboard.
4. **Member**: full access. Demo-only controls (identity switcher, workspace reset) are hidden and
   refused by the API.
5. **Log out**: account menu → *Log out @handle*, or Settings → Your account.
6. **Forgot password**: *Forgot password?* on AuthKit's sign-in page (WorkOS sends the email).
   Signed in, *Change password* in Settings does the same without the email (see above).

### Server-side enforcement (doesn't rely on the UI)

- Every live request passes through AuthKit in the proxy. The access token (a short-lived JWT)
  is verified against WorkOS's signing keys; shortly before it expires it is refreshed with the
  rotating refresh token (WorkOS accepts a replay within 30 seconds, so parallel requests don't
  sign anyone out) and the new cookie goes back with the response. The session reaches pages
  and API routes in internal request headers that the proxy always overwrites — a client can't
  inject them. If WorkOS can't be reached, requests carry on signed out.
- The router refuses everything not in `GUEST_READ_ROUTES` for guests (`401 SIGN_UP_REQUIRED`)
  and, for signed-in-but-not-onboarded viewers, everything except `/onboarding*` and guest reads
  (`403 ONBOARDING_REQUIRED`). Every guest-allowed route is a `GET`; this is asserted in tests.
- Guest reads have no side effects: no view events, no recent-search rows, no preference rows.
- Post-auth redirects (`next=`) accept same-site relative paths only (`safeNext`); AuthKit only
  returns to paths on the callback's own origin.
- CSRF: the app API keeps its same-origin `Origin` + `x-ischoolie-csrf` check; sign-in uses PKCE
  and an encrypted `state` that must match a per-flow HttpOnly verifier cookie
  (`wos-auth-verifier-…`); sign-out and password changes are POST with an origin check.
- Session cookie `wos-session`: encrypted with `WORKOS_COOKIE_PASSWORD`, HttpOnly, SameSite=Lax,
  Secure over HTTPS. Token lifetime, inactivity timeout and maximum session length are set in the
  WorkOS dashboard (Applications → Sessions).
- Takeover protections: WorkOS confirms new email addresses (keep *Email verification* on);
  onboarding also refuses unverified emails; Google/GitHub sign-ins join an existing account only
  through a verified email (WorkOS identity linking); changing a password needs a sign-in within
  the last 10 minutes; a reset ends every session; the Supabase import only joins an existing
  WorkOS user when both sides had verified the email.

## Configuration

### Environment

```bash
APP_MODE=live
WORKOS_CLIENT_ID=client_…                         # WorkOS dashboard → API keys
WORKOS_API_KEY=sk_test_… (staging) / sk_live_…    # server only: password changes, account import
WORKOS_COOKIE_PASSWORD=<32+ random characters>    # encrypts the session cookie
NEXT_PUBLIC_WORKOS_REDIRECT_URI=https://your-domain/auth/callback
# Optional: WORKOS_COOKIE_NAME (default wos-session), WORKOS_COOKIE_DOMAIN, WORKOS_COOKIE_MAX_AGE
```

Generate the cookie password with
`node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`. Changing it signs
everyone out. Startup logs name anything missing (never values); without the first three
WorkOS values sign-in is unavailable and private requests are refused.

### WorkOS dashboard

WorkOS has a **Staging** environment (local development, previews) and a **Production**
environment (the live site), each with its own client ID and API key. In each one:

1. **Redirects** (Applications → your application):
   - Redirect URI: `https://<your-domain>/auth/callback` (Staging: `http://localhost:3001/auth/callback`)
   - Sign-in endpoint (initiate login URI): `https://<your-domain>/signin`
   - Sign-out redirect: `https://<your-domain>` — the site's origin, exactly (Staging: `http://localhost:3001`); the app asks WorkOS to return there after logout
2. **Authentication**: Email + Password on, **Email verification** on; Google and GitHub under
   OAuth providers. Staging can use WorkOS's shared development credentials; Production needs
   your own Google and GitHub OAuth apps, using the redirect URI the dashboard shows for each.
3. **Sessions**: access token duration (keep it short, a few minutes), inactivity timeout,
   maximum session length.
4. **Branding** (optional): logo and colours on the hosted pages.

### Local development

`npm run dev:live` serves live mode on :3001. With `WORKOS_CLIENT_ID` etc. in `.env` it uses
your WorkOS Staging environment. Without them — or with `node scripts/dev-live.mjs
--fake-workos` — sign-in goes to a local stand-in on :4455 (`web/scripts/fake-workos.mjs`): any email
and password work, verification codes are listed at `http://127.0.0.1:4455/__fake/emails`, and
nothing is sent to WorkOS. The stand-in implements only what this app uses; it is not WorkOS.

### The live network

```bash
npm run live:bootstrap              # creates the LIVE workspace if missing
npm run live:bootstrap -- --sample  # optional: adds the fictional starter network once
```

## Data boundaries

- Demo workspaces are never converted into real accounts; a visitor who signs up starts fresh in
  the LIVE workspace.
- WorkOS: accounts, password hashes, OAuth links, sessions. The app's PostgreSQL: profiles,
  content, uploads, and `AuthIdentity` (WorkOS user id + a copy of the email).
- Deleting a profile (`User` row) removes its `AuthIdentity` link; the WorkOS user remains (delete
  it in the WorkOS dashboard if the person wants their account gone) and would be offered
  onboarding again.

## Tests

- `web/tests/integration/auth-live.test.ts` — account → viewer mapping, onboarding rules (one profile
  per account, verified email required, taken/reserved/malformed handles), Supabase-era links not
  honoured until relabelled, guest reads through the real dispatcher, guest writes/private reads
  refused with nothing written, onboarding-only access, members without demo controls.
- `web/tests/unit/auth-paths.test.ts` (`safeNext`, private pages) and `web/tests/unit/recent-auth.test.ts`.
- `web/tests/e2e/live-guest.spec.ts` + `web/tests/e2e/live-auth.spec.ts` (project `live`: :3001 with the
  WorkOS stand-in on :4455, through the real WorkOS SDKs) — guest browsing and prompts; private
  page → AuthKit sign-up → email code → onboarding → back to the page → 5 MB GIF post → DM →
  log out/in → password change (old password refused); duplicate sign-up refused and Google with
  the same email lands in the same profile; access-token expiry with parallel requests; forged
  and cancelled callbacks; injected session headers ignored.
- `web/tests/e2e/migration-rehearsal.spec.ts` (project `rehearsal`) — imported accounts sign in to the
  migrated database (see the runbook).

Not covered by automated tests (needs your WorkOS keys and real third-party accounts): a round
trip through real WorkOS, real Google/GitHub consent screens, and WorkOS-sent emails.
