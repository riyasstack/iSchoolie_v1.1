/**
 * Who may do what inside an institution. Ported from web/src/server/institutions/access.ts: every
 * private institution operation starts here and is checked against current rows on every request.
 * Denied by default. Row-level security (0001) enforces the same rules underneath.
 *
 * A staff member's access = active, unexpired membership in this institution
 *   + institution-wide permissions from their role grants (ROLE_TEMPLATES)
 *   + class-scoped abilities from their current teaching assignments.
 */
import { and, eq, gt, inArray, isNull, ne, or, sql } from "drizzle-orm";
import * as t from "../db/schema";
import type { Tx } from "../db/tx";
import type { Ctx } from "../auth/access";
import { ApiError, forbidden, notFound } from "../common/api-error";
import { hashHumanCode, newHumanCode } from "../auth/tokens";
import { permissionsOf, type Permission } from "@ischoolie/shared/institutions";
import { publish } from "../social/realtime";
import { rid } from "../social/posts";
import type { Scope } from "../social/scope";

export interface StaffAccess {
  institution: { id: string; slug: string; name: string; status: "VERIFIED" | "SUSPENDED" | "REVOKED" };
  membershipId: string;
  roles: string[];
  permissions: Set<Permission>;
  /** Classes this person currently teaches, with their responsibility. */
  classes: Map<string, Set<"CLASS_TEACHER" | "SUBJECT_TEACHER">>;
}

/** An active, unexpired membership (the old activeMembership()). */
export const activeMembership = (now = new Date()) =>
  and(eq(t.institutionMembership.status, "ACTIVE"), or(isNull(t.institutionMembership.expiresAt), gt(t.institutionMembership.expiresAt, now)));

/**
 * Staff access, or an error that doesn't reveal whether the institution exists. `write` also
 * requires the institution to be verified right now: a suspended one is read-only and a revoked
 * one is closed.
 */
