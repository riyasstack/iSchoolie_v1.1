/** Every institution relationship of the signed-in account, for the workspace switcher. Ported from web/src/server/institutions/me.ts. */
import { and, asc, desc, eq, inArray, ne, notInArray, or } from "drizzle-orm";
import * as t from "../db/schema";
import { mediaUrl } from "../social/graph";
import type { Scope } from "../social/scope";
import { activeMembership, platformRole } from "./access";

const inst = { columns: { id: true, slug: true, name: true, status: true, logoMediaId: true } } as const;
type Inst = { id: string; slug: string; name: string; status: string; logoMediaId: string | null };

export async function myWorkspaces(s: Scope) {
  const ws = s.ctx.workspace.id;
  const me = s.ctx.actor.id;
  const notRevoked = (col: typeof t.institutionMembership.institutionId | typeof t.studentRecord.institutionId | typeof t.guardianLink.institutionId) =>
    inArray(col, s.tx.select({ id: t.institution.id }).from(t.institution).where(ne(t.institution.status, "REVOKED")));
  const memberships = await s.tx.query.institutionMembership.findMany({
    where: and(
      eq(t.institutionMembership.workspaceId, ws),
      eq(t.institutionMembership.userId, me),
      or(inArray(t.institutionMembership.status, ["INVITED", "REQUESTED", "SUSPENDED", "REJECTED"]), activeMembership()),
      notRevoked(t.institutionMembership.institutionId),
    ),
    with: { institution: inst },
    orderBy: [asc(t.institutionMembership.createdAt)],
  });
  const students = await s.tx.query.studentRecord.findMany({
    where: and(eq(t.studentRecord.workspaceId, ws), eq(t.studentRecord.userId, me), notRevoked(t.studentRecord.institutionId)),
    with: { institution: inst },
  });
  const claims = await s.tx.query.enrollmentClaim.findMany({
    where: and(eq(t.enrollmentClaim.workspaceId, ws), eq(t.enrollmentClaim.userId, me), inArray(t.enrollmentClaim.status, ["PENDING", "NEEDS_INFO", "REJECTED"])),
    with: { institution: inst },
    orderBy: [desc(t.enrollmentClaim.createdAt)],
    limit: 10,
  });
  const guardians = await s.tx.query.guardianLink.findMany({
    where: and(eq(t.guardianLink.workspaceId, ws), eq(t.guardianLink.guardianId, me), inArray(t.guardianLink.status, ["PENDING_REVIEW", "ACTIVE"]), notRevoked(t.guardianLink.institutionId)),
    with: { institution: inst, student: { columns: { fullName: true } } },
  });
  const applications = await s.tx
    .select()
    .from(t.institutionApplication)
    .where(and(eq(t.institutionApplication.workspaceId, ws), eq(t.institutionApplication.applicantId, me), notInArray(t.institutionApplication.status, ["APPROVED", "WITHDRAWN"])))
    .orderBy(desc(t.institutionApplication.updatedAt))
    .limit(10);
  const platform = await platformRole(s);
  const i = (x: Inst) => ({ id: x.id, slug: x.slug, name: x.name, status: x.status, logoUrl: mediaUrl(x.logoMediaId) });
  return {
    staff: memberships.map((m) => ({ id: m.id, status: m.status, title: m.title, note: m.status === "REJECTED" ? m.reviewNote : "", institution: i(m.institution) })),
    student: students.map((x) => ({ status: x.status, institution: i(x.institution) })),
    claims: claims.map((c) => ({ id: c.id, status: c.status, message: c.reviewMessage, institution: i(c.institution) })),
    // The child's name appears only once the link is verified.
    guardian: guardians.map((g) => ({ id: g.id, status: g.status, student: g.status === "ACTIVE" ? g.student.fullName : null, institution: i(g.institution) })),
    applications: applications.map((a) => ({ id: a.id, name: a.name || "Untitled application", status: a.status, kind: a.kind })),
    platform,
  };
}
