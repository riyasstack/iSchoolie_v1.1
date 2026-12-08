/** Every institution relationship of the signed-in account, for the workspace switcher. */
import { prisma } from "../database/db";
import type { RequestContext } from "../auth/context";
import { mediaUrl } from "../services/graph";
import { activeMembership, platformRole } from "./access";

export async function myWorkspaces(ctx: RequestContext) {
  const where = { workspaceId: ctx.workspace.id };
  const inst = { select: { id: true, slug: true, name: true, status: true, logoMediaId: true } } as const;
  const [memberships, students, claims, guardians, applications, platform] = await Promise.all([
    prisma.institutionMembership.findMany({ where: { ...where, userId: ctx.actor.id, OR: [{ status: { in: ["INVITED", "REQUESTED", "SUSPENDED", "REJECTED"] } }, activeMembership()], institution: { status: { not: "REVOKED" } } }, include: { institution: inst }, orderBy: { createdAt: "asc" } }),
    prisma.studentRecord.findMany({ where: { ...where, userId: ctx.actor.id, institution: { status: { not: "REVOKED" } } }, include: { institution: inst } }),
    prisma.enrollmentClaim.findMany({ where: { ...where, userId: ctx.actor.id, status: { in: ["PENDING", "NEEDS_INFO", "REJECTED"] } }, include: { institution: inst }, orderBy: { createdAt: "desc" }, take: 10 }),
    prisma.guardianLink.findMany({ where: { ...where, guardianId: ctx.actor.id, status: { in: ["PENDING_REVIEW", "ACTIVE"] }, institution: { status: { not: "REVOKED" } } }, include: { institution: inst, student: { select: { fullName: true } } } }),
    prisma.institutionApplication.findMany({ where: { ...where, applicantId: ctx.actor.id, status: { notIn: ["APPROVED", "WITHDRAWN"] } }, orderBy: { updatedAt: "desc" }, take: 10 }),
    platformRole(ctx),
  ]);
  const i = (x: (typeof memberships)[number]["institution"]) => ({ id: x.id, slug: x.slug, name: x.name, status: x.status, logoUrl: mediaUrl(x.logoMediaId) });
  return {
    staff: memberships.map((m) => ({ id: m.id, status: m.status, title: m.title, note: m.status === "REJECTED" ? m.reviewNote : "", institution: i(m.institution) })),
    student: students.map((s) => ({ status: s.status, institution: i(s.institution) })),
    claims: claims.map((c) => ({ id: c.id, status: c.status, message: c.reviewMessage, institution: i(c.institution) })),
    // The child's name appears only once the link is verified.
    guardian: guardians.map((g) => ({ id: g.id, status: g.status, student: g.status === "ACTIVE" ? g.student.fullName : null, institution: i(g.institution) })),
    applications: applications.map((a) => ({ id: a.id, name: a.name || "Untitled application", status: a.status, kind: a.kind })),
    platform,
  };
}
