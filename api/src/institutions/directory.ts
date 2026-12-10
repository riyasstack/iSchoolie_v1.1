/** Public institution discovery: only verified institutions, only their public fields. Ported from web/src/server/institutions/directory.ts. */
import { and, asc, eq, ilike, inArray, sql } from "drizzle-orm";
import * as t from "../db/schema";
import { notFound } from "../common/api-error";
import { mediaUrl } from "../social/graph";
import { likeEscape } from "../social/messages";
import type { Scope } from "../social/scope";
import type { InstitutionTypeKey } from "@ischoolie/shared/institutions";
import { announcementsFor } from "./classroom";

const PAGE = 24;

export async function listInstitutions(s: Scope, f: { q: string; type?: InstitutionTypeKey; city: string; state: string; program: string; cursor?: string }) {
  const like = (v: string) => `%${likeEscape(v.trim())}%`;
  const offset = Math.max(0, Number.parseInt(f.cursor ?? "0", 10) || 0);
  const rows = await s.tx
    .select()
    .from(t.institution)
    .where(
      and(
        eq(t.institution.workspaceId, s.ctx.workspace.id),
        eq(t.institution.status, "VERIFIED"),
        f.q.trim() ? sql`${t.institution.nameLower} LIKE ${like(f.q.toLowerCase())}` : undefined,
        f.type ? eq(t.institution.type, f.type) : undefined,
        f.city.trim() ? ilike(t.institution.city, like(f.city)) : undefined,
        f.state.trim() ? ilike(t.institution.state, like(f.state)) : undefined,
        f.program.trim() ? sql`${f.program.trim()} = ANY(${t.institution.programsOffered})` : undefined,
      ),
    )
    .orderBy(asc(t.institution.nameLower), asc(t.institution.id))
    .offset(offset)
    .limit(PAGE + 1);
  return { items: rows.slice(0, PAGE).map(card), nextCursor: rows.length > PAGE ? String(offset + PAGE) : null };
}

type Row = typeof t.institution.$inferSelect;
const card = (i: Row) => ({
  id: i.id,
  slug: i.slug,
  name: i.name,
  type: i.type,
  city: i.city,
  state: i.state,
  country: i.country,
  description: i.description,
  website: i.website || null,
  logoUrl: mediaUrl(i.logoMediaId),
  verified: i.status === "VERIFIED",
});

export async function publicInstitution(s: Scope, slug: string) {
  const i = await s.tx.query.institution.findFirst({
    where: and(eq(t.institution.workspaceId, s.ctx.workspace.id), eq(t.institution.slug, slug)),
    with: { officialUser: { columns: { handle: true, suspended: true } } },
  });
  if (!i || i.status !== "VERIFIED") throw notFound("That institution");
  const me = s.ctx.member ? s.ctx.actor.id : null;
  const announcements = await announcementsFor(s, i.id, { classIds: [], audiences: ["PUBLIC"], take: 20 });
  const [membership] = me
    ? await s.tx
        .select({ status: t.institutionMembership.status, expiresAt: t.institutionMembership.expiresAt })
        .from(t.institutionMembership)
        .where(and(eq(t.institutionMembership.institutionId, i.id), eq(t.institutionMembership.userId, me)))
        .limit(1)
    : [];
  const [student] = me
    ? await s.tx.select({ id: t.studentRecord.id }).from(t.studentRecord).where(and(eq(t.studentRecord.institutionId, i.id), eq(t.studentRecord.userId, me))).limit(1)
    : [];
  const [claim] = me
    ? await s.tx
        .select({ status: t.enrollmentClaim.status })
        .from(t.enrollmentClaim)
        .where(and(eq(t.enrollmentClaim.institutionId, i.id), eq(t.enrollmentClaim.userId, me), inArray(t.enrollmentClaim.status, ["PENDING", "NEEDS_INFO"])))
        .limit(1)
    : [];
  return {
    ...card(i),
    coverUrl: mediaUrl(i.coverMediaId),
    email: i.publicEmail || null,
    phone: i.publicPhone || null,
    programs: i.programsOffered ?? [],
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
