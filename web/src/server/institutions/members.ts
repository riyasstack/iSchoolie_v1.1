/** Institution profile, staff membership and role grants. */
import type { z } from "zod";
import { prisma, type Db, type Tx } from "../database/db";
import type { RequestContext } from "../auth/context";
import { AppError, forbidden, invalid, notFound } from "../api/errors";
import { rateLimit } from "../api/ratelimit";
import { mediaUrl, toUserDTO, userSelect } from "../services/graph";
import { permissionsOf, ROLE_TEMPLATES } from "@/lib/institutions";
import type { institutionProfileSchema, inviteMemberSchema, membershipRequestSchema, RoleKey } from "@/lib/institutions";
import { activeMembership, can, changed, day, namesOf, need, record, staffAccess, staffWith, type StaffAccess } from "./access";
import { assertOwnImage } from "./applications";

const REOPENABLE = ["REJECTED", "DECLINED", "REVOKED", "LEFT"] as const;
const home = (id: string) => `/workspace/institution/${id}`;
const isExpired = (m: { status: string; expiresAt: Date | null }) => m.status === "ACTIVE" && !!m.expiresAt && m.expiresAt <= new Date();

/** Serializes changes to who runs an institution, so two requests can't remove the last owner. */
const lockInstitution = (tx: Tx, id: string) => tx.$queryRaw`SELECT "id" FROM "Institution" WHERE "id" = ${id} FOR UPDATE`;

async function assertOwnerRemains(tx: Tx, institutionId: string) {
  const owners = await tx.institutionMembership.count({ where: { institutionId, ...activeMembership(), roles: { some: { role: "OWNER" } } } });
  if (!owners) throw invalid("An institution needs at least one owner. Make someone else an owner first.");
}

/** Roles that carry institution-wide access can only be granted by someone who manages roles. */
function assertMayGrant(a: StaffAccess, roles: readonly RoleKey[]) {
  if (permissionsOf(roles).size && !can(a, "institution.roles.manage")) throw forbidden("Only an institution owner can grant roles with institution-wide access.");
}

async function setRoleGrants(db: Db, ctx: RequestContext, institutionId: string, membershipId: string, roles: readonly RoleKey[]) {
  await db.institutionRoleGrant.deleteMany({ where: { membershipId, role: { notIn: [...roles] } } });
  await db.institutionRoleGrant.createMany({ data: roles.map((role) => ({ workspaceId: ctx.workspace.id, institutionId, membershipId, role, grantedById: ctx.actor.id })), skipDuplicates: true });
}

async function endAccess(tx: Tx, membershipId: string) {
  await tx.institutionRoleGrant.deleteMany({ where: { membershipId } });
  await tx.teacherAssignment.updateMany({ where: { membershipId, endedAt: null }, data: { endedAt: new Date() } });
}

// ------------------------------------------------------------------ workspace & profile

export async function workspaceInfo(ctx: RequestContext, institutionId: string) {
  const a = await staffAccess(ctx, institutionId);
  const [i, years] = await Promise.all([
    prisma.institution.findUniqueOrThrow({ where: { id: institutionId }, include: { officialUser: { select: { id: true, handle: true } } } }),
    prisma.academicYear.findMany({ where: { institutionId }, orderBy: { startsOn: "desc" }, select: { id: true, name: true, isCurrent: true } }),
  ]);
  return {
    id: i.id, slug: i.slug, name: i.name, type: i.type, status: i.status, legalName: i.legalName, city: i.city, state: i.state, country: i.country,
    logoUrl: mediaUrl(i.logoMediaId), coverUrl: mediaUrl(i.coverMediaId),
    profile: {
      description: i.description, website: i.website, publicEmail: i.publicEmail, publicPhone: i.publicPhone, programsOffered: i.programsOffered,
      acceptsStaffRequests: i.acceptsStaffRequests, acceptsEnrollmentClaims: i.acceptsEnrollmentClaims,
    },
    official: i.officialUser ? { handle: i.officialUser.handle, mine: i.officialUser.id === ctx.actor.id } : null,
    verifiedAt: i.verifiedAt.toISOString(),
    years,
    membershipId: a.membershipId,
    roles: a.roles,
    permissions: [...a.permissions],
    classTeacherOf: [...a.classes].filter(([, k]) => k.has("CLASS_TEACHER")).map(([id]) => id),
    teaches: a.classes.size,
  };
}
export type WorkspaceInfo = Awaited<ReturnType<typeof workspaceInfo>>;

