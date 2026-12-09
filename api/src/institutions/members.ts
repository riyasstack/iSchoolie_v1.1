/** Institution profile, staff membership and role grants. Ported from web/src/server/institutions/members.ts. */
import type { z } from "zod";
import { and, count, desc, eq, inArray, isNull, lt, ne, notInArray, sql } from "drizzle-orm";
import * as t from "../db/schema";
import type { Tx } from "../db/tx";
import { ApiError, forbidden, invalid, notFound } from "../common/api-error";
import { mediaUrl, toUserDTO, userCard } from "../social/graph";
import { rid } from "../social/posts";
import type { Scope } from "../social/scope";
import { permissionsOf, ROLE_TEMPLATES, type RoleKey } from "@ischoolie/shared/institutions";
import type { institutionProfileSchema, inviteMemberSchema, membershipRequestSchema } from "@ischoolie/shared/institutions";
import { activeMembership, can, changed, day, namesOf, need, record, staffAccess, staffWith, type StaffAccess } from "./access";

const REOPENABLE = ["REJECTED", "DECLINED", "REVOKED", "LEFT"] as const;
const home = (id: string) => `/workspace/institution/${id}`;
const isExpired = (m: { status: string; expiresAt: Date | null }) => m.status === "ACTIVE" && !!m.expiresAt && m.expiresAt <= new Date();
type MembershipStatus = (typeof t.institutionMembership.$inferSelect)["status"];

/** Serializes changes to who runs an institution, so two requests can't remove the last owner. */
const lockInstitution = (tx: Tx, id: string) => tx.execute(sql`SELECT "id" FROM "Institution" WHERE "id" = ${id} FOR UPDATE`);

async function assertOwnerRemains(tx: Tx, institutionId: string) {
  const [{ n }] = (await tx
    .select({ n: count() })
    .from(t.institutionMembership)
    .where(
      and(
        eq(t.institutionMembership.institutionId, institutionId),
        activeMembership(),
        sql`EXISTS (SELECT 1 FROM ${t.institutionRoleGrant} g WHERE g."membershipId" = ${t.institutionMembership.id} AND g.role = 'OWNER')`,
      ),
    )) as [{ n: number }];
  if (!Number(n)) throw invalid("An institution needs at least one owner. Make someone else an owner first.");
}

/** Roles that carry institution-wide access can only be granted by someone who manages roles. */
function assertMayGrant(a: StaffAccess, roles: readonly RoleKey[]) {
  if (permissionsOf(roles).size && !can(a, "institution.roles.manage")) throw forbidden("Only an institution owner can grant roles with institution-wide access.");
}

/** Institution images (logo, cover) must be the person's own uploads for that purpose. */
export async function assertOwnImage(s: Scope, ids: (string | null | undefined)[]) {
  for (const id of ids) {
    if (!id) continue;
    const [m] = await s.tx
      .select({ id: t.mediaAsset.id })
      .from(t.mediaAsset)
      .where(and(eq(t.mediaAsset.workspaceId, s.ctx.workspace.id), eq(t.mediaAsset.id, id), eq(t.mediaAsset.ownerId, s.ctx.actor.id), eq(t.mediaAsset.scope, "INSTITUTION")))
      .limit(1);
    if (!m) throw invalid("Upload the image again.");
  }
}

async function setRoleGrants(s: Scope, institutionId: string, membershipId: string, roles: readonly RoleKey[]) {
  await s.tx
    .delete(t.institutionRoleGrant)
    .where(and(eq(t.institutionRoleGrant.membershipId, membershipId), roles.length ? notInArray(t.institutionRoleGrant.role, [...roles]) : undefined));
  if (roles.length) {
    await s.tx
      .insert(t.institutionRoleGrant)
      .values(roles.map((role) => ({ workspaceId: s.ctx.workspace.id, institutionId, membershipId, role, grantedById: s.ctx.actor.id })))
      .onConflictDoNothing();
  }
}

async function endAccess(tx: Tx, membershipId: string) {
  await tx.delete(t.institutionRoleGrant).where(eq(t.institutionRoleGrant.membershipId, membershipId));
  await tx.update(t.teacherAssignment).set({ endedAt: new Date() }).where(and(eq(t.teacherAssignment.membershipId, membershipId), isNull(t.teacherAssignment.endedAt)));
}

const membershipOf = (s: Scope, institutionId: string, userId: string) =>
  s.tx
    .select()
    .from(t.institutionMembership)
    .where(and(eq(t.institutionMembership.institutionId, institutionId), eq(t.institutionMembership.userId, userId)))
    .limit(1)
    .then((r) => r[0]);

