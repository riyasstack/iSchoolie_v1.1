/**
 * Guardian links: one guardian account ↔ one student, each verified on its own.
 *
 * A link becomes active only when all of this is true (the database enforces it too):
 *  1. the institution issued a one-time invitation for that student,
 *  2. the guardian accepted it signed in to their own account and consented,
 *  3. the contact was verified — the account's confirmed email matches, or staff called back,
 *  4. staff validated the relationship itself and recorded how,
 *  5. an adult student agreed.
 * A matching phone number or name is never enough. Every read re-checks the link
 * (classroom.ts › myGuardianLink), so revocation takes effect on the next request.
 */
import type { z } from "zod";
import { prisma, type Tx } from "../database/db";
import type { RequestContext } from "../auth/context";
import { forbidden, invalid, notFound } from "../api/errors";
import { rateLimit } from "../api/ratelimit";
import { toUserDTO, userSelect } from "../services/graph";
import { CONSENT_VERSION, isAdult, studentAllowsGuardian } from "@/lib/institutions";
import type { acceptGuardianSchema, decideGuardianSchema, guardianDetailsSchema } from "@/lib/institutions";
import { changed, hashCode, need, newCode, record, staffAccess, staffWith } from "./access";
import { announcementsFor, classSummary, myGuardianLink, myStudentRecord, resourcesFor } from "./classroom";
import { savePrivateFile } from "./files";

const consent = (tx: Tx, ctx: RequestContext, l: { id: string; institutionId: string }, party: "guardian" | "student", granted: boolean) =>
  tx.consentEvent.create({ data: { workspaceId: ctx.workspace.id, institutionId: l.institutionId, guardianLinkId: l.id, userId: ctx.actor.id, party, granted, version: CONSENT_VERSION } });

// ------------------------------------------------------------------ student

/** The student asks their institution to invite a guardian. Nothing is shared yet. */
export async function requestGuardian(ctx: RequestContext, institutionId: string, d: z.infer<typeof guardianDetailsSchema>) {
  const s = await myStudentRecord(ctx, institutionId);
  if ((await prisma.guardianLink.count({ where: { studentId: s.id, status: { notIn: ["REJECTED", "REVOKED"] } } })) >= 6) throw invalid("A student can have up to 6 guardian links.");
  await prisma.$transaction(async (tx) => {
    const l = await tx.guardianLink.create({ data: { workspaceId: ctx.workspace.id, institutionId, studentId: s.id, status: "REQUESTED", requestedById: ctx.actor.id, studentConsentAt: new Date(), ...d } });
    await consent(tx, ctx, l, "student", true);
    const staff = await staffWith(tx, institutionId, "institution.guardians.review");
    await record(tx, ctx, { institutionId, action: "guardian.request", target: ["guardian_link", l.id], summary: "A student asked to add a guardian", notify: staff.map((userId) => ({ userId, text: `New guardian request at ${s.institution.name}`, href: `/workspace/institution/${institutionId}/guardians` })) });
  });
  return { ok: true };
}

/** A student agrees to a link, or (adults only) withdraws, which ends the guardian's access. */
export async function studentConsent(ctx: RequestContext, institutionId: string, linkId: string, granted: boolean) {
  const s = await myStudentRecord(ctx, institutionId);
  const l = await prisma.guardianLink.findFirst({ where: { id: linkId, studentId: s.id, status: { notIn: ["REJECTED", "REVOKED"] } } });
  if (!l) throw notFound("That guardian link");
  if (!granted && !isAdult(s.birthDate)) throw forbidden("Ask your institution to change a guardian link.");
  await prisma.$transaction(async (tx) => {
    changed(await tx.guardianLink.updateMany({ where: { id: l.id, status: l.status }, data: granted ? { studentConsentAt: new Date() } : { studentConsentAt: null, status: "REVOKED", codeHash: null } }));
    await consent(tx, ctx, l, "student", granted);
    await record(tx, ctx, {
      institutionId, action: granted ? "guardian.student_consent" : "guardian.student_withdraw", target: ["guardian_link", l.id], summary: granted ? "A student agreed to a guardian link" : "A student ended a guardian link",
      notify: !granted && l.guardianId ? [{ userId: l.guardianId, text: `Your guardian access at ${s.institution.name} ended.`, href: "/workspace" }] : [],
    });
  });
  return { ok: true };
}

