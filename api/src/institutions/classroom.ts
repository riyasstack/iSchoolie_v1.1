/** What a class looks like to the people in it: shared by the staff, student and guardian workspaces. Ported from web/src/server/institutions/classroom.ts. */
import { and, asc, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import * as t from "../db/schema";
import { forbidden, notFound } from "../common/api-error";
import { studentAllowsGuardian, type GuardianScope } from "@ischoolie/shared/institutions";
import type { Scope } from "../social/scope";
import { classAbilities, namesOf, staffAccess } from "./access";

/** The current enrollment of a student (the old `enrollments: { where: { endedAt: null }, take: 1 }`). */
async function currentEnrollments(s: Scope, studentId: string) {
  return s.tx.select().from(t.studentEnrollment).where(and(eq(t.studentEnrollment.studentId, studentId), isNull(t.studentEnrollment.endedAt))).limit(1);
}

/** The signed-in student's own record in one institution (approved, current, institution verified). */
export async function myStudentRecord(s: Scope, institutionId: string) {
  const r = await s.tx.query.studentRecord.findFirst({
    where: and(eq(t.studentRecord.workspaceId, s.ctx.workspace.id), eq(t.studentRecord.institutionId, institutionId), eq(t.studentRecord.userId, s.ctx.actor.id), eq(t.studentRecord.status, "ACTIVE")),
    with: { institution: true },
  });
  if (!r || r.institution.status === "REVOKED") throw notFound("That student workspace");
  if (r.institution.status !== "VERIFIED") throw forbidden("This institution is suspended, so its student workspace is paused.");
  return { ...r, enrollments: await currentEnrollments(s, r.id) };
}

/**
 * The signed-in guardian's link to one child, re-checked on every request: the link is active,
 * the student is current, the institution is verified and — once the student is an adult — the
 * student has agreed.
 */
export async function myGuardianLink(s: Scope, linkId: string) {
  const l = await s.tx.query.guardianLink.findFirst({
    where: and(
      eq(t.guardianLink.workspaceId, s.ctx.workspace.id),
      eq(t.guardianLink.id, linkId),
      eq(t.guardianLink.guardianId, s.ctx.actor.id),
      eq(t.guardianLink.status, "ACTIVE"),
      sql`EXISTS (SELECT 1 FROM ${t.studentRecord} sr WHERE sr.id = ${t.guardianLink.studentId} AND sr.status = 'ACTIVE')`,
    ),
    with: { institution: true, student: true },
  });
  if (!l || l.institution.status === "REVOKED") throw notFound("That guardian workspace");
  if (l.institution.status !== "VERIFIED") throw forbidden("This institution is suspended, so guardian access is paused.");
  if (!studentAllowsGuardian(l.student.birthDate, l.studentConsentAt)) throw forbidden("This student is an adult. They need to agree before you can see their information.");
  return { ...l, student: { ...l.student, enrollments: await currentEnrollments(s, l.student.id) } };
}

/** Staff, student or guardian access to one class's shared material. */
export async function canReadClass(s: Scope, institutionId: string, classId: string, scope: GuardianScope): Promise<boolean> {
  const staff = await staffAccess(s, institutionId).catch(() => null);
  if (staff && classAbilities(staff, classId).read) return true;
  const student = await myStudentRecord(s, institutionId).catch(() => null);
  if (student?.enrollments[0]?.classId === classId) return true;
  const links = await s.tx
    .select({ id: t.guardianLink.id })
    .from(t.guardianLink)
    .where(
      and(
        eq(t.guardianLink.workspaceId, s.ctx.workspace.id),
        eq(t.guardianLink.institutionId, institutionId),
        eq(t.guardianLink.guardianId, s.ctx.actor.id),
        eq(t.guardianLink.status, "ACTIVE"),
        sql`${scope} = ANY(${t.guardianLink.scopes})`,
      ),
    );
  for (const { id } of links) {
    const link = await myGuardianLink(s, id).catch(() => null);
    if (link?.student.enrollments[0]?.classId === classId) return true;
  }
  return false;
}

export const classLabel = (c: { grade: string; section: string }) => `${c.grade} – ${c.section}`;

export async function classSummary(s: Scope, institutionId: string, classId: string) {
  const c = await s.tx.query.classSection.findFirst({
    where: and(eq(t.classSection.institutionId, institutionId), eq(t.classSection.id, classId)),
    with: { year: true, program: { columns: { name: true } } },
  });
  if (!c) throw notFound("That class");
  const assignments = await s.tx.query.teacherAssignment.findMany({
    where: and(
      eq(t.teacherAssignment.classId, classId),
      isNull(t.teacherAssignment.endedAt),
      sql`EXISTS (SELECT 1 FROM ${t.institutionMembership} im WHERE im.id = ${t.teacherAssignment.membershipId} AND im.status = 'ACTIVE' AND (im."expiresAt" IS NULL OR im."expiresAt" > ${new Date()}))`,
    ),
    with: { subject: { columns: { name: true } }, membership: { columns: { id: true, professionalName: true }, with: { user: { columns: { displayName: true } } } } },
    orderBy: [asc(t.teacherAssignment.startsAt)],
  });
  const teachers = assignments.map((a) => ({
    id: a.id,
    membershipId: a.membershipId,
    kind: a.kind,
    name: a.membership.professionalName || a.membership.user.displayName,
    subject: a.subject?.name ?? null,
  }));
  return { id: c.id, label: classLabel(c), grade: c.grade, section: c.section, status: c.status, year: c.year.name, program: c.program?.name ?? null, teachers };
}

export async function announcementsFor(s: Scope, institutionId: string, opts: { classIds: string[]; audiences: ("PUBLIC" | "STAFF" | "MEMBERS")[]; take?: number }) {
  const rows = await s.tx.query.institutionAnnouncement.findMany({
    where: and(
      eq(t.institutionAnnouncement.workspaceId, s.ctx.workspace.id),
      eq(t.institutionAnnouncement.institutionId, institutionId),
      or(
        opts.audiences.length ? inArray(t.institutionAnnouncement.audience, opts.audiences) : sql`false`,
        and(eq(t.institutionAnnouncement.audience, "CLASS"), opts.classIds.length ? inArray(t.institutionAnnouncement.classId, opts.classIds) : sql`false`),
      ),
    ),
    with: { class: { columns: { grade: true, section: true } } },
    orderBy: [desc(t.institutionAnnouncement.createdAt)],
    limit: opts.take ?? 50,
  });
  const names = await namesOf(s, rows.map((r) => r.authorId));
  return rows.map((r) => ({
    id: r.id,
    audience: r.audience,
    classId: r.classId,
    className: r.class ? classLabel(r.class) : null,
    title: r.title,
    body: r.body,
    author: names.get(r.authorId) ?? "Staff",
    createdAt: r.createdAt.toISOString(),
  }));
}

export async function resourcesFor(s: Scope, institutionId: string, classId: string) {
  const rows = await s.tx.query.classResource.findMany({
    where: and(eq(t.classResource.workspaceId, s.ctx.workspace.id), eq(t.classResource.institutionId, institutionId), eq(t.classResource.classId, classId)),
    with: { subject: { columns: { name: true } }, file: { columns: { id: true, name: true, bytes: true } } },
    orderBy: [desc(t.classResource.createdAt)],
    limit: 100,
  });
  return rows.map((r) => ({ id: r.id, title: r.title, description: r.description, url: r.url || null, subject: r.subject?.name ?? null, file: r.file ?? null, createdAt: r.createdAt.toISOString() }));
}