export async function updateProfile(ctx: RequestContext, institutionId: string, data: z.infer<typeof institutionProfileSchema>) {
  const a = await staffAccess(ctx, institutionId, { write: true });
  need(a, "institution.profile.update");
  const now = await prisma.institution.findUniqueOrThrow({ where: { id: institutionId }, select: { logoMediaId: true, coverMediaId: true } });
  await assertOwnImage(ctx, [data.logoMediaId !== now.logoMediaId ? data.logoMediaId : null, data.coverMediaId !== now.coverMediaId ? data.coverMediaId : null]);
  await prisma.$transaction(async (tx) => {
    await tx.institution.update({ where: { id: institutionId }, data });
    await record(tx, ctx, { institutionId, action: "profile.update", target: ["institution", institutionId], summary: "Updated the public profile" });
  });
  return workspaceInfo(ctx, institutionId);
}

/**
 * The institution's official iSchoolie account: its posts appear on the institution page and it
 * carries the verified badge. People can only link the account they are signed in with.
 */
export async function setOfficialAccount(ctx: RequestContext, institutionId: string, link: boolean) {
  const a = await staffAccess(ctx, institutionId, { write: true });
  need(a, "institution.profile.update");
  await prisma.$transaction(async (tx) => {
    const taken = link && (await tx.institution.findFirst({ where: { workspaceId: ctx.workspace.id, officialUserId: ctx.actor.id, id: { not: institutionId } }, select: { id: true } }));
    if (taken) throw new AppError("CONFLICT", "Your account already represents another institution.");
    await tx.institution.update({ where: { id: institutionId }, data: { officialUserId: link ? ctx.actor.id : null } });
    await record(tx, ctx, { institutionId, action: link ? "official_account.link" : "official_account.unlink", target: ["user", ctx.actor.id], summary: link ? `Made @${ctx.actor.handle} the official account` : "Removed the official account" });
  });
  return workspaceInfo(ctx, institutionId);
}

// ------------------------------------------------------------------ joining

export async function requestMembership(ctx: RequestContext, slug: string, data: z.infer<typeof membershipRequestSchema>) {
  await rateLimit(`inst-join:${ctx.actor.id}`, 20, 86400, "You’ve sent many requests today. Try again tomorrow.");
  const inst = await prisma.institution.findFirst({ where: { workspaceId: ctx.workspace.id, slug, status: "VERIFIED" } });
  if (!inst) throw notFound("That institution");
  if (!inst.acceptsStaffRequests) throw forbidden("This institution adds staff by invitation only.");
  await prisma.$transaction(async (tx) => {
    const old = await tx.institutionMembership.findUnique({ where: { institutionId_userId: { institutionId: inst.id, userId: ctx.actor.id } } });
    const fields = { ...data, status: "REQUESTED" as const, invitedById: null, reviewedById: null, reviewNote: "", endedAt: null, expiresAt: null };
    let id: string;
    if (!old) id = (await tx.institutionMembership.create({ data: { workspaceId: ctx.workspace.id, institutionId: inst.id, userId: ctx.actor.id, ...fields } })).id;
    else {
      if (!isExpired(old) && !REOPENABLE.includes(old.status as never)) throw new AppError("CONFLICT", old.status === "INVITED" ? "You already have an invitation. Accept it from your workspaces." : "You already have a membership or request here.");
      id = old.id;
      changed(await tx.institutionMembership.updateMany({ where: { id, status: old.status }, data: fields }));
      // Whatever access the person had before has ended; a new approval decides again.
      await endAccess(tx, id);
    }
    const reviewers = await staffWith(tx, inst.id, "institution.members.approve");
    await record(tx, ctx, {
      institutionId: inst.id, action: "membership.request", target: ["membership", id], summary: `${data.professionalName} asked to join as ${data.title}`,
      notify: [...reviewers.map((userId) => ({ userId, text: `New staff request at ${inst.name}`, href: `${home(inst.id)}/members` })), { userId: ctx.actor.id, text: `Your request to join ${inst.name} was sent.`, href: "/workspace" }],
    });
  });
  return { status: "REQUESTED" };
}

