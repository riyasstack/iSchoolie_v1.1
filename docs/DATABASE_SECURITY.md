# How the database protects data

*Phase 2 of the migration (see [MIGRATION_PLAN.md](MIGRATION_PLAN.md)). This applies to the new
server's database (`api/`). The old website's database (Neon) is not changed by any of this; at
cutover its data is copied into a database built this way.*

The API checks permissions in its code on every request. The database checks them a second time,
by itself, so a bug in the API's code can't show one school's students to another school, or one
person's messages to someone else.

## The five roles

| Role | Who uses it | What it can do |
|---|---|---|
| `ischoolie_app` | The API, on every request | Read and write rows, only those the rules below allow. Can't create, change or drop tables. Every query stops after 5 seconds. |
| `ischoolie_owner` | Migrations only (`pnpm --filter @ischoolie/api db:migrate`) | Owns the tables. Even it sees no rows (the rules are *forced* on the owner too). |
| `ischoolie_rls` | Nobody logs in as it | Owns the small lookup functions the rules call ("is this person staff here?"). |
| `ischoolie_demo_seed` | Demo mode only | Fills, resets and deletes the fictional demo workspaces, so it gets past the rules below. It can connect to the demo database (`ischoolie_demo`) and nothing else: the real database never lets it in. |
| `postgres` | Emergencies, restores, test setup | Everything. Never given to an app. |

The API refuses to start if it is connected as anything stronger than `ischoolie_app`.

## Who the database thinks is asking

Every request runs inside one transaction that first records who is asking
(`api/src/db/tx.ts`, `withActor`):

- the workspace (the live network)
- the signed-in person, or nobody for a visitor

These settings end with the transaction. A query made outside `withActor` sees nothing at all.

A few things happen before someone is known or connected. Each one opens exactly one door:

- **Signing in:** the server shows the identity row of the WorkOS account it has just verified.
- **Sessions (web and app):** the server shows the session whose token (or one-time app code)
  was sent, and creates sessions only for the WorkOS account it has just verified.
- **A consent code:** a parent or guardian typing a young person's code sees that one request.
- **A guardian's invitation code:** the server shows that one invitation and its student.
- **A student's enrollment code:** used up by one database function, `rls.use_enrollment_code`.
  It clears the code and returns only which record and class it was for. The student never reads
  the record; staff confirm the claim first.
- **Who to notify:** a guardian accepting a code, a student claiming a seat or an applicant
  submitting must alert the right reviewers without reading the staff list. Database functions
  return their user IDs only.

## The rules, in plain words

**Campus network**
- Profiles, posts, likes, follows and public lists are visible to everyone in the workspace.
- You change only your own things.
- Private to you: bookmarks, drafts, scheduled posts, mutes, muted words, searches,
  notifications, reports you filed, and private lists.
- Blocks are visible only to the two people involved.
- Messages, the people in a conversation, and message photos are visible only to people still in
  that conversation.
- Nobody writes into another workspace.

