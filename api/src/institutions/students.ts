/**
 * The institution's student roster, and linking a student's own iSchoolie account to it. Ported
 * from web/src/server/institutions/students.ts.
 *
 * Knowing a roll or admission number never links anyone. A claim is approved only by authorized
 * staff, against a roster record no one else is linked to, with either a one-time code the
 * institution handed to that student or an identity check the reviewer names (and is recorded for).
 * A student's code is used up by rls.use_enrollment_code: the student never reads the roster.
 */
import type { z } from "zod";
import { and, asc, desc, eq, ilike, inArray, isNotNull, isNull, ne, notInArray, or, sql, type SQL } from "drizzle-orm";
import * as t from "../db/schema";
import { ApiError, forbidden, invalid, notFound } from "../common/api-error";
import { toUserDTO, userCard } from "../social/graph";
import { isUnique, likeEscape } from "../social/messages";
import { rid } from "../social/posts";
import type { Scope } from "../social/scope";
import type { decideClaimSchema, enrollmentClaimSchema, importStudentsSchema, moveStudentSchema, studentSchema } from "@ischoolie/shared/institutions";
import { can, changed, classAbilities, classTeachers, day, hashCode, need, newCode, record, staffAccess, staffWith } from "./access";
import { announcementsFor, classLabel, classSummary, myStudentRecord, resourcesFor } from "./classroom";

const OPEN = ["PENDING", "NEEDS_INFO"] as const;

/** Current enrollments (with class labels) of some students, by student id. */
async function currentOf(s: Scope, studentIds: string[]) {
  if (!studentIds.length) return new Map<string, { classId: string; rollNumber: string; class: { id: string; grade: string; section: string } }>();
  const rows = await s.tx
    .select({ studentId: t.studentEnrollment.studentId, classId: t.studentEnrollment.classId, rollNumber: t.studentEnrollment.rollNumber, grade: t.classSection.grade, section: t.classSection.section })
    .from(t.studentEnrollment)
    .innerJoin(t.classSection, eq(t.classSection.id, t.studentEnrollment.classId))
    .where(and(inArray(t.studentEnrollment.studentId, studentIds), isNull(t.studentEnrollment.endedAt)));
  return new Map(rows.map((r) => [r.studentId, { classId: r.classId, rollNumber: r.rollNumber, class: { id: r.classId, grade: r.grade, section: r.section } }]));
}

const enrolledIn = (classIds: string[]) =>
  classIds.length
    ? sql`EXISTS (SELECT 1 FROM ${t.studentEnrollment} e WHERE e."studentId" = ${t.studentRecord.id} AND e."endedAt" IS NULL AND e."classId" IN (${sql.join(classIds.map((c) => sql`${c}`), sql`, `)}))`
    : sql`false`;

// ------------------------------------------------------------------ roster

export async function listStudents(s: Scope, institutionId: string, f: { q: string; classId?: string; cursor?: string }) {
  const a = await staffAccess(s, institutionId);
  const all = can(a, "institution.students.read");
  if (f.classId ? !classAbilities(a, f.classId).roster : !all) throw forbidden("You can only see students in classes you teach.");
  const records = all || (!!f.classId && classAbilities(a, f.classId).records);
  const offset = Math.max(0, Number.parseInt(f.cursor ?? "0", 10) || 0);
  const q = f.q.trim();
  const like = `%${likeEscape(q)}%`;
  const rows = await s.tx.query.studentRecord.findMany({
    where: and(
      eq(t.studentRecord.workspaceId, s.ctx.workspace.id),
      eq(t.studentRecord.institutionId, institutionId),
      f.classId ? and(ne(t.studentRecord.status, "WITHDRAWN"), enrolledIn([f.classId])) : undefined,
      q ? or(ilike(t.studentRecord.fullName, like), records ? ilike(t.studentRecord.admissionNo, like) : undefined) : undefined,
    ),
    with: { user: userCard },
    orderBy: [asc(t.studentRecord.fullName), asc(t.studentRecord.id)],
    offset,
    limit: 101,
  });
  const page = rows.slice(0, 100);
  const enr = await currentOf(s, page.map((r) => r.id));
  return {
    items: page.map((r) => {
      const e = enr.get(r.id);
      return {
        id: r.id,
        fullName: r.fullName,
        status: r.status,
        classId: e?.classId ?? null,
        className: e ? classLabel(e.class) : null,
        rollNumber: e?.rollNumber ?? "",
        // Subject teachers see names and roll numbers only.
        record: records
          ? { admissionNo: r.admissionNo, birthDate: day(r.birthDate), account: r.user ? toUserDTO(r.user) : null, codePending: !!r.claimCodeHash && r.claimCodeExpiresAt! > new Date() }
          : null,
      };
    }),
    nextCursor: rows.length > 100 ? String(offset + 100) : null,
  };
}

