/** Public institution discovery. Only verified institutions appear, and only their public fields. */
import { prisma } from "../database/db";
import type { RequestContext } from "../auth/context";
import { notFound } from "../api/errors";
import { isMember } from "../auth/viewer";
import { mediaUrl } from "../services/graph";
import { announcementsFor } from "./classroom";
import type { InstitutionTypeKey } from "@/lib/institutions";

const PAGE = 24;

export async function listInstitutions(ctx: RequestContext, f: { q: string; type?: InstitutionTypeKey; city: string; state: string; program: string; cursor?: string }) {
  const like = (s: string) => ({ contains: s.trim(), mode: "insensitive" as const });
  const offset = Math.max(0, Number.parseInt(f.cursor ?? "0", 10) || 0);
  const rows = await prisma.institution.findMany({
    where: {
      workspaceId: ctx.workspace.id,
      status: "VERIFIED",
      ...(f.q.trim() ? { nameLower: { contains: f.q.trim().toLowerCase() } } : {}),
      ...(f.type ? { type: f.type } : {}),
      ...(f.city.trim() ? { city: like(f.city) } : {}),
      ...(f.state.trim() ? { state: like(f.state) } : {}),
      ...(f.program.trim() ? { programsOffered: { has: f.program.trim() } } : {}),
    },
    orderBy: [{ nameLower: "asc" }, { id: "asc" }],
    skip: offset,
    take: PAGE + 1,
  });
  return { items: rows.slice(0, PAGE).map(card), nextCursor: rows.length > PAGE ? String(offset + PAGE) : null };
}

type Row = Awaited<ReturnType<typeof prisma.institution.findFirstOrThrow>>;
const card = (i: Row) => ({
  id: i.id, slug: i.slug, name: i.name, type: i.type, city: i.city, state: i.state, country: i.country,
  description: i.description, website: i.website || null, logoUrl: mediaUrl(i.logoMediaId), verified: i.status === "VERIFIED",
});

export async function publicInstitution(ctx: RequestContext, slug: string) {
  const i = await prisma.institution.findUnique({ where: { workspaceId_slug: { workspaceId: ctx.workspace.id, slug } }, include: { officialUser: { select: { handle: true, suspended: true } } } });
  if (!i || i.status !== "VERIFIED") throw notFound("That institution");
  const me = isMember(ctx) ? ctx.actor.id : null;
  const [announcements, membership, student, claim] = await Promise.all([
    announcementsFor(ctx, i.id, { classIds: [], audiences: ["PUBLIC"], take: 20 }),
    me ? prisma.institutionMembership.findUnique({ where: { institutionId_userId: { institutionId: i.id, userId: me } }, select: { status: true, expiresAt: true } }) : null,
    me ? prisma.studentRecord.findUnique({ where: { institutionId_userId: { institutionId: i.id, userId: me } }, select: { id: true } }) : null,
    me ? prisma.enrollmentClaim.findFirst({ where: { institutionId: i.id, userId: me, status: { in: ["PENDING", "NEEDS_INFO"] } }, select: { status: true } }) : null,
  ]);
  return {
    ...card(i),
    coverUrl: mediaUrl(i.coverMediaId),
    email: i.publicEmail || null,
    phone: i.publicPhone || null,
    programs: i.programsOffered,
    officialHandle: i.officialUser && !i.officialUser.suspended ? i.officialUser.handle : null,
    announcements,
    verifiedAt: i.verifiedAt.toISOString(),
    acceptsStaffRequests: i.acceptsStaffRequests,
    acceptsEnrollmentClaims: i.acceptsEnrollmentClaims,
    viewer: {
      membership: membership ? (membership.status === "ACTIVE" && membership.expiresAt && membership.expiresAt <= new Date() ? "EXPIRED" : membership.status) : null,
      student: !!student,
      claim: claim?.status ?? null,
    },
  };
}