// ------------------------------------------------------------------ institution

async function reviewer(ctx: RequestContext, institutionId: string, write = true) {
  const a = await staffAccess(ctx, institutionId, { write });
  need(a, "institution.guardians.review");
  return a;
}

export async function listGuardianLinks(ctx: RequestContext, institutionId: string) {
  await reviewer(ctx, institutionId, false);
  const rows = await prisma.guardianLink.findMany({
    where: { workspaceId: ctx.workspace.id, institutionId },
    include: { student: { select: { fullName: true, admissionNo: true, birthDate: true } }, guardian: { select: userSelect }, files: { select: { id: true, name: true } } },
    orderBy: { createdAt: "desc" },
    take: 300,
  });
  return rows.map((l) => ({
    id: l.id, status: l.status, guardianName: l.guardianName, relationship: l.relationship, phone: l.phone, email: l.email,
    student: { name: l.student.fullName, admissionNo: l.student.admissionNo, adult: isAdult(l.student.birthDate) },
    guardian: l.guardian ? toUserDTO(l.guardian) : null,
    files: l.files, contactMethod: l.contactMethod, relationshipMethod: l.relationshipMethod, studentConsented: !!l.studentConsentAt, scopes: l.scopes,
    codePending: !!l.codeHash && !!l.codeExpiresAt && l.codeExpiresAt > new Date(), createdAt: l.createdAt.toISOString(),
  }));
}

/** Invites a guardian for one student, or approves a student's request, with a one-time code. */
export async function inviteGuardian(ctx: RequestContext, institutionId: string, d: z.infer<typeof guardianDetailsSchema> & { studentId: string }) {
  await reviewer(ctx, institutionId);
  const s = await prisma.studentRecord.findFirst({ where: { workspaceId: ctx.workspace.id, institutionId, id: d.studentId, status: "ACTIVE" } });
  if (!s) throw notFound("That student");
  const c = await newCode();
  await prisma.$transaction(async (tx) => {
    const l = await tx.guardianLink.create({ data: { workspaceId: ctx.workspace.id, institutionId, status: "INVITED", requestedById: ctx.actor.id, codeHash: c.hash, codeExpiresAt: c.expiresAt, ...d } });
    await record(tx, ctx, { institutionId, action: "guardian.invite", target: ["guardian_link", l.id], summary: "Invited a guardian" });
  });
  return { code: c.code, expiresAt: c.expiresAt.toISOString() };
}

export async function issueGuardianCode(ctx: RequestContext, institutionId: string, linkId: string) {
  await reviewer(ctx, institutionId);
  const c = await newCode();
  await prisma.$transaction(async (tx) => {
    changed(await tx.guardianLink.updateMany({ where: { workspaceId: ctx.workspace.id, institutionId, id: linkId, status: { in: ["REQUESTED", "INVITED"] } }, data: { status: "INVITED", codeHash: c.hash, codeExpiresAt: c.expiresAt } }), "This invitation can’t be sent again.");
    await record(tx, ctx, { institutionId, action: "guardian.issue_code", target: ["guardian_link", linkId], summary: "Issued a guardian invitation code" });
  });
  return { code: c.code, expiresAt: c.expiresAt.toISOString() };
}