export async function inviteMember(ctx: RequestContext, institutionId: string, d: z.infer<typeof inviteMemberSchema>) {
  const a = await staffAccess(ctx, institutionId, { write: true });
  need(a, "institution.members.invite");
  assertMayGrant(a, d.roles);
  await rateLimit(`inst-invite:${institutionId}`, 200, 86400, "This institution has sent many invitations today. Try again tomorrow.");
  const user = await prisma.user.findUnique({ where: { workspaceId_handleLower: { workspaceId: ctx.workspace.id, handleLower: d.handle.toLowerCase() } } });
  if (!user || user.suspended) throw notFound("That iSchoolie account");
  const expiresAt = d.expiresOn ? new Date(`${d.expiresOn}T23:59:59Z`) : null;
  if (expiresAt && expiresAt <= new Date()) throw invalid("Choose an end date in the future.");
  await prisma.$transaction(async (tx) => {
    const old = await tx.institutionMembership.findUnique({ where: { institutionId_userId: { institutionId, userId: user.id } } });
    const fields = { status: "INVITED" as const, title: d.title, invitedById: ctx.actor.id, reviewedById: ctx.actor.id, reviewNote: "", endedAt: null, expiresAt };
    let id: string;
    if (!old) id = (await tx.institutionMembership.create({ data: { workspaceId: ctx.workspace.id, institutionId, userId: user.id, ...fields } })).id;
    else {
      if (!isExpired(old) && !REOPENABLE.includes(old.status as never)) throw new AppError("CONFLICT", old.status === "REQUESTED" ? `@${user.handle} already asked to join. Review their request instead.` : `@${user.handle} already has a membership or invitation.`);
      id = old.id;
      changed(await tx.institutionMembership.updateMany({ where: { id, status: old.status }, data: fields }));
      await endAccess(tx, id);
    }
    await setRoleGrants(tx, ctx, institutionId, id, d.roles);
    await record(tx, ctx, {
      institutionId, action: "membership.invite", target: ["membership", id], summary: `Invited @${user.handle} as ${d.title}`,
      notify: [{ userId: user.id, text: `${a.institution.name} invited you to join its staff.`, href: "/workspace" }],
    });
  });
  return listMembers(ctx, institutionId);
}

/** The person themself: accept or decline an invitation, cancel a request, or leave. */
export async function respondMembership(ctx: RequestContext, membershipId: string, action: "accept" | "decline" | "cancel" | "leave") {
  const m = await prisma.institutionMembership.findFirst({ where: { workspaceId: ctx.workspace.id, id: membershipId, userId: ctx.actor.id }, include: { institution: { select: { id: true, name: true, status: true } }, user: { select: { displayName: true } } } });
  if (!m) throw notFound("That membership");
  const inst = m.institution;
  if (action === "accept" && inst.status !== "VERIFIED") throw forbidden("This institution isn’t verified right now.");
  const { from, to, verb } = {
    accept: { from: "INVITED", to: "ACTIVE", verb: "accepted the invitation" },
    decline: { from: "INVITED", to: "DECLINED", verb: "declined the invitation" },
    cancel: { from: "REQUESTED", to: "LEFT", verb: "withdrew their request" },
    leave: { from: "ACTIVE", to: "LEFT", verb: "left" },
  }[action] as { from: "INVITED" | "REQUESTED" | "ACTIVE"; to: "ACTIVE" | "DECLINED" | "LEFT"; verb: string };
  await prisma.$transaction(async (tx) => {
    await lockInstitution(tx, inst.id);
    const now = new Date();
    changed(await tx.institutionMembership.updateMany({ where: { id: m.id, status: from }, data: to === "ACTIVE" ? { status: to, startedAt: now, endedAt: null } : { status: to, endedAt: now } }));
    if (to !== "ACTIVE") await endAccess(tx, m.id);
    if (action === "leave") await assertOwnerRemains(tx, inst.id);
    const admins = action === "cancel" ? [] : await staffWith(tx, inst.id, "institution.members.approve");
    await record(tx, ctx, {
      institutionId: inst.id, action: `membership.${action}`, target: ["membership", m.id], summary: `${m.user.displayName} ${verb}`,
      notify: admins.filter((u) => u !== ctx.actor.id).map((userId) => ({ userId, text: `${m.user.displayName} ${verb} (${inst.name}).`, href: `${home(inst.id)}/members` })),
    });
  });
  return { status: to };
}