/** A guarded status change: only from the status we read (someone else may have acted first). */
const updateFrom = (s: Scope, id: string, from: MembershipStatus | MembershipStatus[], data: Partial<typeof t.institutionMembership.$inferInsert>) =>
  s.tx
    .update(t.institutionMembership)
    .set({ ...data, updatedAt: new Date() })
    .where(and(eq(t.institutionMembership.id, id), Array.isArray(from) ? inArray(t.institutionMembership.status, from) : eq(t.institutionMembership.status, from)));

// ------------------------------------------------------------------ workspace & profile

export async function workspaceInfo(s: Scope, institutionId: string) {
  const a = await staffAccess(s, institutionId);
  const i = (await s.tx.query.institution.findFirst({ where: eq(t.institution.id, institutionId), with: { officialUser: { columns: { id: true, handle: true } } } }))!;
  const years = await s.tx
    .select({ id: t.academicYear.id, name: t.academicYear.name, isCurrent: t.academicYear.isCurrent })
    .from(t.academicYear)
    .where(eq(t.academicYear.institutionId, institutionId))
    .orderBy(desc(t.academicYear.startsOn));
  return {
    id: i.id, slug: i.slug, name: i.name, type: i.type, status: i.status, legalName: i.legalName, city: i.city, state: i.state, country: i.country,
    logoUrl: mediaUrl(i.logoMediaId), coverUrl: mediaUrl(i.coverMediaId),
    profile: {
      description: i.description, website: i.website, publicEmail: i.publicEmail, publicPhone: i.publicPhone, programsOffered: i.programsOffered ?? [],
      acceptsStaffRequests: i.acceptsStaffRequests, acceptsEnrollmentClaims: i.acceptsEnrollmentClaims,
    },
    official: i.officialUser ? { handle: i.officialUser.handle, mine: i.officialUser.id === s.ctx.actor.id } : null,
    verifiedAt: i.verifiedAt.toISOString(),
    years,
    membershipId: a.membershipId,
    roles: a.roles,
    permissions: [...a.permissions],
    classTeacherOf: [...a.classes].filter(([, k]) => k.has("CLASS_TEACHER")).map(([id]) => id),
    teaches: a.classes.size,
  };
}

export async function updateProfile(s: Scope, institutionId: string, data: z.infer<typeof institutionProfileSchema>) {
  const a = await staffAccess(s, institutionId, { write: true });
  need(a, "institution.profile.update");
  const [now] = await s.tx.select({ logoMediaId: t.institution.logoMediaId, coverMediaId: t.institution.coverMediaId }).from(t.institution).where(eq(t.institution.id, institutionId));
  await assertOwnImage(s, [data.logoMediaId !== now!.logoMediaId ? data.logoMediaId : null, data.coverMediaId !== now!.coverMediaId ? data.coverMediaId : null]);
  await s.tx.update(t.institution).set({ ...data, updatedAt: new Date() }).where(eq(t.institution.id, institutionId));
  await record(s.tx, s.ctx, { institutionId, action: "profile.update", target: ["institution", institutionId], summary: "Updated the public profile" });
  return workspaceInfo(s, institutionId);
}

/**
 * The institution's official iSchoolie account: its posts appear on the institution page and it
 * carries the verified badge. People can only link the account they are signed in with.
 */
export async function setOfficialAccount(s: Scope, institutionId: string, link: boolean) {
  const a = await staffAccess(s, institutionId, { write: true });
  need(a, "institution.profile.update");
  const [taken] = link
    ? await s.tx
        .select({ id: t.institution.id })
        .from(t.institution)
        .where(and(eq(t.institution.workspaceId, s.ctx.workspace.id), eq(t.institution.officialUserId, s.ctx.actor.id), ne(t.institution.id, institutionId)))
        .limit(1)
    : [];
  if (taken) throw new ApiError("CONFLICT", "Your account already represents another institution.");
  await s.tx.update(t.institution).set({ officialUserId: link ? s.ctx.actor.id : null, updatedAt: new Date() }).where(eq(t.institution.id, institutionId));
  await record(s.tx, s.ctx, {
    institutionId,
    action: link ? "official_account.link" : "official_account.unlink",
    target: ["user", s.ctx.actor.id],
    summary: link ? `Made @${s.ctx.actor.handle} the official account` : "Removed the official account",
  });
  return workspaceInfo(s, institutionId);
}

// ------------------------------------------------------------------ joining

