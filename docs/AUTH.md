# Sign-in, sessions, ages and consent (new API, Phase 3)

How the new server (`api/`) signs people in and decides what they may do. The old website keeps
its own sign-in (see [AUTH_INTEGRATION.md](AUTH_INTEGRATION.md)) until cutover.

## Who proves what

- **WorkOS AuthKit** checks who someone is (email code, password, Google, and so on). That is all
  it does: profiles, memberships and roles live only in our database.
- **Our server** then gives that person its own session. Only a hash of the session token is
  stored, so a copy of the database can't be used to sign in as anyone.

## Signing in

**On the web**

1. The web app sends the browser to `GET /v1/auth/login?next=/somewhere`.
2. The server remembers the sign-in for 10 minutes, sets a short-lived cookie tying it to this
   browser, and sends the browser to WorkOS (with PKCE, so a stolen code is useless).
3. WorkOS sends the browser back to `GET /v1/auth/callback`. The server checks the cookie matches,
   uses the sign-in once, asks WorkOS who it is, and sets the session cookie.
4. The browser lands back on the web app at `next` (always a page of the web app, never another site).

The session cookie is `HttpOnly` (page scripts can't read it), `Secure` (https only),
`SameSite=Strict` (never sent by another site) and `__Host-` (only this exact host).

**In the app**

1. The app makes a secret (a PKCE verifier) and opens `GET /v1/auth/app` in the system browser
   with the secret's fingerprint, its own state, and its return address.
2. Same as the web, until WorkOS sends the browser back.
3. The server sends the browser to the app's return address with a one-time code. Return
   addresses must exactly match `APP_REDIRECT_URIS`.
4. The app sends the code and its secret to `POST /v1/auth/app/token` and gets its session token,
   which it keeps in the phone's secure storage. The code works once, for 5 minutes, and only
   with the secret: another app that catches the code can't use it.

## How long sessions last

| | Ends after |
|---|---|
| Web | 7 days unused, and always 30 days after signing in |
| App | 60 days unused |

A session also ends:
- when you sign out (`POST /v1/auth/logout`, which also gives the WorkOS sign-out page)
- when WorkOS ends its session: signing out elsewhere, or a password reset (checked every 5 minutes)
- when iSchoolie suspends the profile: every session of it ends, and signing in is refused

## Stages

Every request is checked on the server. `GET /v1/session` says which stage you're at:

| Stage | Who | What they can do |
|---|---|---|
| `guest` | not signed in | read public things (later phases) |
| `onboarding` | signed in, no profile yet | create a profile |
| `needs_age` | a profile from before age checks | enter a date of birth |
| `under_minimum_age` | under 13 | only sign out |
| `locked` | 13 to 17, no consent yet | ask a parent or guardian for consent |
| `member` | everyone else | everything their roles allow |

## Creating a profile

`POST /v1/onboarding` needs a confirmed email address, a username (4-15 letters, numbers or
underscores, not reserved, not taken; the same rules as the app, from `shared/`), a name, and a
date of birth. **Under 13 is refused and nothing is stored.**

People who made a profile before Phase 3 enter their date of birth once (`POST /v1/account/age`).
If that date says they're under 13, it **is** stored, so the account stays closed instead of the
date being tried again. Dates of birth are private: only the person themself can read theirs.

## Parent or guardian consent (13 to 17)

1. The young person gets a code: `POST /v1/consent/code`. It looks like `ABCD-EFGH-JKMN`, works
   once, for 7 days. Making a new one cancels the old one.
2. They give it to their parent or guardian, who signs in with their **own** adult account and
   enters it: `POST /v1/consent/accept` with the code and "parent" or "guardian".
3. The young person's account unlocks at once.
4. The parent or guardian can withdraw consent (`POST /v1/consent/withdraw`); the account locks again.

Consent records are never changed or deleted: each grant and withdrawal is a new record, and the
latest one counts. The database itself checks that only an adult with a valid code can grant,
and only the person who granted can withdraw.

> **For legal review:** "adult" here means the guardian's own declared date of birth says 18 or
> older. Nothing checks the relationship or the date. This is the same level of checking as the
> old app's guardian links. A lawyer should confirm this is enough under India's DPDP Act
> (verifiable parental consent) before launch, and whether the consent wording (version
> `2026-12`) needs changing.

## Limits against guessing and flooding

| What | Limit |
|---|---|
| Starting a sign-in, finishing one, swapping an app code | 30 per 10 minutes per network address |
| Creating a profile | 20 per hour per account |
| Making consent codes | 5 per hour per young person |
| Entering consent codes | 10 per hour per parent or guardian |

The network address is the connection's own address. Headers that claim another address are
ignored, except `CF-Connecting-IP` when `TRUST_CLOUDFLARE=true` (only set that on a server that
Cloudflare alone can reach).

## Where it is

- `api/src/auth/`: the routes, sessions, stages (`viewer.ts`), WorkOS, cookies, rate limits
- `api/src/accounts/`: onboarding, dates of birth, consent
- `api/drizzle/0002_*`, `0003_*`: the tables and their row-level security
- `api/test/auth.test.ts`: tests for every route