async function manage(s: Scope, institutionId: string) {
  const a = await staffAccess(s, institutionId, { write: true });
  need(a, "institution.students.manage");
  return a;
}
async function openClass(s: Scope, institutionId: string, id: string) {
  const [c] = await s.tx
    .select()
    .from(t.classSection)
    .where(and(eq(t.classSection.workspaceId, s.ctx.workspace.id), eq(t.classSection.institutionId, institutionId), eq(t.classSection.id, id), ne(t.classSection.status, "ARCHIVED")))
    .limit(1);
  if (!c) throw notFound("That class");
  return c;
}
async function student(s: Scope, institutionId: string, id: string) {
  const [r] = await s.tx.select().from(t.studentRecord).where(and(eq(t.studentRecord.workspaceId, s.ctx.workspace.id), eq(t.studentRecord.institutionId, institutionId), eq(t.studentRecord.id, id))).limit(1);
  if (!r) throw notFound("That student");
  const e = (await currentOf(s, [r.id])).get(r.id);
  return { ...r, enrollments: e ? [e] : [] };
}

export async function createStudents(s: Scope, institutionId: string, rows: z.infer<typeof studentSchema>[]) {
  await manage(s, institutionId);
  for (const id of new Set(rows.map((r) => r.classId))) if (id) await openClass(s, institutionId, id);
  const base = { workspaceId: s.ctx.workspace.id, institutionId };
  try {
    await s.tx.transaction(async (tx) => {
      const made = await tx
        .insert(t.studentRecord)
        .values(rows.map((r) => ({ id: rid(), ...base, admissionNo: r.admissionNo, fullName: r.fullName, birthDate: r.birthDate ? new Date(r.birthDate) : null, updatedAt: new Date() })))
        .returning({ id: t.studentRecord.id, admissionNo: t.studentRecord.admissionNo });
      const ids = new Map(made.map((m) => [m.admissionNo, m.id]));
      const enrol = rows.filter((r) => r.classId).map((r) => ({ id: rid(), ...base, studentId: ids.get(r.admissionNo)!, classId: r.classId!, rollNumber: r.rollNumber }));
      if (enrol.length) await tx.insert(t.studentEnrollment).values(enrol);
      await record(tx, s.ctx, { institutionId, action: "student.create", target: ["student", made.length === 1 ? made[0]!.id : "import"], summary: `Added ${made.length} student record${made.length === 1 ? "" : "s"}` });
    });
  } catch (e) {
    if (isUnique(e)) throw new ApiError("CONFLICT", "An admission number or class roll number is already in use. Nothing was added.");
    throw e;
  }
  return { added: rows.length };
}
export const importStudents = (s: Scope, institutionId: string, d: z.infer<typeof importStudentsSchema>) =>
  createStudents(s, institutionId, d.rows.map((r) => ({ ...r, classId: d.classId })));

/** Moves a student to another class; the old enrollment is kept as history and stops giving access. */
export async function moveStudent(s: Scope, institutionId: string, studentId: string, d: z.infer<typeof moveStudentSchema>) {
  const a = await manage(s, institutionId);
  const st = await student(s, institutionId, studentId);
  const c = await openClass(s, institutionId, d.classId);
  if (st.status === "WITHDRAWN") throw invalid("This student has left. Reactivate the record first.");
  await s.tx.update(t.studentEnrollment).set({ endedAt: new Date(), endReason: "transferred" }).where(and(eq(t.studentEnrollment.studentId, studentId), isNull(t.studentEnrollment.endedAt)));
  await s.tx.insert(t.studentEnrollment).values({ id: rid(), workspaceId: s.ctx.workspace.id, institutionId, studentId, classId: c.id, rollNumber: d.rollNumber });
  await record(s.tx, s.ctx, {
    institutionId,
    action: "student.transfer",
    target: ["student", studentId],
    summary: `Moved a student to ${classLabel(c)}`,
    notify: st.userId ? [{ userId: st.userId, text: `Your class at ${a.institution.name} changed.`, href: `/workspace/student/${institutionId}` }] : [],
  });
  return { ok: true };
}

