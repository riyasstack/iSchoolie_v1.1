# Institution ecosystem

Schools, colleges and other organizations get a verified public page and a private workspace, and people connect to them with the one iSchoolie account they already have.

> The code needs its database migration on every page. Production deployments on Vercel apply migrations before publishing; anywhere else, run `npm run db:migrate` first.

## How it fits together

```mermaid
flowchart LR
  W[WorkOS AuthKit<br/>who you are] --> U[iSchoolie account]
  U --> A[Institution application] -->|iSchoolie reviewer approves| I[Institution<br/>verified badge]
  I --> M[Staff membership] --> R[Role grants<br/>institution-wide]
  M --> T[Teaching assignments<br/>one class each]
  I --> S[Student record] --> E[Class enrollment]
  U -->|claim verified by staff| S
  S --> G[Guardian link<br/>one child, chosen scopes]
  U -->|contact + relationship + consent| G
```

| Part | Where |
|---|---|
| Access rules, audit and notices | `web/src/server/institutions/access.ts` |
| Services and API routes | `web/src/server/institutions/` |
| Roles, permissions, validation | `web/src/lib/institutions.ts` |
| Screens | `web/src/features/institutions/` |
| Tables | end of `web/prisma/schema.prisma`, migration `20261203120000_institutions` |

## Decisions

- **PostgreSQL is the only source of truth for memberships and roles.** WorkOS proves who someone is and nothing more. WorkOS organizations aren't used: a second list of members could disagree with this one, and a cached role claim could outlive a revocation. If workforce SSO is needed later, map an approved institution to one WorkOS organization and treat its memberships as sign-in only.
- **An institution exists only after approval.** Applications are separate rows, so an unapproved applicant has no workspace to get into.
- **Access is worked out from current rows on every request.** Suspending, revoking or expiring anything takes effect on the next request. Private data isn't kept in the browser after leaving a screen.
- **The database enforces the important rules too**: records can't be attached across institutions, an approved enrollment must name how the student was verified, and a guardian link can't become active without an account, confirmed contact, validated relationship and consent. Audit, consent and review history can't be edited.
- **iSchoolie staff access is granted only from the command line**: `npm run platform:grant -- <handle> reviewer|admin|none`. Revoking an institution needs `admin`. In demo mode, switch to the fictional `@ischoolie_team` account.

## Who can do what

Institution-wide permissions come from roles (`ROLE_TEMPLATES`). Teachers have none: they get a class by being assigned to it. Only owners can grant roles that carry institution-wide access, nobody can change their own membership, and one owner always remains. A suspended institution is read-only for staff and paused for students and guardians; a revoked one is closed.

Student data reaches a guardian only for the linked child and the chosen categories. Once a student turns 18, or if no birth date is recorded, the student must agree as well.

## Feature register

| Area | Status |
|---|---|
| Institutions menu, directory, search, filters, public pages | Done |
| Applications, evidence, status, resubmission, duplicate checks, ownership requests | Done |
| Verification center, suspension, reinstatement, revocation | Done |
| Verified badge on the directory, search and the official account's posts | Done |
| Workspace with permission-based navigation and switching | Done |
| Staff invitations, requests, roles, suspension, expiry, removal | Done |
| Academic years, terms, departments, programs, subjects, classes, teacher assignments | Done |
| Roster, import, transfers, enrollment codes, requests and review | Done |
| Student and guardian workspaces, several children, consent | Done |
| Announcements, class resources, alerts, activity log | Done |
| Guardian contact check | Partial: confirmed sign-in email, or staff call back. No text-message codes (no provider) |
| Invitations | Partial: by username, or a code handed over. No email delivery (no provider) |
| Appeals | Partial: correct and resubmit; no separate appeal reviewer |
| Department heads | Partial: they see all classes, not only their department |
| Professional credential checks, public staff directory, public events | Not built |
| Second reviewer or re-sign-in for high-risk decisions | Not built: needs a policy |
| Automatic deletion of old evidence | Not built: needs a retention policy |
| Aadhaar Secure QR | Off, no code. Needs UIDAI, legal and privacy approval. Every check works without it |
| Admissions, attendance, timetable, exams, fees and other modules | Not built and not shown |

The requested "Learning", "Educators" and "Opportunities" menu entries aren't there because those sections don't exist. `/feed` redirects to the existing feed at `/home`.

## Migration and recovery

The migration only adds tables, two columns on `Notification` and two enum values, and changes no existing rows. To undo a release, redeploy the previous version and leave the tables in place. First delete institution notices (`DELETE FROM "Notification" WHERE "type" = 'INSTITUTION'`): the previous version doesn't know that type and may fail to load alerts that contain it. Usernames `institutions`, `workspace` and `feed` are now reserved; an existing account with one of those names would lose its profile address.

## Tests

- `npm test` includes `web/tests/integration/institutions.test.ts`: verification, staff, isolation between institutions, enrollment, guardians and revocation, as separate people.
- `npx playwright test institutions --project=desktop` runs the same journeys in a browser. `SCREENSHOTS=1` refreshes `docs/screenshots/institution-*`.