// ------------------------------------------------------------------ managing staff

export async function listMembers(ctx: RequestContext, institutionId: string) {
  const a = await staffAccess(ctx, institutionId);
  need(a, "institution.members.read");
  const rows = await prisma.institutionMembership.findMany({
    where: { workspaceId: ctx.workspace.id, institutionId },
    include: { user: { select: userSelect }, roles: { select: { role: true } } },
    orderBy: { createdAt: "desc" },
    take: 1000,
  });
  const review = can(a, "institution.members.approve");
  return rows.map((m) => ({
    id: m.id,
    user: toUserDTO(m.user),
    status: isExpired(m) ? ("EXPIRED" as const) : m.status,
    title: m.title,
    professionalName: m.professionalName,
    subjects: m.subjects,
    // What applicants wrote about themselves is for the people who decide.
    application: review ? { qualifications: m.qualifications, experience: m.experience, message: m.message, note: m.reviewNote } : null,
    roles: m.roles.map((r) => r.role as RoleKey).filter((r) => r in ROLE_TEMPLATES),
    startedAt: m.startedAt?.toISOString() ?? null,
    expiresOn: day(m.expiresAt),
    isMe: m.userId === ctx.actor.id,
  }));
}

async function targetMember(ctx: RequestContext, a: StaffAccess, membershipId: string) {
  const m = await prisma.institutionMembership.findFirst({ where: { workspaceId: ctx.workspace.id, institutionId: a.institution.id, id: membershipId }, include: { roles: true, user: { select: { displayName: true } } } });
  if (!m) throw notFound("That member");
  if (m.userId === ctx.actor.id) throw forbidden("You can’t change your own membership. Ask another administrator.");
  if (m.roles.some((r) => r.role === "OWNER") && !can(a, "institution.roles.manage")) throw forbidden("Only an owner can change another owner’s membership.");
  return m;
}

export async function reviewMember(ctx: RequestContext, institutionId: string, membershipId: string, d: { approve: boolean; roles: RoleKey[]; note: string }) {
  const a = await staffAccess(ctx, institutionId, { write: true });
  need(a, "institution.members.approve");
  assertMayGrant(a, d.roles);
  const m = await targetMember(ctx, a, membershipId);
  await prisma.$transaction(async (tx) => {
    changed(
      await tx.institutionMembership.updateMany({
        where: { id: m.id, status: "REQUESTED" },
        data: { status: d.approve ? "ACTIVE" : "REJECTED", reviewedById: ctx.actor.id, reviewNote: d.note, ...(d.approve ? { startedAt: new Date(), endedAt: null } : { endedAt: new Date() }) },
      }),
    );
    if (d.approve) await setRoleGrants(tx, ctx, institutionId, m.id, d.roles);
    await record(tx, ctx, {
      institutionId, action: d.approve ? "membership.approve" : "membership.reject", target: ["membership", m.id], summary: `${d.approve ? "Approved" : "Rejected"} ${m.user.displayName}’s request`,
      notify: [{ userId: m.userId, text: d.approve ? `You’re now a member of ${a.institution.name}.` : `${a.institution.name} didn’t approve your request to join.`, href: d.approve ? home(institutionId) : "/workspace" }],
    });
  });
  return listMembers(ctx, institutionId);
}