export async function staffAccess(s: Scope, institutionId: string, opts: { write?: boolean } = {}): Promise<StaffAccess> {
  const [m] = await s.tx
    .select({ id: t.institutionMembership.id, inst: { id: t.institution.id, slug: t.institution.slug, name: t.institution.name, status: t.institution.status } })
    .from(t.institutionMembership)
    .innerJoin(t.institution, eq(t.institution.id, t.institutionMembership.institutionId))
    .where(
      and(
        eq(t.institutionMembership.workspaceId, s.ctx.workspace.id),
        eq(t.institutionMembership.institutionId, institutionId),
        eq(t.institutionMembership.userId, s.ctx.actor.id),
        activeMembership(),
        ne(t.institution.status, "REVOKED"),
      ),
    )
    .limit(1);
  if (!m) throw notFound("That institution workspace");
  if (opts.write && m.inst.status !== "VERIFIED") throw forbidden("This institution is suspended. Its workspace is read-only until iSchoolie reinstates it.");
  const roles = (await s.tx.select({ role: t.institutionRoleGrant.role }).from(t.institutionRoleGrant).where(eq(t.institutionRoleGrant.membershipId, m.id))).map((r) => r.role);
  const assignments = await s.tx
    .select({ classId: t.teacherAssignment.classId, kind: t.teacherAssignment.kind })
    .from(t.teacherAssignment)
    .innerJoin(t.classSection, eq(t.classSection.id, t.teacherAssignment.classId))
    .where(and(eq(t.teacherAssignment.membershipId, m.id), isNull(t.teacherAssignment.endedAt), ne(t.classSection.status, "ARCHIVED")));
  const classes: StaffAccess["classes"] = new Map();
  for (const a of assignments) classes.set(a.classId, (classes.get(a.classId) ?? new Set()).add(a.kind));
  return { institution: m.inst, membershipId: m.id, roles, permissions: permissionsOf(roles) as Set<Permission>, classes };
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

export async function platformRole(s: Scope): Promise<"REVIEWER" | "ADMIN" | null> {
  const [g] = await s.tx
    .select({ role: t.platformGrant.role })
    .from(t.platformGrant)
    .where(and(eq(t.platformGrant.workspaceId, s.ctx.workspace.id), eq(t.platformGrant.userId, s.ctx.actor.id)))
    .limit(1);
  return g?.role ?? null;
}

export async function needPlatform(s: Scope, admin = false) {
  const role = await platformRole(s);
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
 * Records who did what and tells the people concerned, in the request's transaction. Notices are
 * keyed by the audit event, so a retried request (which fails its state check) can't repeat them.
 */
export async function record(db: Tx, ctx: Ctx, e: { institutionId?: string | null; action: string; target: [type: string, id: string]; summary: string; notify?: Notice[] }) {
  const ws = ctx.workspace.id;
  // The id is made here: the person acting may not be allowed to read the event back.
  const eventId = rid();
  await db.insert(t.auditEvent).values({
    id: eventId,
    workspaceId: ws,
    institutionId: e.institutionId ?? null,
    actorId: ctx.actor.id,
    action: e.action,
    targetType: e.target[0],
    targetId: e.target[1],
    summary: e.summary,
  });
  const notices = [...new Map((e.notify ?? []).map((n) => [n.userId, n])).values()];
  if (!notices.length) return;
  await db
    .insert(t.notification)
    .values(notices.map((n) => ({ id: rid(), workspaceId: ws, recipientId: n.userId, actorId: ctx.actor.id, type: "INSTITUTION" as const, text: n.text, href: n.href, dedupeKey: `inst:${eventId}:${n.userId}` })))
    .onConflictDoNothing();
  await publish({ type: "notification", ws, users: notices.map((n) => n.userId) });
}

/** Active staff whose roles include a permission (to notify reviewers). A database function: no staff list is read. */
export async function staffWith(db: Tx, institutionId: string, perm: Permission): Promise<string[]> {
  const rows = (await db.execute(sql`SELECT rls.staff_with_permission(${institutionId}, ${perm}) AS id`)).rows as { id: string }[];
  return rows.map((r) => r.id);
}

/** The current teachers of a class (to notify them). */
export async function classTeachers(db: Tx, classId: string): Promise<string[]> {
  const rows = (await db.execute(sql`SELECT rls.class_teachers(${classId}) AS id`)).rows as { id: string }[];
  return rows.map((r) => r.id);
}

export async function platformStaff(db: Tx): Promise<string[]> {
  const rows = (await db.execute(sql`SELECT rls.platform_staff() AS id`)).rows as { id: string }[];
  return rows.map((r) => r.id);
}

// ------------------------------------------------------------------ helpers

/** Throws when a guarded status change matched nothing: someone else acted first. */
export function changed(r: { rowCount: number | null }, message = "This was already updated. Refresh to see the latest.") {
  if (r.rowCount !== 1) throw new ApiError("CONFLICT", message);
}

/** Display names for the plain user ids kept on history rows. */
export async function namesOf(s: Scope, ids: (string | null | undefined)[]): Promise<Map<string, string>> {
  const list = [...new Set(ids.filter((x): x is string => !!x))];
  if (!list.length) return new Map();
  const rows = await s.tx.select({ id: t.user.id, displayName: t.user.displayName }).from(t.user).where(and(eq(t.user.workspaceId, s.ctx.workspace.id), inArray(t.user.id, list)));
  return new Map(rows.map((r) => [r.id, r.displayName]));
}

/** A one-time code to hand over in person or on paper (30 days); only its hash is stored. */
export function newCode() {
  const code = newHumanCode();
  return { code, hash: hashCode(code), expiresAt: new Date(Date.now() + 30 * 86400_000) };
}
export const hashCode = (code: string) => hashHumanCode(code);

export const day = (d: Date | null | undefined) => d?.toISOString().slice(0, 10) ?? null;
