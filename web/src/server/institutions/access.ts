/**
 * Who may do what inside an institution. Every private institution operation starts here and is
 * checked against current rows on every request — nothing is taken from the URL, the request
 * body, a WorkOS role claim or a cached session. Denied by default.
 *
 * A staff member's access = active, unexpired membership in this institution
 *   + institution-wide permissions from their role grants (ROLE_TEMPLATES)
 *   + class-scoped abilities from their current teaching assignments.
 * Social relationships (follows, posts, messages) never matter.
 */
import { prisma, type Db } from "../database/db";
import type { RequestContext } from "../auth/context";
import { AppError, forbidden, notFound } from "../api/errors";
import { publish } from "../realtime";
import { hashToken } from "@/lib/session-token";
import { normalizeCode, permissionsOf, rolesWith, type Permission } from "@/lib/institutions";

export interface StaffAccess {
  institution: { id: string; slug: string; name: string; status: "VERIFIED" | "SUSPENDED" | "REVOKED" };
  membershipId: string;
  roles: string[];
  permissions: Set<Permission>;
  /** Classes this person currently teaches, with their responsibility. */
  classes: Map<string, Set<"CLASS_TEACHER" | "SUBJECT_TEACHER">>;
}

export const activeMembership = (now = new Date()) => ({ status: "ACTIVE" as const, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] });

/**
 * Staff access, or an error that doesn't reveal whether the institution exists. `write` also
 * requires the institution to be verified right now: a suspended one is read-only and a revoked
 * one is closed.
 */
export async function staffAccess(ctx: RequestContext, institutionId: string, opts: { write?: boolean } = {}): Promise<StaffAccess> {
  const m = await prisma.institutionMembership.findFirst({
    where: { workspaceId: ctx.workspace.id, institutionId, userId: ctx.actor.id, ...activeMembership(), institution: { status: { not: "REVOKED" } } },
    include: {
      institution: { select: { id: true, slug: true, name: true, status: true } },
      roles: { select: { role: true } },
      assignments: { where: { endedAt: null, class: { status: { not: "ARCHIVED" } } }, select: { classId: true, kind: true } },
    },
  });
  if (!m) throw notFound("That institution workspace");
  if (opts.write && m.institution.status !== "VERIFIED") throw forbidden("This institution is suspended. Its workspace is read-only until iSchoolie reinstates it.");
  const roles = m.roles.map((r) => r.role);
  const classes: StaffAccess["classes"] = new Map();
  for (const a of m.assignments) classes.set(a.classId, (classes.get(a.classId) ?? new Set()).add(a.kind));
  return { institution: m.institution, membershipId: m.id, roles, permissions: permissionsOf(roles), classes };
}

export const can = (a: StaffAccess, perm: Permission) => a.permissions.has(perm);
export function need(a: StaffAccess, perm: Permission) {
  if (!can(a, perm)) throw forbidden("Your role in this institution doesn’t allow that.");
}

/** What this person may do with one class. */
export function classAbilities(a: StaffAccess, classId: string) {
  const teaches = a.classes.get(classId);
  const classTeacher = !!teaches?.has("CLASS_TEACHER");
  return {
    read: !!teaches || can(a, "institution.classes.read"),
    /** Names and roll numbers. */
    roster: !!teaches || can(a, "institution.students.read"),
    /** Admission numbers, birth dates and account links. */
    records: classTeacher || can(a, "institution.students.read"),
    reviewEnrollment: classTeacher || can(a, "institution.students.verify_enrollment"),
    publish: !!teaches || can(a, "institution.announcements.publish"),
    update: can(a, "institution.classes.update"),
  };
}

export async function platformRole(ctx: RequestContext, db: Db = prisma): Promise<"REVIEWER" | "ADMIN" | null> {
  const g = await db.platformGrant.findUnique({ where: { workspaceId_userId: { workspaceId: ctx.workspace.id, userId: ctx.actor.id } } });
  return g?.role ?? null;
}
export async function needPlatform(ctx: RequestContext, admin = false) {
  const role = await platformRole(ctx);
  // The verification center doesn't exist for anyone else.
  if (!role) throw notFound();
  if (admin && role !== "ADMIN") throw forbidden("Only iSchoolie platform admins can do that.");
  return role;
}

// ------------------------------------------------------------------ audit + notifications

export interface Notice {
  userId: string;
  /** Shown in the recipient's alerts. Never includes a child's details. */
  text: string;
  href: string;
}

/**
 * Records who did what and tells the people concerned, in the caller's transaction. Notices are
 * keyed by the audit event, so a retried request (which fails its state check) can't repeat them.
 */
export async function record(db: Db, ctx: RequestContext, e: { institutionId?: string | null; action: string; target: [type: string, id: string]; summary: string; notify?: Notice[] }) {
  const ws = ctx.workspace.id;
  const event = await db.auditEvent.create({
    data: { workspaceId: ws, institutionId: e.institutionId ?? null, actorId: ctx.actor.id, action: e.action, targetType: e.target[0], targetId: e.target[1], summary: e.summary },
  });
  const notices = [...new Map((e.notify ?? []).map((n) => [n.userId, n])).values()];
  if (!notices.length) return;
  await db.notification.createMany({
    data: notices.map((n) => ({ workspaceId: ws, recipientId: n.userId, actorId: ctx.actor.id, type: "INSTITUTION" as const, text: n.text, href: n.href, dedupeKey: `inst:${event.id}:${n.userId}` })),
    skipDuplicates: true,
  });
  await publish(db, { type: "notification", ws, users: notices.map((n) => n.userId) });
}

/** Active staff whose roles include a permission (to notify reviewers). */
export async function staffWith(db: Db, institutionId: string, perm: Permission): Promise<string[]> {
  const rows = await db.institutionMembership.findMany({
    where: { institutionId, ...activeMembership(), roles: { some: { role: { in: rolesWith(perm) } } } },
    select: { userId: true },
  });
  return rows.map((r) => r.userId);
}

export async function platformStaff(db: Db, ws: string): Promise<string[]> {
  return (await db.platformGrant.findMany({ where: { workspaceId: ws }, select: { userId: true } })).map((g) => g.userId);
}

// ------------------------------------------------------------------ helpers

/** Throws when a guarded status change matched nothing: someone else acted first. */
export function changed(r: { count: number }, message = "This was already updated. Refresh to see the latest.") {
  if (r.count !== 1) throw new AppError("CONFLICT", message);
}

/** Display names for the plain user ids kept on history rows. */
export async function namesOf(ws: string, ids: (string | null | undefined)[]): Promise<Map<string, string>> {
  const rows = await prisma.user.findMany({ where: { workspaceId: ws, id: { in: [...new Set(ids.filter((x): x is string => !!x))] } }, select: { id: true, displayName: true } });
  return new Map(rows.map((r) => [r.id, r.displayName]));
}

const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
/** A one-time code to hand over in person or on paper; only its hash is stored. */
export async function newCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  const raw = Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length]).join("");
  return { code: raw.match(/.{4}/g)!.join("-"), hash: await hashCode(raw), expiresAt: new Date(Date.now() + 30 * 86400_000) };
}
export const hashCode = (code: string) => hashToken(`code:${normalizeCode(code)}`);

export const day = (d: Date | null | undefined) => d?.toISOString().slice(0, 10) ?? null;