export async function decideGuardian(ctx: RequestContext, institutionId: string, linkId: string, d: z.infer<typeof decideGuardianSchema>) {
  const a = await reviewer(ctx, institutionId);
  const l = await prisma.guardianLink.findFirst({ where: { workspaceId: ctx.workspace.id, institutionId, id: linkId }, include: { student: true } });
  if (!l) throw notFound("That guardian link");
  if (l.guardianId === ctx.actor.id) throw forbidden("You can’t review your own guardian link.");
  await prisma.$transaction(async (tx) => {
    const now = new Date();
    if (d.action === "reject") {
      changed(await tx.guardianLink.updateMany({ where: { id: l.id, status: { in: ["REQUESTED", "INVITED", "PENDING_REVIEW"] } }, data: { status: "REJECTED", codeHash: null, reviewedById: ctx.actor.id, reviewMessage: d.message } }));
    } else {
      if (!l.contactVerifiedAt && !d.contactConfirmed) throw invalid("Confirm the guardian’s contact first: call the number or write to the address on the official record.");
      if (!d.relationshipMethod) throw invalid("Say how you validated the relationship. A matching name or phone number isn’t enough.");
      if (!studentAllowsGuardian(l.student.birthDate, l.studentConsentAt)) throw invalid("This student is an adult (or their birth date isn’t recorded), so they must agree first.");
      changed(
        await tx.guardianLink.updateMany({
          where: { id: l.id, status: "PENDING_REVIEW", guardianId: { not: null } },
          data: { status: "ACTIVE", relationshipMethod: d.relationshipMethod, scopes: d.scopes, reviewedById: ctx.actor.id, reviewMessage: d.message, ...(l.contactVerifiedAt ? {} : { contactMethod: "callback", contactVerifiedAt: now }) },
        }),
        "The guardian hasn’t accepted the invitation yet.",
      );
    }
    const ok = d.action === "approve";
    await record(tx, ctx, {
      institutionId, action: `guardian.${d.action}`, target: ["guardian_link", l.id], summary: ok ? "Approved a guardian link" : "Rejected a guardian link",
      notify: l.guardianId ? [{ userId: l.guardianId, text: ok ? `${a.institution.name} approved your guardian access.` : `${a.institution.name} didn’t approve your guardian request.`, href: ok ? `/workspace/guardian/${l.id}` : "/workspace" }] : [],
    });
  });
  return listGuardianLinks(ctx, institutionId);
}

export async function revokeGuardian(ctx: RequestContext, institutionId: string, linkId: string) {
  const a = await reviewer(ctx, institutionId);
  await prisma.$transaction(async (tx) => {
    changed(await tx.guardianLink.updateMany({ where: { workspaceId: ctx.workspace.id, institutionId, id: linkId, status: "ACTIVE" }, data: { status: "REVOKED", codeHash: null } }));
    const l = await tx.guardianLink.findUniqueOrThrow({ where: { id: linkId } });
    await record(tx, ctx, { institutionId, action: "guardian.revoke", target: ["guardian_link", linkId], summary: "Revoked a guardian link", notify: [{ userId: l.guardianId!, text: `Your guardian access at ${a.institution.name} ended.`, href: "/workspace" }] });
  });
  return listGuardianLinks(ctx, institutionId);
}

// ------------------------------------------------------------------ guardian