/** suspend / reactivate / withdraw the record, or unlink the student's account from it. */
export async function setStudentStatus(s: Scope, institutionId: string, studentId: string, action: "suspend" | "reactivate" | "withdraw" | "unlink") {
  const a = await manage(s, institutionId);
  const st = await student(s, institutionId, studentId);
  if (action === "unlink") {
    changed(await s.tx.update(t.studentRecord).set({ userId: null, linkedAt: null, updatedAt: new Date() }).where(and(eq(t.studentRecord.id, studentId), isNotNull(t.studentRecord.userId))), "No account is linked to this student.");
  } else {
    const status = ({ suspend: "SUSPENDED", reactivate: "ACTIVE", withdraw: "WITHDRAWN" } as const)[action];
    changed(await s.tx.update(t.studentRecord).set({ status, updatedAt: new Date() }).where(and(eq(t.studentRecord.id, studentId), ne(t.studentRecord.status, status))));
    if (action === "withdraw")
      await s.tx.update(t.studentEnrollment).set({ endedAt: new Date(), endReason: "withdrawn" }).where(and(eq(t.studentEnrollment.studentId, studentId), isNull(t.studentEnrollment.endedAt)));
  }
  const guardians =
    action === "unlink"
      ? []
      : await s.tx.select({ guardianId: t.guardianLink.guardianId }).from(t.guardianLink).where(and(eq(t.guardianLink.studentId, studentId), eq(t.guardianLink.status, "ACTIVE"), isNotNull(t.guardianLink.guardianId)));
  const notice = `Student access at ${a.institution.name} was ${action === "reactivate" ? "restored" : "changed"}.`;
  await record(s.tx, s.ctx, {
    institutionId,
    action: `student.${action}`,
    target: ["student", studentId],
    summary: `${{ suspend: "Suspended", reactivate: "Reactivated", withdraw: "Withdrew", unlink: "Unlinked the account of" }[action]} a student`,
    notify: [...(st.userId ? [st.userId] : []), ...guardians.map((g) => g.guardianId!)].map((userId) => ({ userId, text: notice, href: "/workspace" })),
  });
  return { ok: true };
}

/** A new one-time enrollment code (replacing any earlier one). Shown once; only its hash is kept. */
export async function issueEnrollmentCode(s: Scope, institutionId: string, studentId: string) {
  const a = await staffAccess(s, institutionId, { write: true });
  const st = await student(s, institutionId, studentId);
  const classId = st.enrollments[0]?.classId;
  if (!can(a, "institution.students.verify_enrollment") && !(classId && a.classes.get(classId)?.has("CLASS_TEACHER")))
    throw forbidden("Only the class teacher or registrar can issue enrollment codes.");
  if (st.userId) throw invalid("This student already has a linked account.");
  const c = newCode();
  changed(
    await s.tx
      .update(t.studentRecord)
      .set({ claimCodeHash: c.hash, claimCodeExpiresAt: c.expiresAt, updatedAt: new Date() })
      .where(and(eq(t.studentRecord.id, studentId), isNull(t.studentRecord.userId), eq(t.studentRecord.status, "ACTIVE"))),
  );
  await record(s.tx, s.ctx, { institutionId, action: "student.issue_code", target: ["student", studentId], summary: "Issued an enrollment code" });
  return { code: c.code, expiresAt: c.expiresAt.toISOString() };
}

// ------------------------------------------------------------------ the student's side