export async function setMemberRoles(ctx: RequestContext, institutionId: string, membershipId: string, roles: RoleKey[]) {
  const a = await staffAccess(ctx, institutionId, { write: true });
  need(a, "institution.roles.manage");
  const m = await targetMember(ctx, a, membershipId);
  if (!["ACTIVE", "INVITED"].includes(m.status)) throw invalid("Only current members can hold roles.");
  await prisma.$transaction(async (tx) => {
    await lockInstitution(tx, institutionId);
    await setRoleGrants(tx, ctx, institutionId, m.id, roles);
    await assertOwnerRemains(tx, institutionId);
    const label = roles.map((r) => ROLE_TEMPLATES[r].label).join(", ") || "no roles";
    await record(tx, ctx, {
      institutionId, action: "membership.roles", target: ["membership", m.id], summary: `Changed ${m.user.displayName}’s roles to ${label}`,
      notify: m.status === "ACTIVE" ? [{ userId: m.userId, text: `Your roles at ${a.institution.name} changed.`, href: home(institutionId) }] : [],
    });
  });
  return listMembers(ctx, institutionId);
}

export async function setMemberStatus(ctx: RequestContext, institutionId: string, membershipId: string, action: "suspend" | "reinstate" | "revoke", note: string) {
  const a = await staffAccess(ctx, institutionId, { write: true });
  need(a, "institution.members.revoke");
  const m = await targetMember(ctx, a, membershipId);
  const { from, to, done } = {
    suspend: { from: ["ACTIVE"], to: "SUSPENDED", done: "suspended" },
    reinstate: { from: ["SUSPENDED"], to: "ACTIVE", done: "reinstated" },
    revoke: { from: ["ACTIVE", "SUSPENDED", "INVITED"], to: "REVOKED", done: "ended" },
  }[action] as { from: ("ACTIVE" | "SUSPENDED" | "INVITED")[]; to: "ACTIVE" | "SUSPENDED" | "REVOKED"; done: string };
  await prisma.$transaction(async (tx) => {
    await lockInstitution(tx, institutionId);
    changed(await tx.institutionMembership.updateMany({ where: { id: m.id, status: { in: from } }, data: { status: to, reviewedById: ctx.actor.id, reviewNote: note, ...(to === "REVOKED" ? { endedAt: new Date() } : {}) } }));
    if (to === "REVOKED") await endAccess(tx, m.id);
    await assertOwnerRemains(tx, institutionId);
    await record(tx, ctx, {
      institutionId, action: `membership.${action}`, target: ["membership", m.id], summary: `${m.user.displayName}’s membership was ${done}${note ? `: ${note}` : ""}`,
      notify: [{ userId: m.userId, text: `Your membership at ${a.institution.name} was ${done}.`, href: "/workspace" }],
    });
  });
  return listMembers(ctx, institutionId);
}

export async function auditLog(ctx: RequestContext, institutionId: string, cursor?: string) {
  const a = await staffAccess(ctx, institutionId);
  need(a, "institution.audit.read");
  const rows = await prisma.auditEvent.findMany({ where: { workspaceId: ctx.workspace.id, institutionId, ...(cursor ? { createdAt: { lt: new Date(cursor) } } : {}) }, orderBy: { createdAt: "desc" }, take: 50 });
  const names = await namesOf(ctx.workspace.id, rows.map((r) => r.actorId));
  return {
    // "institution.*" actions are iSchoolie's decisions; its reviewers aren't named.
    items: rows.map((r) => ({ id: r.id, action: r.action, summary: r.summary, by: r.action.startsWith("institution.") ? "iSchoolie" : (names.get(r.actorId) ?? "Former member"), createdAt: r.createdAt.toISOString() })),
    nextCursor: rows.length === 50 ? rows[49].createdAt.toISOString() : null,
  };
}