export async function acceptGuardian(ctx: RequestContext, d: z.infer<typeof acceptGuardianSchema>) {
  await rateLimit(`guardian-code:${ctx.actor.id}`, 10, 3600, "Too many attempts. Try again in an hour.");
  const codeHash = await hashCode(d.code);
  const l = await prisma.guardianLink.findFirst({
    where: { workspaceId: ctx.workspace.id, codeHash, status: "INVITED", codeExpiresAt: { gt: new Date() }, institution: { status: "VERIFIED" } },
    include: { student: { select: { userId: true } }, institution: { select: { name: true } } },
  });
  if (!l) throw invalid("That code isn’t valid or has expired. Ask the institution for a new one.");
  if (l.student.userId === ctx.actor.id) throw invalid("This code is for your guardian. They need to enter it in their own account.");
  const now = new Date();
  // The sign-in provider has confirmed this address; the number on record is never matched.
  const emailMatches = !!l.email && !!ctx.auth?.emailVerified && ctx.auth.email?.toLowerCase() === l.email;
  await prisma.$transaction(async (tx) => {
    changed(
      await tx.guardianLink.updateMany({
        where: { id: l.id, status: "INVITED", codeHash },
        data: { status: "PENDING_REVIEW", guardianId: ctx.actor.id, relationship: d.relationship, guardianConsentAt: now, codeHash: null, codeExpiresAt: null, ...(emailMatches ? { contactMethod: "email", contactVerifiedAt: now } : {}) },
      }),
    );
    await consent(tx, ctx, l, "guardian", true);
    const staff = await staffWith(tx, l.institutionId, "institution.guardians.review");
    await record(tx, ctx, { institutionId: l.institutionId, action: "guardian.accept", target: ["guardian_link", l.id], summary: "A guardian accepted an invitation", notify: staff.filter((u) => u !== ctx.actor.id).map((userId) => ({ userId, text: `A guardian link at ${l.institution.name} is ready to verify.`, href: `/workspace/institution/${l.institutionId}/guardians` })) });
  });
  return { id: l.id, status: "PENDING_REVIEW" };
}

export async function addGuardianEvidence(ctx: RequestContext, linkId: string, file: File) {
  const l = await prisma.guardianLink.findFirst({ where: { workspaceId: ctx.workspace.id, id: linkId, guardianId: ctx.actor.id, status: "PENDING_REVIEW" } });
  if (!l) throw notFound("That guardian link");
  if ((await prisma.privateFile.count({ where: { guardianLinkId: l.id } })) >= 5) throw invalid("You can attach up to 5 documents.");
  await savePrivateFile(ctx, file, { guardianLinkId: l.id }, "relationship");
  return { ok: true };
}

/** The guardian withdraws consent: access ends and so does the link. */
export async function leaveGuardian(ctx: RequestContext, linkId: string) {
  await prisma.$transaction(async (tx) => {
    changed(await tx.guardianLink.updateMany({ where: { workspaceId: ctx.workspace.id, id: linkId, guardianId: ctx.actor.id, status: { in: ["PENDING_REVIEW", "ACTIVE"] } }, data: { status: "REVOKED" } }));
    const l = await tx.guardianLink.findUniqueOrThrow({ where: { id: linkId } });
    await consent(tx, ctx, l, "guardian", false);
    await record(tx, ctx, { institutionId: l.institutionId, action: "guardian.withdraw", target: ["guardian_link", linkId], summary: "A guardian withdrew their consent" });
  });
  return { ok: true };
}

/** One child, limited to the scopes the institution approved for this guardian. */
export async function guardianWorkspace(ctx: RequestContext, linkId: string) {
  const l = await myGuardianLink(ctx, linkId);
  const classId = l.student.enrollments[0]?.classId ?? null;
  const has = (s: string) => l.scopes.includes(s);
  const [cls, announcements, resources] = await Promise.all([
    classId && has("CLASS") ? classSummary(l.institutionId, classId) : null,
    has("ANNOUNCEMENTS") ? announcementsFor(ctx, l.institutionId, { classIds: classId ? [classId] : [], audiences: ["PUBLIC", "MEMBERS"] }) : null,
    classId && has("RESOURCES") ? resourcesFor(ctx, l.institutionId, classId) : null,
  ]);
  return {
    id: l.id,
    student: { fullName: l.student.fullName },
    relationship: l.relationship,
    institution: { slug: l.institution.slug, name: l.institution.name },
    class: cls && { label: cls.label, year: cls.year, teachers: cls.teachers.map((t) => ({ kind: t.kind, name: t.name, subject: t.subject })) },
    announcements,
    resources,
    scopes: l.scopes,
  };
}