/** Class names a student can pick from. No teachers, no rosters. */
export async function enrollmentOptions(s: Scope, slug: string) {
  const [inst] = await s.tx
    .select({ id: t.institution.id, name: t.institution.name })
    .from(t.institution)
    .where(and(eq(t.institution.workspaceId, s.ctx.workspace.id), eq(t.institution.slug, slug), eq(t.institution.status, "VERIFIED"), eq(t.institution.acceptsEnrollmentClaims, true)))
    .limit(1);
  if (!inst) throw notFound("That institution");
  const classes = await s.tx
    .select({ c: t.classSection, year: t.academicYear.name })
    .from(t.classSection)
    .innerJoin(t.academicYear, eq(t.academicYear.id, t.classSection.yearId))
    .where(and(eq(t.classSection.institutionId, inst.id), eq(t.classSection.status, "ACTIVE")))
    .orderBy(asc(t.classSection.grade), asc(t.classSection.section));
  return { name: inst.name, classes: classes.map(({ c, year }) => ({ id: c.id, label: `${classLabel(c)} (${year})` })) };
}

async function reviewersOf(s: Scope, institutionId: string, classId: string | null) {
  return [...(await staffWith(s.tx, institutionId, "institution.students.verify_enrollment")), ...(classId ? await classTeachers(s.tx, classId) : [])];
}

export async function createClaim(s: Scope, slug: string, d: z.infer<typeof enrollmentClaimSchema>) {
  // Also caps guesses at enrollment codes.
  await s.limit(`enroll:${s.ctx.actor.id}`, 10, 3600, "Too many enrollment attempts. Try again in an hour.");
  const [inst] = await s.tx.select().from(t.institution).where(and(eq(t.institution.workspaceId, s.ctx.workspace.id), eq(t.institution.slug, slug), eq(t.institution.status, "VERIFIED"))).limit(1);
  if (!inst) throw notFound("That institution");
  if (!inst.acceptsEnrollmentClaims) throw forbidden("This institution isn’t taking enrollment requests right now.");
  const [mine] = await s.tx.select({ id: t.studentRecord.id }).from(t.studentRecord).where(and(eq(t.studentRecord.institutionId, inst.id), eq(t.studentRecord.userId, s.ctx.actor.id))).limit(1);
  if (mine) throw new ApiError("CONFLICT", "Your account is already linked here.");
  if (!d.code && !d.classId) throw invalid("Choose your class, or enter the code your institution gave you.");
  if (d.classId && !(await s.tx.select({ id: t.classSection.id }).from(t.classSection).where(and(eq(t.classSection.institutionId, inst.id), eq(t.classSection.id, d.classId), eq(t.classSection.status, "ACTIVE"))).limit(1)).length)
    throw notFound("That class");
  let verified: { id: string; classId: string | null } | null = null;
  if (d.code) {
    // Uses the code up (once, if valid) and says which record and class it was for.
    const rows = (await s.tx.execute(sql`SELECT * FROM rls.use_enrollment_code(${inst.id}, ${hashCode(d.code)})`)).rows as { studentId: string; classId: string | null }[];
    if (!rows[0]) throw invalid("That code isn’t valid here or has expired. Ask your institution for a new one.");
    verified = { id: rows[0].studentId, classId: rows[0].classId ?? null };
  }
  const classId = verified ? verified.classId : (d.classId ?? null);
  const id = rid();
  try {
    await s.tx.transaction((tx) =>
      tx.insert(t.enrollmentClaim).values({
        id,
        workspaceId: s.ctx.workspace.id,
        institutionId: inst.id,
        userId: s.ctx.actor.id,
        classId,
        fullName: d.fullName,
        admissionNo: d.admissionNo,
        rollNumber: d.rollNumber,
        note: d.note,
        studentId: verified?.id ?? null,
        codeVerified: !!verified,
        updatedAt: new Date(),
      }),
    );
  } catch (e) {
    if (isUnique(e)) throw new ApiError("CONFLICT", "You already have an enrollment request here.");
    throw e;
  }
  await record(s.tx, s.ctx, {
    institutionId: inst.id,
    action: "enrollment.request",
    target: ["claim", id],
    summary: "New enrollment request",
    notify: [
      ...(await reviewersOf(s, inst.id, classId)).filter((u) => u !== s.ctx.actor.id).map((userId) => ({ userId, text: `New enrollment request at ${inst.name}`, href: `/workspace/institution/${inst.id}/enrollment` })),
      { userId: s.ctx.actor.id, text: `Your enrollment request to ${inst.name} is waiting for verification.`, href: "/workspace" },
    ],
  });
  return { status: "PENDING" };
}

