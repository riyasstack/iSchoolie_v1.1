/** What a class looks like to the people in it: shared by the staff, student and guardian workspaces. */
import { prisma } from "../database/db";
import type { RequestContext } from "../auth/context";
import { forbidden, notFound } from "../api/errors";
import { studentAllowsGuardian, type GuardianScope } from "@/lib/institutions";
import { activeMembership, classAbilities, namesOf, staffAccess } from "./access";

const current = { where: { endedAt: null }, take: 1 } as const;

/** The signed-in student's own record in one institution (approved, current, institution verified). */
export async function myStudentRecord(ctx: RequestContext, institutionId: string) {
  const s = await prisma.studentRecord.findFirst({
    where: { workspaceId: ctx.workspace.id, institutionId, userId: ctx.actor.id, status: "ACTIVE" },
    include: { institution: true, enrollments: current },
  });
  if (!s || s.institution.status === "REVOKED") throw notFound("That student workspace");
  if (s.institution.status !== "VERIFIED") throw forbidden("This institution is suspended, so its student workspace is paused.");
  return s;
}

/**
 * The signed-in guardian's link to one child, re-checked on every request: the link is active,
 * the student is current, the institution is verified and — once the student is an adult — the
 * student has agreed.
 */
export async function myGuardianLink(ctx: RequestContext, linkId: string) {
  const l = await prisma.guardianLink.findFirst({
    where: { workspaceId: ctx.workspace.id, id: linkId, guardianId: ctx.actor.id, status: "ACTIVE", student: { status: "ACTIVE" } },
    include: { institution: true, student: { include: { enrollments: current } } },
  });
  if (!l || l.institution.status === "REVOKED") throw notFound("That guardian workspace");
  if (l.institution.status !== "VERIFIED") throw forbidden("This institution is suspended, so guardian access is paused.");
  if (!studentAllowsGuardian(l.student.birthDate, l.studentConsentAt)) throw forbidden("This student is an adult. They need to agree before you can see their information.");
  return l;
}

/** Staff, student or guardian access to one class's shared material. */
export async function canReadClass(ctx: RequestContext, institutionId: string, classId: string, scope: GuardianScope): Promise<boolean> {
  const staff = await staffAccess(ctx, institutionId).catch(() => null);
  if (staff && classAbilities(staff, classId).read) return true;
  const student = await myStudentRecord(ctx, institutionId).catch(() => null);
  if (student?.enrollments[0]?.classId === classId) return true;
  const links = await prisma.guardianLink.findMany({ where: { workspaceId: ctx.workspace.id, institutionId, guardianId: ctx.actor.id, status: "ACTIVE", scopes: { has: scope } }, select: { id: true } });
  for (const { id } of links) {
    const link = await myGuardianLink(ctx, id).catch(() => null);
    if (link?.student.enrollments[0]?.classId === classId) return true;
  }
  return false;
}

export const classLabel = (c: { grade: string; section: string }) => `${c.grade} – ${c.section}`;

export async function classSummary(institutionId: string, classId: string) {
  const c = await prisma.classSection.findUniqueOrThrow({
    where: { institutionId_id: { institutionId, id: classId } },
    include: {
      year: true,
      program: { select: { name: true } },
      assignments: {
        where: { endedAt: null, membership: activeMembership() },
        include: { subject: { select: { name: true } }, membership: { select: { id: true, professionalName: true, user: { select: { displayName: true } } } } },
        orderBy: { startsAt: "asc" },
      },
    },
  });
  const teachers = c.assignments.map((a) => ({ id: a.id, membershipId: a.membershipId, kind: a.kind, name: a.membership.professionalName || a.membership.user.displayName, subject: a.subject?.name ?? null }));
  return { id: c.id, label: classLabel(c), grade: c.grade, section: c.section, status: c.status, year: c.year.name, program: c.program?.name ?? null, teachers };
}

export async function announcementsFor(ctx: RequestContext, institutionId: string, opts: { classIds: string[]; audiences: ("PUBLIC" | "STAFF" | "MEMBERS")[]; take?: number }) {
  const rows = await prisma.institutionAnnouncement.findMany({
    where: { workspaceId: ctx.workspace.id, institutionId, OR: [{ audience: { in: opts.audiences } }, { audience: "CLASS", classId: { in: opts.classIds } }] },
    include: { class: { select: { grade: true, section: true } } },
    orderBy: { createdAt: "desc" },
    take: opts.take ?? 50,
  });
  const names = await namesOf(ctx.workspace.id, rows.map((r) => r.authorId));
  return rows.map((r) => ({ id: r.id, audience: r.audience, classId: r.classId, className: r.class ? classLabel(r.class) : null, title: r.title, body: r.body, author: names.get(r.authorId) ?? "Staff", createdAt: r.createdAt.toISOString() }));
}

export async function resourcesFor(ctx: RequestContext, institutionId: string, classId: string) {
  const rows = await prisma.classResource.findMany({
    where: { workspaceId: ctx.workspace.id, institutionId, classId },
    include: { subject: { select: { name: true } }, file: { select: { id: true, name: true, bytes: true } } },
    orderBy: { createdAt: "desc" },
    take: 100,
  });
  return rows.map((r) => ({ id: r.id, title: r.title, description: r.description, url: r.url || null, subject: r.subject?.name ?? null, file: r.file, createdAt: r.createdAt.toISOString() }));
}
