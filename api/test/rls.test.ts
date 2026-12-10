/**
 * Row-level security, tested against a real PostgreSQL built by the migrations, as the real
 * restricted app role. Needs TEST_SUPERUSER_DATABASE_URL, TEST_OWNER_DATABASE_URL and
 * TEST_DATABASE_URL (CI sets them; see api/README.md). Each test gets a scratch database.
 *
 *   1. coverage: every table forced, every table has policies, the role table matches the app's
 *   2. no context, no rows; settings never outlive their transaction
 *   3. who sees what: every institution-scoped table x every kind of person
 *   4. writes across institutions and workspaces are refused (with a control that succeeds)
 *   5. guards: no self-approval, no moving rows, identity and flags only for iSchoolie staff
 *   6. append-only history
 *   7. every role template x every permission
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import * as schema from "../src/db/schema";
import { createDb, type Db } from "../src/db/client";
import { withActor, type Lookups } from "../src/db/tx";
import { runMigrations } from "../src/db/migrate";
import { PERMISSIONS, ROLE_KEYS, ROLE_TEMPLATES, type Permission } from "../src/institutions/roles";
import { createScratchDatabase, dropScratchDatabase, onDatabase } from "./support/databases";
import { ACTORS, CLAIM_CODE_HASH, GUARDIAN_CODE_HASH, WS, WS2, roleUser, seedRlsFixtures, type ActorName } from "./support/rls-fixtures";

const SUPER = process.env.TEST_SUPERUSER_DATABASE_URL;
const OWNER = process.env.TEST_OWNER_DATABASE_URL;
const APP = process.env.TEST_DATABASE_URL;

type Who = ActorName | { userId: string };
const ctxOf = (w: Who) =>
  typeof w === "object" ? { workspaceId: WS, userId: w.userId }
  : w === "guest" ? { workspaceId: WS, userId: null }
  : w === "other_ws" ? { workspaceId: WS2, userId: "u_other" }
  : { workspaceId: WS, userId: ACTORS[w] };

let dbName = "";
let superPool: Pool;
let appPool: Pool;
let app: Db;

class Rollback extends Error {
  constructor(readonly result: string) {
    super("rollback");
  }
}
const errorCode = (e: unknown) => {
  const err = e as { code?: string; cause?: { code?: string } };
  return err?.cause?.code ?? err?.code ?? String(e);
};

/** Ids of the rows `who` can see in `table`. */
async function visible(who: Who, table: string, opts: { col?: string; where?: string; lookups?: Lookups } = {}): Promise<string[]> {
  const q = `SELECT "${opts.col ?? "id"}"::text AS id FROM public."${table}"${opts.where ? ` WHERE ${opts.where}` : ""} ORDER BY 1`;
  const r = await withActor(app, ctxOf(who), (tx) => tx.execute(sql.raw(q)), opts.lookups);
  return (r.rows as { id: string }[]).map((x) => x.id);
}

/** Runs statements as `who` in one transaction, always rolled back: "ok", "0 rows" or the SQLSTATE. */
async function tryAs(who: Who, statements: string | string[], lookups?: Lookups): Promise<string> {
  try {
    await withActor(app, ctxOf(who), async (tx) => {
      let affected = 0;
      for (const s of Array.isArray(statements) ? statements : [statements]) affected = (await tx.execute(sql.raw(s))).rowCount ?? 0;
      throw new Rollback(affected === 0 ? "0 rows" : "ok");
    }, lookups);
  } catch (e) {
    if (e instanceof Rollback) return e.result;
    return errorCode(e);
  }
  throw new Error("unreachable");
}

/** As the superuser (not subject to policies; still subject to triggers), rolled back. */
async function trySuper(statements: string | string[]): Promise<string> {
  const c = await superPool.connect();
  try {
    await c.query("BEGIN");
    for (const s of Array.isArray(statements) ? statements : [statements]) await c.query(s);
    return "ok";
  } catch (e) {
    return errorCode(e);
  } finally {
    await c.query("ROLLBACK");
    c.release();
  }
}