const claimFrom = (id: string, from: readonly string[], data: Partial<typeof t.enrollmentClaim.$inferInsert>, s: Scope) =>
  s.tx
    .update(t.enrollmentClaim)
    .set({ ...data, updatedAt: new Date() })
    .where(and(eq(t.enrollmentClaim.id, id), inArray(t.enrollmentClaim.status, from as ("PENDING" | "NEEDS_INFO")[])));

export async function updateMyClaim(s: Scope, claimId: string, d: { action: "answer" | "cancel"; note: string }) {
  const c = await s.tx.query.enrollmentClaim.findFirst({
    where: and(eq(t.enrollmentClaim.workspaceId, s.ctx.workspace.id), eq(t.enrollmentClaim.id, claimId), eq(t.enrollmentClaim.userId, s.ctx.actor.id)),
    with: { institution: { columns: { name: true } } },
  });
  if (!c) throw notFound("That request");
  if (d.action === "answer" && !d.note) throw invalid("Write your answer first.");
  // Who to tell, asked before the change (it may end what the database lets this person see).
  const reviewers = d.action === "answer" ? await reviewersOf(s, c.institutionId, c.classId) : [];
  if (d.action === "cancel") changed(await claimFrom(c.id, OPEN, { status: "CANCELED" }, s));
  else changed(await claimFrom(c.id, ["NEEDS_INFO"], { status: "PENDING", note: d.note }, s));
  await record(s.tx, s.ctx, {
    institutionId: c.institutionId,
    action: `enrollment.${d.action}`,
    target: ["claim", c.id],
    summary: d.action === "cancel" ? "An enrollment request was canceled" : "A student answered a question about their enrollment request",
    notify: reviewers.map((userId) => ({ userId, text: `An enrollment request at ${c.institution.name} has new information.`, href: `/workspace/institution/${c.institutionId}/enrollment` })),
  });
  return { ok: true };
}

/** The student's own class: teachers, announcements and resources. Never the roster. */
export async function studentWorkspace(s: Scope, institutionId: string) {
  const st = await myStudentRecord(s, institutionId);
  const classId = st.enrollments[0]?.classId ?? null;
  const cls = classId ? await classSummary(s, institutionId, classId) : null;
  const announcements = await announcementsFor(s, institutionId, { classIds: classId ? [classId] : [], audiences: ["PUBLIC", "MEMBERS"] });
  const resources = classId ? await resourcesFor(s, institutionId, classId) : [];
  const guardians = await s.tx
    .select()
    .from(t.guardianLink)
    .where(and(eq(t.guardianLink.studentId, st.id), notInArray(t.guardianLink.status, ["REJECTED", "REVOKED"])))
    .orderBy(asc(t.guardianLink.createdAt));
  return {
    institution: { id: st.institution.id, slug: st.institution.slug, name: st.institution.name },
    student: { fullName: st.fullName, admissionNo: st.admissionNo, rollNumber: st.enrollments[0]?.rollNumber ?? "" },
    class: cls && { id: cls.id, label: cls.label, year: cls.year, program: cls.program, teachers: cls.teachers.map((x) => ({ kind: x.kind, name: x.name, subject: x.subject })) },
    announcements,
    resources,
    guardians: guardians.map((g) => ({ id: g.id, name: g.guardianName, relationship: g.relationship, status: g.status, consented: !!g.studentConsentAt })),
  };
}

// ------------------------------------------------------------------ staff review