export async function requestMembership(s: Scope, slug: string, data: z.infer<typeof membershipRequestSchema>) {
  await s.limit(`inst-join:${s.ctx.actor.id}`, 20, 86400, "You’ve sent many requests today. Try again tomorrow.");
  const [inst] = await s.tx.select().from(t.institution).where(and(eq(t.institution.workspaceId, s.ctx.workspace.id), eq(t.institution.slug, slug), eq(t.institution.status, "VERIFIED"))).limit(1);
  if (!inst) throw notFound("That institution");
  if (!inst.acceptsStaffRequests) throw forbidden("This institution adds staff by invitation only.");
  const old = await membershipOf(s, inst.id, s.ctx.actor.id);
  const fields = { ...data, status: "REQUESTED" as const, invitedById: null, reviewedById: null, reviewNote: "", endedAt: null, expiresAt: null };
  let id: string;
  if (!old) {
    id = rid();
    await s.tx.insert(t.institutionMembership).values({ id, workspaceId: s.ctx.workspace.id, institutionId: inst.id, userId: s.ctx.actor.id, ...fields, updatedAt: new Date() });
  } else {
    if (!isExpired(old) && !REOPENABLE.includes(old.status as never))
      throw new ApiError("CONFLICT", old.status === "INVITED" ? "You already have an invitation. Accept it from your workspaces." : "You already have a membership or request here.");
    id = old.id;
    changed(await updateFrom(s, id, old.status, fields));
    // Whatever access the person had before has ended; a new approval decides again.
    await endAccess(s.tx, id);
  }
  const reviewers = await staffWith(s.tx, inst.id, "institution.members.approve");
  await record(s.tx, s.ctx, {
    institutionId: inst.id,
    action: "membership.request",
    target: ["membership", id],
    summary: `${data.professionalName} asked to join as ${data.title}`,
    notify: [
      ...reviewers.map((userId) => ({ userId, text: `New staff request at ${inst.name}`, href: `${home(inst.id)}/members` })),
      { userId: s.ctx.actor.id, text: `Your request to join ${inst.name} was sent.`, href: "/workspace" },
    ],
  });
  return { status: "REQUESTED" };
}

export async function inviteMember(s: Scope, institutionId: string, d: z.infer<typeof inviteMemberSchema>) {
  const a = await staffAccess(s, institutionId, { write: true });
  need(a, "institution.members.invite");
  assertMayGrant(a, d.roles);
  await s.limit(`inst-invite:${institutionId}`, 200, 86400, "This institution has sent many invitations today. Try again tomorrow.");
  const [user] = await s.tx.select().from(t.user).where(and(eq(t.user.workspaceId, s.ctx.workspace.id), eq(t.user.handleLower, d.handle.toLowerCase()))).limit(1);
  if (!user || user.suspended) throw notFound("That iSchoolie account");
  const expiresAt = d.expiresOn ? new Date(`${d.expiresOn}T23:59:59Z`) : null;
  if (expiresAt && expiresAt <= new Date()) throw invalid("Choose an end date in the future.");
  const old = await membershipOf(s, institutionId, user.id);
  const fields = { status: "INVITED" as const, title: d.title, invitedById: s.ctx.actor.id, reviewedById: s.ctx.actor.id, reviewNote: "", endedAt: null, expiresAt };
  let id: string;
  if (!old) {
    id = rid();
    await s.tx.insert(t.institutionMembership).values({ id, workspaceId: s.ctx.workspace.id, institutionId, userId: user.id, ...fields, updatedAt: new Date() });
  } else {
    if (!isExpired(old) && !REOPENABLE.includes(old.status as never))
      throw new ApiError("CONFLICT", old.status === "REQUESTED" ? `@${user.handle} already asked to join. Review their request instead.` : `@${user.handle} already has a membership or invitation.`);
    id = old.id;
    changed(await updateFrom(s, id, old.status, fields));
    await endAccess(s.tx, id);
  }
  await setRoleGrants(s, institutionId, id, d.roles);
  await record(s.tx, s.ctx, {
    institutionId,
    action: "membership.invite",
    target: ["membership", id],
    summary: `Invited @${user.handle} as ${d.title}`,
    notify: [{ userId: user.id, text: `${a.institution.name} invited you to join its staff.`, href: "/workspace" }],
  });
  return listMembers(s, institutionId);
}