describe.skipIf(!SUPER || !OWNER || !APP)("row-level security", () => {
  beforeAll(async () => {
    dbName = await createScratchDatabase(SUPER!, "rls");
    await runMigrations(onDatabase(OWNER!, dbName), "ischoolie_owner");
    superPool = new Pool({ connectionString: onDatabase(SUPER!, dbName), max: 2 });
    await seedRlsFixtures(drizzle({ client: superPool, schema }));
    appPool = new Pool({ connectionString: onDatabase(APP!, dbName), max: 4 });
    app = createDb(appPool);
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await superPool?.end();
    if (dbName) await dropScratchDatabase(SUPER!, dbName);
  });

  // ------------------------------------------------------------------ 1. coverage
  describe("coverage", () => {
    it("forces row-level security on every table", async () => {
      const { rows } = await superPool.query(
        `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relkind = 'r' AND NOT (c.relrowsecurity AND c.relforcerowsecurity)`,
      );
      expect(rows).toEqual([]);
    });

    it("gives every table policies for the app role, except demo sessions (no access at all)", async () => {
      const { rows } = await superPool.query(
        `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relkind = 'r'
            AND NOT EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = c.relname AND 'ischoolie_app' = ANY (p.roles))
          ORDER BY 1`,
      );
      expect(rows.map((r) => r.relname)).toEqual(["DemoSession"]);
    });

    it("knows the same permissions per role as the app (rls.role_permissions)", async () => {
      for (const role of [...ROLE_KEYS, "NOT_A_ROLE"]) {
        const { rows } = await superPool.query("SELECT rls.role_permissions($1) AS p", [role]);
        const expected = role in ROLE_TEMPLATES ? [...ROLE_TEMPLATES[role as keyof typeof ROLE_TEMPLATES].permissions] : [];
        expect([...rows[0].p].sort(), role).toEqual(expected.sort());
      }
    });
  });

  // ------------------------------------------------------------------ 2. context
  describe("request context", () => {
    it("shows nothing to a query made outside withActor", async () => {
      for (const table of ["Institution", "User", "Post", "StudentRecord", "Message"]) {
        const { rows } = await appPool.query(`SELECT count(*)::int AS n FROM public."${table}"`);
        expect(rows[0].n, table).toBe(0);
      }
    });

    it("forgets the person when the transaction ends (pooled connections stay clean)", async () => {
      const one = new Pool({ connectionString: onDatabase(APP!, dbName), max: 1 });
      try {
        const db = createDb(one);
        await withActor(db, ctxOf("owner_a"), async () => undefined, { guardianCodeHash: GUARDIAN_CODE_HASH });
        const { rows } = await one.query("SELECT current_setting('app.user_id', true) AS u, current_setting('app.guardian_code_hash', true) AS c");
        expect(rows[0].u ?? "").toBe("");
        expect(rows[0].c ?? "").toBe("");
      } finally {
        await one.end();
      }
    });

    it("lets a visitor who isn't signed in read only public things", async () => {
      expect(await visible("guest", "Institution", { where: `id <> 'inst_r'` })).toEqual(["inst_a", "inst_b"]);
      expect(await visible("guest", "Post")).toEqual(["p_a"]);
      expect(await visible("guest", "StudentRecord")).toEqual([]);
      expect(await visible("guest", "Bookmark", { col: "postId" })).toEqual([]);
    });
  });

  // ------------------------------------------------------------------ 3. who sees what
  const PEOPLE: ActorName[] = [
    "owner_a", "principal_a", "registrar_a", "librarian_a", "teacher_a1", "teacher_a2", "student_a1", "guardian_a1", "guardian_noscope",
    "requester", "owner_b", "student_b1", "owner_s", "outsider", "reviewer", "applicant", "guest", "other_ws",
  ];
  const A_STAFF: ActorName[] = ["owner_a", "principal_a", "registrar_a", "librarian_a", "teacher_a1", "teacher_a2"];
  const A_LEADERS: ActorName[] = ["owner_a", "principal_a", "registrar_a"];
  const each = (who: ActorName[], ids: string[]) => Object.fromEntries(who.map((w) => [w, ids])) as Partial<Record<ActorName, string[]>>;
  const notR = `"institutionId" <> 'inst_r'`;

  const MATRIX: Array<{ table: string; col?: string; where?: string; base?: string[]; see: Partial<Record<ActorName, string[]>> }> = [
    { table: "Institution", where: `id <> 'inst_r'`, base: ["inst_a", "inst_b"],
      see: { owner_s: ["inst_a", "inst_b", "inst_s"], reviewer: ["inst_a", "inst_b", "inst_s"], other_ws: ["inst_x"] } },
    { table: "InstitutionMembership", where: notR,
      see: { ...each(A_STAFF, ["m_librarian_a", "m_owner_a", "m_principal_a", "m_registrar_a", "m_req_a", "m_teacher_a1", "m_teacher_a2"]),
        student_a1: ["m_teacher_a1"], guardian_a1: ["m_teacher_a1"], requester: ["m_req_a"], owner_b: ["m_owner_b"], owner_s: ["m_owner_s"],
        reviewer: ["m_librarian_a", "m_owner_a", "m_owner_b", "m_owner_s", "m_principal_a", "m_registrar_a", "m_req_a", "m_teacher_a1", "m_teacher_a2"],
        other_ws: ["m_other"] } },
    { table: "InstitutionRoleGrant", col: "membershipId", where: notR,
      see: { ...each(A_STAFF, ["m_librarian_a", "m_owner_a", "m_principal_a", "m_registrar_a", "m_teacher_a1", "m_teacher_a2"]),
        owner_b: ["m_owner_b"], owner_s: ["m_owner_s"],
        reviewer: ["m_librarian_a", "m_owner_a", "m_owner_b", "m_owner_s", "m_principal_a", "m_registrar_a", "m_teacher_a1", "m_teacher_a2"],
        other_ws: ["m_other"] } },
    // y_a is beside A's open classes (A takes enrollment requests), so everyone in the workspace sees it.
    { table: "AcademicYear", where: notR, base: ["y_a"],
      see: { owner_b: ["y_a", "y_b"], student_b1: ["y_a", "y_b"], owner_s: ["y_a", "y_s"], other_ws: [] } },
    { table: "Department", where: notR, see: each([...A_STAFF, "student_a1", "guardian_a1", "guardian_noscope"], ["dept_a"]) },
    { table: "Subject", where: notR,
      see: { ...each([...A_STAFF, "student_a1", "guardian_a1", "guardian_noscope"], ["subj_a"]), owner_b: ["subj_b"], student_b1: ["subj_b"] } },
    { table: "ClassSection", where: notR, base: ["c_a1", "c_a2"],
      see: { ...each(A_STAFF, ["c_a1", "c_a2", "c_a_draft"]), owner_b: ["c_a1", "c_a2", "c_b1"], student_b1: ["c_a1", "c_a2", "c_b1"],
        owner_s: ["c_a1", "c_a2", "c_s1"], other_ws: [] } },
    { table: "TeacherAssignment", where: notR, see: { ...each(A_STAFF, ["ta_a1", "ta_a2"]), student_a1: ["ta_a1"], guardian_a1: ["ta_a1"] } },
    { table: "StudentRecord", where: notR,
      see: { ...each(A_LEADERS, ["s_a1", "s_a2", "s_adult"]), teacher_a1: ["s_a1", "s_adult"], teacher_a2: ["s_a2"],
        student_a1: ["s_a1"], guardian_a1: ["s_a1"], guardian_noscope: ["s_a1"], owner_b: ["s_b1"], student_b1: ["s_b1"] } },
    { table: "StudentEnrollment", where: notR,
      see: { ...each(A_LEADERS, ["e_a1", "e_a2", "e_adult"]), teacher_a1: ["e_a1", "e_adult"], teacher_a2: ["e_a2"],
        student_a1: ["e_a1"], guardian_a1: ["e_a1"], guardian_noscope: ["e_a1"], owner_b: ["e_b1"], student_b1: ["e_b1"] } },
    { table: "EnrollmentClaim", where: notR,
      see: { ...each(A_LEADERS, ["cl_a1"]), teacher_a1: ["cl_a1"], requester: ["cl_a1", "cl_b1"], owner_b: ["cl_b1"] } },
    { table: "GuardianLink", where: notR,
      see: { ...each(A_LEADERS, ["g_a1", "g_adult", "g_invite", "g_noscope"]), student_a1: ["g_a1", "g_noscope"],
        guardian_a1: ["g_a1", "g_adult"], guardian_noscope: ["g_noscope"] } },
    { table: "ConsentEvent", see: { ...each(A_LEADERS, ["ce_a1"]), guardian_a1: ["ce_a1"], student_a1: ["ce_a1"] } },
    { table: "InstitutionAnnouncement", where: notR, base: ["an_a_pub"],
      see: { ...each(A_STAFF, ["an_a_c1", "an_a_c2", "an_a_members", "an_a_pub", "an_a_staff"]),
        student_a1: ["an_a_c1", "an_a_members", "an_a_pub"], guardian_a1: ["an_a_c1", "an_a_members", "an_a_pub"],
        owner_b: ["an_a_pub", "an_b_staff"], owner_s: ["an_a_pub", "an_s_pub"], reviewer: ["an_a_pub", "an_s_pub"], other_ws: [] } },
    { table: "ClassResource", where: notR,
      see: { ...each(A_LEADERS, ["r_a1", "r_a2"]), teacher_a1: ["r_a1"], teacher_a2: ["r_a2"], student_a1: ["r_a1"], guardian_a1: ["r_a1"],
        owner_b: ["r_b1"], student_b1: ["r_b1"] } },
    { table: "PrivateFile",
      see: { applicant: ["pf_evidence"], reviewer: ["pf_evidence"], ...each(A_LEADERS, ["pf_guardian", "pf_r_a1"]), teacher_a1: ["pf_r_a1"],
        student_a1: ["pf_r_a1"], guardian_a1: ["pf_guardian", "pf_r_a1"], owner_b: ["pf_r_b1"], student_b1: ["pf_r_b1"] } },
    { table: "AuditEvent", where: `"institutionId" IS DISTINCT FROM 'inst_r'`,
      see: { owner_a: ["au_a"], principal_a: ["au_a"], owner_b: ["au_b"], reviewer: ["au_platform"] } },
    { table: "VerificationEvent", see: { reviewer: ["ve_int", "ve_pub"], applicant: ["ve_pub"] } },
    { table: "InstitutionApplication", see: { reviewer: ["app_1"], applicant: ["app_1"] } },
    { table: "PlatformGrant", col: "userId", see: { reviewer: [ACTORS.reviewer] } },
  ];

  describe.each(MATRIX)("who sees $table", ({ table, col, where, base, see }) => {
    it.each(PEOPLE)("%s", async (who) => {
      const expected = see[who] ?? (who === "other_ws" ? [] : (base ?? []));
      expect(await visible(who, table, { col, where })).toEqual([...expected].sort());
    });
  });

  describe("lookups before someone is connected", () => {
    it("an enrollment code is used up once, revealing only which record and class it was for", async () => {
      const use = (who: Who, inst: string, code: string) =>
        withActor(app, ctxOf(who), async (tx) => (await tx.execute(sql`SELECT * FROM rls.use_enrollment_code(${inst}, ${code})`)).rows);
      expect(await use("guest", "inst_a", CLAIM_CODE_HASH), "not signed in").toEqual([]);
      expect(await use("outsider", "inst_b", CLAIM_CODE_HASH), "another institution").toEqual([]);
      expect(await use("outsider", "inst_a", "wrong")).toEqual([]);
      const once = await use("outsider", "inst_a", CLAIM_CODE_HASH);
      try {
        expect(once).toEqual([{ studentId: "s_a2", classId: "c_a2" }]);
        expect(await use("outsider", "inst_a", CLAIM_CODE_HASH), "used up").toEqual([]);
        expect(await visible("outsider", "StudentRecord"), "still can't read it").toEqual([]);
      } finally {
        await superPool.query(`UPDATE "StudentRecord" SET "claimCodeHash" = $1, "claimCodeExpiresAt" = '2099-01-01' WHERE id = 's_a2'`, [CLAIM_CODE_HASH]);
      }
    });

    it("a valid guardian invitation code shows only that invitation and its student", async () => {
      expect(await visible("outsider", "GuardianLink", { lookups: { guardianCodeHash: GUARDIAN_CODE_HASH } })).toEqual(["g_invite"]);
      expect(await visible("outsider", "StudentRecord", { lookups: { guardianCodeHash: GUARDIAN_CODE_HASH } })).toEqual(["s_a2"]);
      expect(await visible("outsider", "GuardianLink", { lookups: { guardianCodeHash: "wrong" } })).toEqual([]);
    });

    it("anyone signed in can find who to notify, as user ids only; visitors can't", async () => {
      const ids = async (who: Who, q: string) =>
        (await withActor(app, ctxOf(who), (tx) => tx.execute(sql.raw(q)))).rows.map((r) => Object.values(r)[0]).sort();
      expect(await ids("outsider", `SELECT rls.staff_with_permission('inst_a', 'institution.guardians.review')`)).toEqual([ACTORS.owner_a, ACTORS.principal_a, ACTORS.registrar_a].sort());
      expect(await ids("outsider", `SELECT rls.class_teachers('c_a1')`)).toEqual([ACTORS.teacher_a1]);
      expect(await ids("outsider", `SELECT rls.platform_staff()`)).toEqual([ACTORS.reviewer]);
      expect(await ids("guest", `SELECT rls.staff_with_permission('inst_a', 'institution.guardians.review')`)).toEqual([]);
    });
  });

  describe("campus network", () => {
    it("keeps workspaces apart", async () => {
      expect(await visible("other_ws", "Post")).toEqual(["p_other"]);
      expect(await visible("owner_a", "Post")).toEqual(["p_a"]);
      expect(await visible("other_ws", "User")).toEqual(["u_other"]);
    });

    it("keeps bookmarks, drafts, notifications and reports private", async () => {
      for (const [table, col] of [["Bookmark", "postId"], ["Draft", "id"], ["Notification", "id"], ["Report", "id"]] as const) {
        expect((await visible("student_a1", table, { col })).length, table).toBe(1);
        expect(await visible("owner_a", table, { col }), table).toEqual([]);
      }
    });

    it("shows messages only to people in the conversation, and not after they left", async () => {
      expect(await visible("student_a1", "Message")).toEqual(["msg_dm"]);
      expect(await visible("guardian_a1", "Message")).toEqual(["msg_dm"]);
      expect(await visible("teacher_a1", "Message")).toEqual(["msg_grp"]);
      expect(await visible("registrar_a", "Message")).toEqual([]);
      expect(await visible("outsider", "Message")).toEqual([]);
      expect(await visible("outsider", "Conversation")).toEqual([]);
    });

    it("shows message photos only to that conversation; post photos to everyone", async () => {
      expect(await visible("outsider", "MediaAsset")).toEqual(["media_post"]);
      expect(await visible("guardian_a1", "MediaAsset")).toEqual(["media_dm", "media_post"]);
    });

    /** Rows the superuser adds for one test and removes afterwards. */
    async function withRows(setup: string[], cleanup: string[], run: () => Promise<void>) {
      for (const st of setup) await superPool.query(st);
      try {
        await run();
      } finally {
        for (const st of cleanup) await superPool.query(st);
      }
    }

    it("adds a follower only by their own follow, or by accepting their pending request (0004)", async () => {
      const follow = (follower: string, followee: string) => `INSERT INTO public."Follow" ("workspaceId", "followerId", "followeeId") VALUES ('${WS}', '${follower}', '${followee}')`;
      // Following someone yourself: allowed. Making someone your follower without a request: refused.
      expect(await tryAs("outsider", follow(ACTORS.outsider, ACTORS.owner_b))).toBe("ok");
      expect(await tryAs("outsider", follow(ACTORS.owner_b, ACTORS.outsider))).toBe("42501");
      // With their pending request: allowed (accepting it).
      await withRows(
        [`INSERT INTO public."FollowRequest" (id, "workspaceId", "requesterId", "targetId") VALUES ('fr_t', '${WS}', '${ACTORS.owner_b}', '${ACTORS.outsider}')`],
        [`DELETE FROM public."FollowRequest" WHERE id = 'fr_t'`],
        async () => expect(await tryAs("outsider", follow(ACTORS.owner_b, ACTORS.outsider))).toBe("ok"),
      );
    });

    it("changes only the alerts setting of your own follows (0004)", async () => {
      await withRows(
        [`INSERT INTO public."Follow" ("workspaceId", "followerId", "followeeId") VALUES ('${WS}', '${ACTORS.outsider}', '${ACTORS.owner_b}')`],
        [`DELETE FROM public."Follow" WHERE "followerId" = '${ACTORS.outsider}' AND "followeeId" = '${ACTORS.owner_b}'`],
        async () => {
          expect(await tryAs("outsider", `UPDATE public."Follow" SET notify = true WHERE "followerId" = '${ACTORS.outsider}' AND "followeeId" = '${ACTORS.owner_b}'`)).toBe("ok");
          expect(await tryAs("owner_b", `UPDATE public."Follow" SET notify = true WHERE "followerId" = '${ACTORS.outsider}' AND "followeeId" = '${ACTORS.owner_b}'`)).toBe("0 rows");
          expect(await tryAs("outsider", `UPDATE public."Follow" SET "followeeId" = '${ACTORS.owner_a}' WHERE "followerId" = '${ACTORS.outsider}' AND "followeeId" = '${ACTORS.owner_b}'`)).toBe("42501");
        },
      );
    });

    it("lets you take back only notifications your own actions caused (0004)", async () => {
      const rows = `SELECT id FROM public."Notification" WHERE id IN ('n_mine', 'n_other') ORDER BY id`;
      await withRows(
        [
          `INSERT INTO public."Notification" (id, "workspaceId", "recipientId", "actorId", type, "dedupeKey") VALUES ('n_mine', '${WS}', '${ACTORS.owner_b}', '${ACTORS.outsider}', 'LIKE', 'k_mine'), ('n_other', '${WS}', '${ACTORS.owner_b}', '${ACTORS.owner_a}', 'LIKE', 'k_other')`,
        ],
        [`DELETE FROM public."Notification" WHERE id IN ('n_mine', 'n_other')`],
        async () => {
          // Someone else's: untouched. Your own: gone.
          await withActor(app, ctxOf("outsider"), (tx) => tx.execute(sql`SELECT rls.retract_notification(${"k_other"})`));
          expect((await superPool.query(rows)).rows.map((r) => r.id)).toEqual(["n_mine", "n_other"]);
          await withActor(app, ctxOf("outsider"), (tx) => tx.execute(sql`SELECT rls.retract_notification(${"k_mine"})`));
          expect((await superPool.query(rows)).rows.map((r) => r.id)).toEqual(["n_other"]);
        },
      );
    });

    it("shows blocks only to the two people involved, and private lists only to their owner", async () => {
      expect((await visible("outsider", "Block", { col: "blockerId" })).length).toBe(1);
      expect(await visible("student_a1", "Block", { col: "blockerId" })).toEqual([]);
      expect(await visible("outsider", "List")).toEqual(["l_public"]);
      expect(await visible("owner_a", "List")).toEqual(["l_private", "l_public"]);
    });
  });

  // ------------------------------------------------------------------ 4. writes across tenants
  describe("writes into another institution are refused", () => {
    const me = ACTORS.owner_a;
    const otherClass = (i: string) => (i === "inst_a" ? "c_a2" : "c_b1");
    const INSERTS: Record<string, (i: string) => string | string[]> = {
      AcademicYear: (i) => `INSERT INTO "AcademicYear" (id, "workspaceId", "institutionId", name, "startsOn", "endsOn") VALUES ('y_new', '${WS}', '${i}', 'n', '2027-06-01', '2028-04-30')`,
      Department: (i) => `INSERT INTO "Department" (id, "workspaceId", "institutionId", name) VALUES ('dept_new', '${WS}', '${i}', 'n')`,
      Subject: (i) => `INSERT INTO "Subject" (id, "workspaceId", "institutionId", name) VALUES ('subj_new', '${WS}', '${i}', 'n')`,
      ClassSection: (i) => `INSERT INTO "ClassSection" (id, "workspaceId", "institutionId", "yearId", grade, section) VALUES ('c_new', '${WS}', '${i}', '${i === "inst_a" ? "y_a" : "y_b"}', 'g', 'n')`,
      TeacherAssignment: (i) => `INSERT INTO "TeacherAssignment" (id, "workspaceId", "institutionId", "classId", "membershipId", kind, "assignedById") VALUES ('ta_new', '${WS}', '${i}', '${otherClass(i)}', '${i === "inst_a" ? "m_librarian_a" : "m_owner_b"}', 'CLASS_TEACHER', '${me}')`,
      StudentRecord: (i) => `INSERT INTO "StudentRecord" (id, "workspaceId", "institutionId", "admissionNo", "fullName", "updatedAt") VALUES ('s_new', '${WS}', '${i}', 'n', 'n', now())`,
      StudentEnrollment: (i) => [
        ...(i === "inst_a" ? [`INSERT INTO "StudentRecord" (id, "workspaceId", "institutionId", "admissionNo", "fullName", "updatedAt") VALUES ('s_new', '${WS}', 'inst_a', 'n', 'n', now())`] : []),
        `INSERT INTO "StudentEnrollment" (id, "workspaceId", "institutionId", "studentId", "classId") VALUES ('e_new', '${WS}', '${i}', '${i === "inst_a" ? "s_new" : "s_b1"}', '${otherClass(i)}')`,
      ],
      GuardianLink: (i) => `INSERT INTO "GuardianLink" (id, "workspaceId", "institutionId", "studentId", status, "guardianName", relationship, "requestedById", "updatedAt") VALUES ('g_new', '${WS}', '${i}', '${i === "inst_a" ? "s_a2" : "s_b1"}', 'INVITED', 'n', 'parent', '${me}', now())`,
      InstitutionAnnouncement: (i) => `INSERT INTO "InstitutionAnnouncement" (id, "workspaceId", "institutionId", audience, title, body, "authorId") VALUES ('an_new', '${WS}', '${i}', 'STAFF', 't', 'b', '${me}')`,
      ClassResource: (i) => `INSERT INTO "ClassResource" (id, "workspaceId", "institutionId", "classId", title, "addedById") VALUES ('r_new', '${WS}', '${i}', '${otherClass(i)}', 't', '${me}')`,
      InstitutionMembership: (i) => `INSERT INTO "InstitutionMembership" (id, "workspaceId", "institutionId", "userId", status, "updatedAt") VALUES ('m_new', '${WS}', '${i}', '${ACTORS.outsider}', 'INVITED', now())`,
      InstitutionRoleGrant: (i) => `INSERT INTO "InstitutionRoleGrant" ("workspaceId", "institutionId", "membershipId", role, "grantedById") VALUES ('${WS}', '${i}', '${i === "inst_a" ? "m_librarian_a" : "m_owner_b"}', 'SUPPORT_STAFF', '${me}')`,
      PrivateFile: (i) => `INSERT INTO "PrivateFile" (id, "workspaceId", "uploadedById", name, mime, bytes, "storageKey", kind, "resourceId") VALUES ('pf_new', '${WS}', '${me}', 'n', 'application/pdf', 1, 'k', 'doc', '${i === "inst_a" ? "r_a2" : "r_b1"}')`,
    };
    it.each(Object.keys(INSERTS))("%s", async (table) => {
      expect(await tryAs("owner_a", INSERTS[table]!("inst_a")), "control: same institution").toBe("ok");
      expect(await tryAs("owner_a", INSERTS[table]!("inst_b"))).toBe("42501");
    });

    it("changes and deletions in another institution touch nothing", async () => {
      expect(await tryAs("owner_a", `UPDATE "ClassSection" SET grade = 'x' WHERE id = 'c_b1'`)).toBe("0 rows");
      expect(await tryAs("owner_a", `UPDATE "StudentRecord" SET "fullName" = 'x' WHERE id = 's_b1'`)).toBe("0 rows");
      expect(await tryAs("owner_a", `UPDATE "Institution" SET description = 'x' WHERE id = 'inst_b'`)).toBe("0 rows");
      expect(await tryAs("owner_a", `DELETE FROM "InstitutionAnnouncement" WHERE id = 'an_b_staff'`)).toBe("0 rows");
      expect(await tryAs("owner_b", `UPDATE "GuardianLink" SET relationship = 'x' WHERE id = 'g_a1'`)).toBe("0 rows");
    });

    it("a suspended institution is read-only for its staff", async () => {
      expect(await tryAs("owner_s", (INSERTS.ClassSection!("inst_s") as string).replace("'y_b'", "'y_s'"))).toBe("42501");
      expect(await tryAs("owner_s", `UPDATE "ClassSection" SET grade = 'x' WHERE id = 'c_s1'`)).toBe("0 rows");
    });

    it("teachers act only on their own classes", async () => {
      const resource = (c: string) => `INSERT INTO "ClassResource" (id, "workspaceId", "institutionId", "classId", title, "addedById") VALUES ('r_t', '${WS}', 'inst_a', '${c}', 't', '${ACTORS.teacher_a1}')`;
      expect(await tryAs("teacher_a1", resource("c_a1"))).toBe("ok");
      expect(await tryAs("teacher_a1", resource("c_a2"))).toBe("42501");
      expect(await tryAs("teacher_a1", `UPDATE "StudentRecord" SET "claimCodeHash" = 'h' WHERE id = 's_a1'`)).toBe("ok");
      // A subject teacher isn't the class teacher: no enrollment codes.
      expect(await tryAs("teacher_a2", `UPDATE "StudentRecord" SET "claimCodeHash" = 'h' WHERE id = 's_a2'`)).toBe("0 rows");
    });

    it("nobody writes into another workspace", async () => {
      expect(await tryAs("owner_a", `INSERT INTO "Post" (id, "workspaceId", "authorId", text, "textLower") VALUES ('p_x', '${WS2}', '${ACTORS.owner_a}', 'x', 'x')`)).toBe("42501");
      expect(await tryAs("other_ws", `UPDATE "Post" SET text = 'x' WHERE id = 'p_a'`)).toBe("0 rows");
    });

    it("only people in a conversation (still in it) can write to it", async () => {
      const msg = (conv: string, sender: string) => `INSERT INTO "Message" (id, "workspaceId", "conversationId", "senderId", text, "clientKey") VALUES ('m_t', '${WS}', '${conv}', '${sender}', 'x', 'k_t')`;
      expect(await tryAs("teacher_a1", msg("grp_1", ACTORS.teacher_a1))).toBe("ok");
      expect(await tryAs("registrar_a", msg("grp_1", ACTORS.registrar_a))).toBe("42501");
      expect(await tryAs("outsider", msg("dm_1", ACTORS.outsider))).toBe("42501");
      expect(await tryAs("teacher_a1", msg("grp_1", ACTORS.owner_a)), "as someone else").toBe("42501");
    });
  });

  // ------------------------------------------------------------------ 5. guards
  describe("guards against granting yourself access", () => {
    it("nobody approves their own staff request; leaving is fine", async () => {
      expect(await tryAs("requester", `UPDATE "InstitutionMembership" SET status = 'ACTIVE' WHERE id = 'm_req_a'`)).toBe("42501");
      expect(await tryAs("requester", `UPDATE "InstitutionMembership" SET status = 'LEFT' WHERE id = 'm_req_a'`)).toBe("ok");
      expect(await tryAs("requester", `INSERT INTO "InstitutionMembership" (id, "workspaceId", "institutionId", "userId", status, "updatedAt") VALUES ('m_self', '${WS}', 'inst_b', '${ACTORS.requester}', 'ACTIVE', now())`)).toBe("42501");
    });

    it("nobody extends their own membership or moves one to someone else", async () => {
      expect(await tryAs("librarian_a", `UPDATE "InstitutionMembership" SET "expiresAt" = '2099-01-01' WHERE id = 'm_librarian_a'`)).toBe("42501");
      expect(await tryAs("owner_a", `UPDATE "InstitutionMembership" SET "userId" = '${ACTORS.outsider}' WHERE id = 'm_librarian_a'`)).toBe("42501");
    });

    it("roles with institution-wide access only from owners (roles.manage)", async () => {
      const grantRole = (role: string) => `INSERT INTO "InstitutionRoleGrant" ("workspaceId", "institutionId", "membershipId", role, "grantedById") VALUES ('${WS}', 'inst_a', 'm_librarian_a', '${role}', '${ACTORS.principal_a}')`;
      expect(await tryAs("principal_a", grantRole("SUPPORT_STAFF"))).toBe("ok");
      expect(await tryAs("principal_a", grantRole("REGISTRAR"))).toBe("42501");
      expect(await tryAs("owner_a", grantRole("REGISTRAR"))).toBe("ok");
    });

    it("a guardian accepts an invitation with its code, but only the institution makes the link active", async () => {
      const lookups = { guardianCodeHash: GUARDIAN_CODE_HASH };
      const accept = `UPDATE "GuardianLink" SET "guardianId" = '${ACTORS.outsider}', status = 'PENDING_REVIEW', "codeHash" = NULL, "codeExpiresAt" = NULL WHERE id = 'g_invite'`;
      expect(await tryAs("outsider", accept, lookups)).toBe("ok");
      expect(await tryAs("outsider", [accept, `UPDATE "GuardianLink" SET status = 'ACTIVE', "contactVerifiedAt" = now(), "relationshipMethod" = 'x', "guardianConsentAt" = now(), "reviewedById" = '${ACTORS.outsider}' WHERE id = 'g_invite'`], lookups)).toBe("42501");
      expect(await tryAs("outsider", accept), "without the code").toBe("0 rows");
    });

    it("only the institution changes what a guardian sees or who the guardian is", async () => {
      expect(await tryAs("guardian_a1", `UPDATE "GuardianLink" SET scopes = ARRAY['CLASS'] WHERE id = 'g_a1'`)).toBe("42501");
      expect(await tryAs("student_a1", `UPDATE "GuardianLink" SET scopes = ARRAY['CLASS','ANNOUNCEMENTS','RESOURCES'] WHERE id = 'g_noscope'`)).toBe("42501");
      expect(await tryAs("student_a1", `UPDATE "GuardianLink" SET "guardianId" = '${ACTORS.outsider}' WHERE id = 'g_noscope'`)).toBe("42501");
      expect(await tryAs("registrar_a", `UPDATE "GuardianLink" SET scopes = ARRAY['CLASS'] WHERE id = 'g_noscope'`)).toBe("ok");
    });

    it("nobody links a student record to themselves", async () => {
      expect(await tryAs("outsider", `UPDATE "StudentRecord" SET "userId" = '${ACTORS.outsider}' WHERE id = 's_a2'`)).toBe("0 rows");
      expect(await tryAs("student_a1", `UPDATE "StudentRecord" SET "fullName" = 'x' WHERE id = 's_a1'`), "not even their own").toBe("0 rows");
    });

    it("nobody approves their own enrollment claim or institution application", async () => {
      expect(await tryAs("requester", `UPDATE "EnrollmentClaim" SET status = 'APPROVED', "studentId" = 's_a1', method = 'x', "reviewedById" = '${ACTORS.requester}' WHERE id = 'cl_a1'`)).toBe("42501");
      expect(await tryAs("requester", `UPDATE "EnrollmentClaim" SET status = 'CANCELED' WHERE id = 'cl_a1'`)).toBe("ok");
      expect(await tryAs("applicant", `UPDATE "InstitutionApplication" SET status = 'APPROVED' WHERE id = 'app_1'`)).toBe("42501");
      expect(await tryAs("applicant", `UPDATE "InstitutionApplication" SET status = 'WITHDRAWN' WHERE id = 'app_1'`)).toBe("ok");
      expect(await tryAs("reviewer", `UPDATE "InstitutionApplication" SET status = 'UNDER_REVIEW' WHERE id = 'app_1'`)).toBe("ok");
    });

    it("institution identity and status only by iSchoolie staff; the public profile by its staff", async () => {
      expect(await tryAs("owner_a", `UPDATE "Institution" SET description = 'x' WHERE id = 'inst_a'`)).toBe("ok");
      expect(await tryAs("owner_a", `UPDATE "Institution" SET "legalName" = 'Another school' WHERE id = 'inst_a'`)).toBe("42501");
      expect(await tryAs("owner_a", `UPDATE "Institution" SET status = 'VERIFIED' WHERE id = 'inst_a'`)).toBe("ok"); // unchanged
      expect(await tryAs("owner_s", `UPDATE "Institution" SET status = 'VERIFIED' WHERE id = 'inst_s'`)).toBe("0 rows");
      expect(await tryAs("reviewer", `UPDATE "Institution" SET status = 'SUSPENDED' WHERE id = 'inst_a'`)).toBe("ok");
    });

    it("your own profile, but never the flags iSchoolie sets", async () => {
      expect(await tryAs("owner_a", `UPDATE "User" SET "displayName" = 'x' WHERE id = '${ACTORS.owner_a}'`)).toBe("ok");
      expect(await tryAs("owner_a", `UPDATE "User" SET suspended = false WHERE id = '${ACTORS.owner_a}'`)).toBe("42501");
      expect(await tryAs("owner_a", `UPDATE "User" SET "demoTeamBadge" = true WHERE id = '${ACTORS.owner_a}'`)).toBe("42501");
      expect(await tryAs("owner_a", `UPDATE "User" SET "displayName" = 'x' WHERE id = '${ACTORS.outsider}'`)).toBe("0 rows");
      expect(await tryAs({ userId: "u_new" }, `INSERT INTO "User" (id, "workspaceId", handle, "handleLower", "displayName", "demoTeamBadge") VALUES ('u_new', '${WS}', 'u_new', 'u_new', 'n', true)`)).toBe("42501");
      expect(await tryAs({ userId: "u_new" }, `INSERT INTO "User" (id, "workspaceId", handle, "handleLower", "displayName") VALUES ('u_new', '${WS}', 'u_new', 'u_new', 'n')`), "seed accounts are the default").toBe("42501");
      expect(await tryAs({ userId: "u_new" }, `INSERT INTO "User" (id, "workspaceId", handle, "handleLower", "displayName", "isSeedActor") VALUES ('u_new', '${WS}', 'u_new', 'u_new', 'n', false)`)).toBe("ok");
    });
  });

  // ------------------------------------------------------------------ 6. append-only
  describe("append-only history", () => {
    it.each(["AuditEvent", "ConsentEvent", "VerificationEvent"])("%s: the app can only add", async (table) => {
      expect(await tryAs("reviewer", `UPDATE "${table}" SET "createdAt" = now()`)).toBe("42501");
      expect(await tryAs("reviewer", `DELETE FROM "${table}"`)).toBe("42501");
      expect(await tryAs("reviewer", `TRUNCATE "${table}"`)).toBe("42501");
    });

    it.each(["AuditEvent", "ConsentEvent", "VerificationEvent"])("%s: not even the superuser edits, deletes or empties it", async (table) => {
      for (const s of [`UPDATE "${table}" SET "createdAt" = now()`, `DELETE FROM "${table}"`, `TRUNCATE "${table}" CASCADE`]) {
        expect(await trySuper(s), s).toBe("P0001");
      }
    });

    it("a guardian link with consent history can't be deleted", async () => {
      // Its document is removed first, so the consent history is what stops the deletion.
      expect(await trySuper([`DELETE FROM "PrivateFile" WHERE id = 'pf_guardian'`, `DELETE FROM "GuardianLink" WHERE id = 'g_a1'`])).toBe("P0001");
    });
  });

  // ------------------------------------------------------------------ 7. every role
  // Each role template has one member at institution R. What the database lets them do must be
  // exactly what the role's permissions say.
  const has = (role: string, ...perms: Permission[]) => perms.some((p) => (ROLE_TEMPLATES[role as keyof typeof ROLE_TEMPLATES].permissions as Permission[]).includes(p));
  const CHECKS: Array<{ name: string; perms: Permission[]; run: (role: string) => Promise<boolean> }> = [
    { name: "reads student records", perms: ["institution.students.read", "institution.students.manage", "institution.students.verify_enrollment", "institution.guardians.review"],
      run: async (r) => (await visible({ userId: roleUser(r) }, "StudentRecord", { where: `id = 's_r1'` })).length === 1 },
    { name: "reads enrollment claims", perms: ["institution.students.verify_enrollment"],
      run: async (r) => (await visible({ userId: roleUser(r) }, "EnrollmentClaim", { where: `id = 'cl_r1'` })).length === 1 },
    { name: "reads guardian links", perms: ["institution.guardians.review"],
      run: async (r) => (await visible({ userId: roleUser(r) }, "GuardianLink", { where: `id = 'g_r1'` })).length === 1 },
    { name: "reads the activity log", perms: ["institution.audit.read"],
      run: async (r) => (await visible({ userId: roleUser(r) }, "AuditEvent", { where: `id = 'au_r'` })).length === 1 },
    { name: "reads class resources", perms: ["institution.classes.read"],
      run: async (r) => (await visible({ userId: roleUser(r) }, "ClassResource", { where: `id = 'r_r1'` })).length === 1 },
    { name: "creates classes", perms: ["institution.classes.create"],
      run: async (r) => (await tryAs({ userId: roleUser(r) }, `INSERT INTO "ClassSection" (id, "workspaceId", "institutionId", "yearId", grade, section) VALUES ('c_x', '${WS}', 'inst_r', 'y_r', 'g', 's')`)) === "ok" },
    { name: "changes classes", perms: ["institution.classes.update"],
      run: async (r) => (await tryAs({ userId: roleUser(r) }, `UPDATE "ClassSection" SET grade = 'x' WHERE id = 'c_r1'`)) === "ok" },
    { name: "changes the academic structure", perms: ["institution.structure.manage"],
      run: async (r) => (await tryAs({ userId: roleUser(r) }, `INSERT INTO "AcademicYear" (id, "workspaceId", "institutionId", name, "startsOn", "endsOn") VALUES ('y_x', '${WS}', 'inst_r', 'n', '2027-06-01', '2028-04-30')`)) === "ok" },
    { name: "assigns teachers", perms: ["institution.classes.assign_teacher"],
      run: async (r) => (await tryAs({ userId: roleUser(r) }, `INSERT INTO "TeacherAssignment" (id, "workspaceId", "institutionId", "classId", "membershipId", kind, "assignedById") VALUES ('ta_x', '${WS}', 'inst_r', 'c_r1', 'm_role_target', 'CLASS_TEACHER', '${roleUser(r)}')`)) === "ok" },
    { name: "adds students", perms: ["institution.students.manage"],
      run: async (r) => (await tryAs({ userId: roleUser(r) }, `INSERT INTO "StudentRecord" (id, "workspaceId", "institutionId", "admissionNo", "fullName", "updatedAt") VALUES ('s_x', '${WS}', 'inst_r', 'n', 'n', now())`)) === "ok" },
    { name: "edits the public profile", perms: ["institution.profile.update"],
      run: async (r) => (await tryAs({ userId: roleUser(r) }, `UPDATE "Institution" SET description = 'x' WHERE id = 'inst_r'`)) === "ok" },
    { name: "publishes institution-wide announcements", perms: ["institution.announcements.publish"],
      run: async (r) => (await tryAs({ userId: roleUser(r) }, `INSERT INTO "InstitutionAnnouncement" (id, "workspaceId", "institutionId", audience, title, body, "authorId") VALUES ('an_x', '${WS}', 'inst_r', 'STAFF', 't', 'b', '${roleUser(r)}')`)) === "ok" },
    { name: "invites staff", perms: ["institution.members.invite"],
      run: async (r) => (await tryAs({ userId: roleUser(r) }, `INSERT INTO "InstitutionMembership" (id, "workspaceId", "institutionId", "userId", status, "updatedAt") VALUES ('m_x', '${WS}', 'inst_r', '${ACTORS.outsider}', 'INVITED', now())`)) === "ok" },
    { name: "changes others' memberships", perms: ["institution.members.invite", "institution.members.approve", "institution.members.revoke", "institution.roles.manage"],
      run: async (r) => (await tryAs({ userId: roleUser(r) }, `UPDATE "InstitutionMembership" SET status = 'SUSPENDED' WHERE id = 'm_role_target'`)) === "ok" },
    { name: "grants roles with institution-wide access", perms: ["institution.roles.manage"],
      run: async (r) => (await tryAs({ userId: roleUser(r) }, `INSERT INTO "InstitutionRoleGrant" ("workspaceId", "institutionId", "membershipId", role, "grantedById") VALUES ('${WS}', 'inst_r', 'm_role_target', 'REGISTRAR', '${roleUser(r)}')`)) === "ok" },
    { name: "grants roles without institution-wide access", perms: ["institution.roles.manage", "institution.members.invite", "institution.members.approve"],
      run: async (r) => (await tryAs({ userId: roleUser(r) }, `INSERT INTO "InstitutionRoleGrant" ("workspaceId", "institutionId", "membershipId", role, "grantedById") VALUES ('${WS}', 'inst_r', 'm_role_target', 'LIBRARIAN', '${roleUser(r)}')`)) === "ok" },
    { name: "reviews guardian links", perms: ["institution.guardians.review"],
      run: async (r) => (await tryAs({ userId: roleUser(r) }, `UPDATE "GuardianLink" SET scopes = ARRAY['CLASS'] WHERE id = 'g_r1'`)) === "ok" },
  ];

  it("checks every permission at least once", () => {
    const covered = new Set(CHECKS.flatMap((c) => c.perms));
    // members.read has no row-level difference: every staff member sees the institution's members.
    expect(PERMISSIONS.filter((p) => !covered.has(p))).toEqual(["institution.members.read"]);
  });

  describe.each(ROLE_KEYS)("role %s", (role) => {
    it.each(CHECKS)("$name", async ({ perms, run }) => {
      expect(await run(role)).toBe(has(role, ...perms));
    });
  });
});