export async function listClaims(s: Scope, institutionId: string, f: { classId?: string; closed?: boolean }) {
  const a = await staffAccess(s, institutionId);
  const all = can(a, "institution.students.verify_enrollment");
  const mine = [...a.classes].filter(([, k]) => k.has("CLASS_TEACHER")).map(([id]) => id);
  if (!all && !mine.length) throw forbidden("Enrollment requests are reviewed by class teachers and the registrar.");
  if (f.classId && !classAbilities(a, f.classId).reviewEnrollment) throw forbidden("You can only review requests for your own class.");
  const ec = t.enrollmentClaim;
  const visible = all
    ? f.classId
      ? eq(ec.classId, f.classId)
      : undefined
    : and(inArray(ec.classId, f.classId ? [f.classId] : mine), eq(ec.escalated, false), eq(ec.flagged, false));
  const rows = await s.tx.query.enrollmentClaim.findMany({
    where: and(eq(ec.workspaceId, s.ctx.workspace.id), eq(ec.institutionId, institutionId), f.closed ? notInArray(ec.status, [...OPEN]) : inArray(ec.status, [...OPEN]), visible),
    with: { user: userCard, class: { columns: { grade: true, section: true } } },
    orderBy: [f.closed ? desc(ec.createdAt) : asc(ec.createdAt)],
    limit: 100,
  });
  const matchConds: SQL[] = rows.flatMap((r) => [
    sql`lower(${t.studentRecord.fullName}) = lower(${r.fullName})`,
    ...(r.studentId ? [eq(t.studentRecord.id, r.studentId)] : []),
    ...(r.admissionNo ? [eq(t.studentRecord.admissionNo, r.admissionNo)] : []),
    ...(r.rollNumber && r.classId
      ? [sql`EXISTS (SELECT 1 FROM ${t.studentEnrollment} e WHERE e."studentId" = ${t.studentRecord.id} AND e."classId" = ${r.classId} AND e."rollNumber" = ${r.rollNumber} AND e."endedAt" IS NULL)`]
      : []),
  ]);
  const found =
    f.closed || !rows.length
      ? []
      : await s.tx
          .select()
          .from(t.studentRecord)
          .where(and(eq(t.studentRecord.institutionId, institutionId), eq(t.studentRecord.status, "ACTIVE"), all ? undefined : enrolledIn(mine), or(...matchConds)))
          .limit(500);
  const enr = await currentOf(s, found.map((x) => x.id));
  const candidates = found.map((x) => ({ ...x, e: enr.get(x.id) }));
  const same = (x: string, y: string) => x.toLowerCase() === y.toLowerCase();
  return rows.map((r) => {
    const matches = candidates
      .map((st) => {
        const e = st.e;
        const on = [
          r.codeVerified && r.studentId === st.id && "one-time code",
          r.admissionNo && r.admissionNo === st.admissionNo && "admission number",
          r.rollNumber && e?.classId === r.classId && e?.rollNumber === r.rollNumber && "roll number",
          same(r.fullName, st.fullName) && "name",
        ].filter((x): x is string => !!x);
        return { id: st.id, fullName: st.fullName, admissionNo: st.admissionNo, rollNumber: e?.rollNumber ?? "", className: e ? classLabel(e.class) : null, linked: !!st.userId, on };
      })
      .filter((m) => m.on.length && (!r.codeVerified || m.id === r.studentId))
      .sort((x, y) => y.on.length - x.on.length)
      .slice(0, 5);
    const warnings = [
      !f.closed && !matches.length && "No roster record matches what was entered.",
      matches[0]?.linked && "The closest record is already linked to another account.",
      matches[0] && !same(matches[0].fullName, r.fullName) && "The name differs from the roster record.",
      rows.some((o) => o.id !== r.id && ((!!r.admissionNo && o.admissionNo === r.admissionNo) || (!!r.rollNumber && o.rollNumber === r.rollNumber && o.classId === r.classId))) &&
        "Someone else entered the same number.",
      r.flagged && "Flagged as suspicious.",
    ].filter((w): w is string => !!w);
    return {
      id: r.id, status: r.status, user: toUserDTO(r.user), fullName: r.fullName, admissionNo: r.admissionNo, rollNumber: r.rollNumber, note: r.note,
      classId: r.classId, className: r.class ? classLabel(r.class) : null, codeVerified: r.codeVerified, escalated: r.escalated, flagged: r.flagged,
      method: r.method, reviewMessage: r.reviewMessage, createdAt: r.createdAt.toISOString(), matches, warnings,
    };
  });
}