/** The person themself: accept or decline an invitation, cancel a request, or leave. */
export async function respondMembership(s: Scope, membershipId: string, action: "accept" | "decline" | "cancel" | "leave") {
  const m = await s.tx.query.institutionMembership.findFirst({
    where: and(eq(t.institutionMembership.workspaceId, s.ctx.workspace.id), eq(t.institutionMembership.id, membershipId), eq(t.institutionMembership.userId, s.ctx.actor.id)),
    with: { institution: { columns: { id: true, name: true, status: true } }, user: { columns: { displayName: true } } },
  });
  if (!m) throw notFound("That membership");
  const inst = m.institution;
  if (action === "accept" && inst.status !== "VERIFIED") throw forbidden("This institution isn’t verified right now.");
  const { from, to, verb } = {
    accept: { from: "INVITED", to: "ACTIVE", verb: "accepted the invitation" },
    decline: { from: "INVITED", to: "DECLINED", verb: "declined the invitation" },
    cancel: { from: "REQUESTED", to: "LEFT", verb: "withdrew their request" },
    leave: { from: "ACTIVE", to: "LEFT", verb: "left" },
  }[action] as { from: "INVITED" | "REQUESTED" | "ACTIVE"; to: "ACTIVE" | "DECLINED" | "LEFT"; verb: string };
  await lockInstitution(s.tx, inst.id);
  const now = new Date();
  // Who reviews requests, asked before leaving (the database function answers only for members).
  const admins = action === "cancel" ? [] : await staffWith(s.tx, inst.id, "institution.members.approve");
  changed(await updateFrom(s, m.id, from, to === "ACTIVE" ? { status: to, startedAt: now, endedAt: null } : { status: to, endedAt: now }));
  if (to !== "ACTIVE") await endAccess(s.tx, m.id);
  if (action === "leave") await assertOwnerRemains(s.tx, inst.id);
  await record(s.tx, s.ctx, {
    institutionId: inst.id,
    action: `membership.${action}`,
    target: ["membership", m.id],
    summary: `${m.user.displayName} ${verb}`,
    notify: admins.filter((u) => u !== s.ctx.actor.id).map((userId) => ({ userId, text: `${m.user.displayName} ${verb} (${inst.name}).`, href: `${home(inst.id)}/members` })),
  });
  return { status: to };
}

// ------------------------------------------------------------------ managing staff

export async function listMembers(s: Scope, institutionId: string) {
  const a = await staffAccess(s, institutionId);
  need(a, "institution.members.read");
  const rows = await s.tx.query.institutionMembership.findMany({
    where: and(eq(t.institutionMembership.workspaceId, s.ctx.workspace.id), eq(t.institutionMembership.institutionId, institutionId)),
    with: { user: userCard, roles: { columns: { role: true } } },
    orderBy: [desc(t.institutionMembership.createdAt)],
    limit: 1000,
  });
  const review = can(a, "institution.members.approve");
  return rows.map((m) => ({
    id: m.id,
    user: toUserDTO(m.user),
    status: isExpired(m) ? ("EXPIRED" as const) : m.status,
    title: m.title,
    professionalName: m.professionalName,
    subjects: m.subjects ?? [],
    // What applicants wrote about themselves is for the people who decide.
    application: review ? { qualifications: m.qualifications, experience: m.experience, message: m.message, note: m.reviewNote } : null,
    roles: m.roles.map((r) => r.role as RoleKey).filter((r) => r in ROLE_TEMPLATES),
    startedAt: m.startedAt?.toISOString() ?? null,
    expiresOn: day(m.expiresAt),
    isMe: m.userId === s.ctx.actor.id,
  }));
}

async function targetMember(s: Scope, a: StaffAccess, membershipId: string) {
  const m = await s.tx.query.institutionMembership.findFirst({
    where: and(eq(t.institutionMembership.workspaceId, s.ctx.workspace.id), eq(t.institutionMembership.institutionId, a.institution.id), eq(t.institutionMembership.id, membershipId)),
    with: { roles: true, user: { columns: { displayName: true } } },
  });
  if (!m) throw notFound("That member");
  if (m.userId === s.ctx.actor.id) throw forbidden("You can’t change your own membership. Ask another administrator.");
  if (m.roles.some((r) => r.role === "OWNER") && !can(a, "institution.roles.manage")) throw forbidden("Only an owner can change another owner’s membership.");
  return m;
}