**Institutions** (the same rules as the old website's `access.ts`, now enforced by the database)
- Verified institutions are public. A suspended one is visible only to its own people, and a
  revoked one only to iSchoolie staff.
- Staff see their institution's members, structure and classes.
- What else staff see and do comes from their roles' permissions. Teachers get theirs only from
  the classes they are assigned to.
- Every change needs the institution to be verified right now, so suspended means read-only.
- Student records are visible to the student, to staff with a student permission, to the
  teachers of the student's current class, and to the student's guardians.
- Guardians see only their own child, while:
  - the link is active,
  - the student is active,
  - the institution is verified,
  - and either the student is under 18, or an adult student has agreed as an adult.

  Within that, they see only the categories granted to them (class and teachers,
  announcements, learning resources).
- Private files (verification evidence, guardian documents, class resources) follow the old
  private-file route's rules exactly.
- Reviewers' internal notes are never visible to applicants.

**Nobody can grant themselves access**
- You can't approve your own staff request, extend your own membership, or move a membership to
  someone else.
- Only owners grant roles that carry institution-wide permissions. People who invite or approve
  members can add only roles without any.
- Only a reviewer at the institution makes a guardian link active, changes what it covers, or
  changes who the guardian is.
- You can't approve your own enrollment claim or institution application.
- Staff change their institution's public profile, never its name, legal name, type or status.
  Those are for iSchoolie staff.
- You can't change the flags iSchoolie sets on your profile (suspended, team badge), or create a
  profile that already has them.

**Accounts** (Phase 3, `api/drizzle/0003_accounts_security.sql`)
- You see only your own sessions and your own date of birth. A session can't be moved to
  another account, and is linked to a profile once, by the person creating it.
- Consent codes are visible to the young person who made them, and to whoever types one.
- Consent history is visible to the young person and to the parent or guardian it names. Only
  someone 18 or older (by their own date of birth) grants it, with a valid code, and never for
  themself; only the person who granted it withdraws it.

**History can't be rewritten.** Audit, consent and verification history can only be added to.
`UPDATE`, `DELETE` and `TRUNCATE` are refused for every role, the superuser included. So an
institution, guardian link or workspace that has history can't be deleted either. One exception:
in the demo database, `ischoolie_demo_seed` deletes expired demo workspaces (fictional data) with
their history. That role can't connect to the real database.

**Added in Phase 4** (`0004_phase4_functions.sql`):
- Undoing a like, repost or follow takes back the notification it caused, through a small
  function that deletes only notifications you caused (`rls.retract_notification`). You still
  can't read other people's notifications.
- You may turn post alerts on or off only for people you follow, and change nothing else about a
  follow.
- Someone becomes your follower only by following you, or by you accepting their request.
- An applicant's "is this institution already on iSchoolie?" check finds suspended institutions
  too, through a function that returns only the name, city and website of at most five exact
  matches (`rls.similar_institutions`). (What a
deletion request under DPDP does with this history is a Phase 8 question for a lawyer.)

## Where to find it

| What | Where |
|---|---|
| The tables (generated from the old app's migrations, then checked) | `api/src/db/schema.ts` |
| Today's tables, exactly as the old app built them | `api/drizzle/0000_baseline.sql` |
| Every rule above | `api/drizzle/0001_row_level_security.sql`, `0003_accounts_security.sql` |
| Who is asking (`withActor`) | `api/src/db/tx.ts` |
| Running migrations (owner role only) | `api/src/db/migrate.ts` |
| Database roles | `docker/postgres/roles.sql`, `docker/postgres/database.sql`, `docker/postgres/demo-database.sql` |

## How it is tested

The tests run against a real PostgreSQL, as the real app role, in a fresh database each time:

- `api/test/rls.test.ts` (715 tests):
  - who sees what, for every institution table and every kind of person: owner, principal,
    registrar, librarian, class teacher, subject teacher, student, guardian with and without
    categories, applicant, iSchoolie reviewer, staff of other institutions, visitors and another
    workspace
  - writes into another institution or workspace, each next to the same write at home, which must
    succeed
  - every guard above
  - append-only history
  - all 18 role templates against every permission
- `api/test/schema-parity.test.ts`: the new migrations build exactly the tables the old ones
  built: columns, types, defaults, constraints, indexes, enums, triggers.
- `api/test/roles.test.ts`: the API's role table matches the website's, and `rls.test.ts`
  checks that the database's matches too.
- `pnpm --filter @ischoolie/api db:check` (in CI): the schema file and the migrations agree.

## What later phases must keep in mind

- **Phase 4:** run every query through `withActor`.
  - New profiles must set `isSeedActor: false`; the database refuses them otherwise, which the old
    app also did.
  - Use `rls.use_enrollment_code` for enrollment codes, and `rls.staff_with_permission`,
    `rls.class_teachers` and `rls.platform_staff` for who to notify.
  - The old applicant-side duplicate check also looked at suspended institutions, which applicants
    can't see now. Do it with a small database function, and keep the reviewer-side check.
  - A class teacher reviewing a claim sees roster matches only within their own class.
  - Relations between tables need writing by hand with both key columns. The generated ones were
    wrong, so they were not kept.
- **Phase 4 (demo), done:** demo mode has its own database (`ischoolie_demo`, the same migrations)
  and its own role. Requests there still run as the app role under these rules; the app role can't
  read demo sessions in either database. `api/test/demo.test.ts` checks the seed role can't
  connect to a real database.
- **Phase 5 (jobs):** background work that acts for many people (cleanup, purges) gets its own
  database role and rules. The job queue and rate-limit tables are open to the app role until
  pg-boss and Valkey replace them.
- **Migrations that change data:** the owner role sees no rows, so a data backfill must run as
  `postgres` and say so in its file.