export async function decideClaim(s: Scope, institutionId: string, claimId: string, d: z.infer<typeof decideClaimSchema>) {
  const a = await staffAccess(s, institutionId, { write: true });
  const [c] = await s.tx.select().from(t.enrollmentClaim).where(and(eq(t.enrollmentClaim.workspaceId, s.ctx.workspace.id), eq(t.enrollmentClaim.institutionId, institutionId), eq(t.enrollmentClaim.id, claimId))).limit(1);
  const registrar = can(a, "institution.students.verify_enrollment");
  const teachesClass = (id: string | null | undefined) => !!id && !!a.classes.get(id)?.has("CLASS_TEACHER");
  // Another class's request doesn't exist for this teacher, whatever id they send.
  if (!c || (!registrar && (!teachesClass(c.classId) || c.escalated || c.flagged))) throw notFound("That enrollment request");
  if (c.userId === s.ctx.actor.id) throw forbidden("You can’t decide your own enrollment request.");

  const href = `/workspace/student/${institutionId}`;
  const tell = (text: string, to = "/workspace") => [{ userId: c.userId, text, href: to }];
  const log = (action: string, summary: string, notify: { userId: string; text: string; href: string }[] = []) =>
    record(s.tx, s.ctx, { institutionId, action: `enrollment.${action}`, target: ["claim", c.id], summary, notify });
  const reviewed = { reviewedById: s.ctx.actor.id, reviewMessage: d.message };
  if (d.action === "approve") {
    const studentId = c.codeVerified ? c.studentId! : d.studentId;
    if (!studentId) throw invalid("Choose the roster record this student matches.");
    const method = c.codeVerified ? "code" : d.method;
    if (!method) throw invalid("Say how you confirmed the student’s identity. A roll number alone isn’t enough.");
    const [st] = await s.tx.select().from(t.studentRecord).where(and(eq(t.studentRecord.institutionId, institutionId), eq(t.studentRecord.id, studentId))).limit(1);
    const e = st ? (await currentOf(s, [st.id])).get(st.id) : undefined;
    if (!st || (!registrar && !teachesClass(e?.classId))) throw notFound("That student record");
    changed(await claimFrom(c.id, OPEN, { status: "APPROVED", studentId, method, ...reviewed }, s));
    changed(
      await s.tx
        .update(t.studentRecord)
        .set({ userId: c.userId, linkedAt: new Date(), claimCodeHash: null, claimCodeExpiresAt: null, updatedAt: new Date() })
        .where(and(eq(t.studentRecord.id, studentId), isNull(t.studentRecord.userId), eq(t.studentRecord.status, "ACTIVE"))),
      "That roster record is already linked to an account, or isn’t active.",
    );
    await log("approve", `Approved an enrollment (verified by ${method.replace("_", " ")})`, tell(`${a.institution.name} verified your enrollment.`, href));
  } else if (d.action === "reject" || d.action === "duplicate") {
    changed(await claimFrom(c.id, OPEN, { status: d.action === "reject" ? "REJECTED" : "DUPLICATE", ...reviewed }, s));
    await log(
      d.action,
      d.action === "reject" ? "Rejected an enrollment request" : "Closed a duplicate enrollment request",
      tell(`${a.institution.name} didn’t approve your enrollment request.`),
    );
  } else if (d.action === "request_info") {
    if (!d.message) throw invalid("Say what the student should provide.");
    changed(await claimFrom(c.id, OPEN, { status: "NEEDS_INFO", ...reviewed }, s));
    await log("request_info", "Asked a student for more information", tell(`${a.institution.name} needs more information about your enrollment.`));
  } else {
    const flag = d.action === "flag" ? { flagged: true } : { escalated: true };
    changed(await claimFrom(c.id, OPEN, { ...flag, reviewMessage: d.message }, s));
    const registrars = await staffWith(s.tx, institutionId, "institution.students.verify_enrollment");
    await log(
      d.action,
      d.action === "flag" ? "Flagged an enrollment request as suspicious" : "Escalated an enrollment request to the registrar",
      registrars.filter((u) => u !== s.ctx.actor.id).map((userId) => ({ userId, text: `An enrollment request at ${a.institution.name} needs the registrar.`, href: `/workspace/institution/${institutionId}/enrollment` })),
    );
  }
  return { ok: true };
}