export async function reviewMember(s: Scope, institutionId: string, membershipId: string, d: { approve: boolean; roles: RoleKey[]; note: string }) {
  const a = await staffAccess(s, institutionId, { write: true });
  need(a, "institution.members.approve");
  assertMayGrant(a, d.roles);
  const m = await targetMember(s, a, membershipId);
  changed(
    await updateFrom(s, m.id, "REQUESTED", {
      status: d.approve ? "ACTIVE" : "REJECTED",
      reviewedById: s.ctx.actor.id,
      reviewNote: d.note,
      ...(d.approve ? { startedAt: new Date(), endedAt: null } : { endedAt: new Date() }),
    }),
  );
  if (d.approve) await setRoleGrants(s, institutionId, m.id, d.roles);
  await record(s.tx, s.ctx, {
    institutionId,
    action: d.approve ? "membership.approve" : "membership.reject",
    target: ["membership", m.id],
    summary: `${d.approve ? "Approved" : "Rejected"} ${m.user.displayName}’s request`,
    notify: [{ userId: m.userId, text: d.approve ? `You’re now a member of ${a.institution.name}.` : `${a.institution.name} didn’t approve your request to join.`, href: d.approve ? home(institutionId) : "/workspace" }],
  });
  return listMembers(s, institutionId);
}

export async function setMemberRoles(s: Scope, institutionId: string, membershipId: string, roles: RoleKey[]) {
  const a = await staffAccess(s, institutionId, { write: true });
  need(a, "institution.roles.manage");
  const m = await targetMember(s, a, membershipId);
  if (!["ACTIVE", "INVITED"].includes(m.status)) throw invalid("Only current members can hold roles.");
  await lockInstitution(s.tx, institutionId);
  await setRoleGrants(s, institutionId, m.id, roles);
  await assertOwnerRemains(s.tx, institutionId);
  const label = roles.map((r) => ROLE_TEMPLATES[r].label).join(", ") || "no roles";
  await record(s.tx, s.ctx, {
    institutionId,
    action: "membership.roles",
    target: ["membership", m.id],
    summary: `Changed ${m.user.displayName}’s roles to ${label}`,
    notify: m.status === "ACTIVE" ? [{ userId: m.userId, text: `Your roles at ${a.institution.name} changed.`, href: home(institutionId) }] : [],
  });
  return listMembers(s, institutionId);
}

export async function setMemberStatus(s: Scope, institutionId: string, membershipId: string, action: "suspend" | "reinstate" | "revoke", note: string) {
  const a = await staffAccess(s, institutionId, { write: true });
  need(a, "institution.members.revoke");
  const m = await targetMember(s, a, membershipId);
  const { from, to, done } = {
    suspend: { from: ["ACTIVE"], to: "SUSPENDED", done: "suspended" },
    reinstate: { from: ["SUSPENDED"], to: "ACTIVE", done: "reinstated" },
    revoke: { from: ["ACTIVE", "SUSPENDED", "INVITED"], to: "REVOKED", done: "ended" },
  }[action] as { from: ("ACTIVE" | "SUSPENDED" | "INVITED")[]; to: "ACTIVE" | "SUSPENDED" | "REVOKED"; done: string };
  await lockInstitution(s.tx, institutionId);
  changed(await updateFrom(s, m.id, from, { status: to, reviewedById: s.ctx.actor.id, reviewNote: note, ...(to === "REVOKED" ? { endedAt: new Date() } : {}) }));
  if (to === "REVOKED") await endAccess(s.tx, m.id);
  await assertOwnerRemains(s.tx, institutionId);
  await record(s.tx, s.ctx, {
    institutionId,
    action: `membership.${action}`,
    target: ["membership", m.id],
    summary: `${m.user.displayName}’s membership was ${done}${note ? `: ${note}` : ""}`,
    notify: [{ userId: m.userId, text: `Your membership at ${a.institution.name} was ${done}.`, href: "/workspace" }],
  });
  return listMembers(s, institutionId);
}

export async function auditLog(s: Scope, institutionId: string, cursor?: string) {
  const a = await staffAccess(s, institutionId);
  need(a, "institution.audit.read");
  const rows = await s.tx
    .select()
    .from(t.auditEvent)
    .where(and(eq(t.auditEvent.workspaceId, s.ctx.workspace.id), eq(t.auditEvent.institutionId, institutionId), cursor ? lt(t.auditEvent.createdAt, new Date(cursor)) : undefined))
    .orderBy(desc(t.auditEvent.createdAt))
    .limit(50);
  const names = await namesOf(s, rows.map((r) => r.actorId));
  return {
    // "institution.*" actions are iSchoolie's decisions; its reviewers aren't named.
    items: rows.map((r) => ({ id: r.id, action: r.action, summary: r.summary, by: r.action.startsWith("institution.") ? "iSchoolie" : (names.get(r.actorId) ?? "Former member"), createdAt: r.createdAt.toISOString() })),
    nextCursor: rows.length === 50 ? rows[49]!.createdAt.toISOString() : null,
  };
}
