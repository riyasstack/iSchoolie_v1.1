/**
 * Guardian links: one guardian account ↔ one student, each verified on its own. Ported from
 * web/src/server/institutions/guardians.ts.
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
import { and, count, desc, eq, gt, inArray, isNotNull, notInArray, sql } from "drizzle-orm";
import * as t from "../db/schema";
import type { Tx } from "../db/tx";
import type { Ctx } from "../auth/access";
import { forbidden, invalid, notFound } from "../common/api-error";
import { toUserDTO, userCard } from "../social/graph";
import { rid } from "../social/posts";
import type { FileStorage } from "../social/storage";
import type { Scope } from "../social/scope";
import { CONSENT_VERSION, isAdult, studentAllowsGuardian } from "@ischoolie/shared/institutions";
import type { acceptGuardianSchema, decideGuardianSchema, guardianDetailsSchema } from "@ischoolie/shared/institutions";
import { changed, hashCode, need, newCode, record, staffAccess, staffWith } from "./access";
import { announcementsFor, classSummary, myGuardianLink, myStudentRecord, resourcesFor } from "./classroom";
import { savePrivateFile, type UploadedDoc } from "./files";

const consent = (tx: Tx, ctx: Ctx, l: { id: string; institutionId: string }, party: "guardian" | "student", granted: boolean) =>
  tx.insert(t.consentEvent).values({ id: rid(), workspaceId: ctx.workspace.id, institutionId: l.institutionId, guardianLinkId: l.id, userId: ctx.actor.id, party, granted, version: CONSENT_VERSION });

const linkFrom = (s: Scope, where: Parameters<typeof and>[0][], data: Partial<typeof t.guardianLink.$inferInsert>) =>
  s.tx.update(t.guardianLink).set({ ...data, updatedAt: new Date() }).where(and(...where));

// ------------------------------------------------------------------ student

/** The student asks their institution to invite a guardian. Nothing is shared yet. */
export async function requestGuardian(s: Scope, institutionId: string, d: z.infer<typeof guardianDetailsSchema>) {
  const st = await myStudentRecord(s, institutionId);
  const [{ n }] = (await s.tx.select({ n: count() }).from(t.guardianLink).where(and(eq(t.guardianLink.studentId, st.id), notInArray(t.guardianLink.status, ["REJECTED", "REVOKED"])))) as [{ n: number }];
  if (Number(n) >= 6) throw invalid("A student can have up to 6 guardian links.");
  const l = { id: rid(), institutionId };
  await s.tx.insert(t.guardianLink).values({ ...l, workspaceId: s.ctx.workspace.id, studentId: st.id, status: "REQUESTED", requestedById: s.ctx.actor.id, studentConsentAt: new Date(), updatedAt: new Date(), ...d });
  await consent(s.tx, s.ctx, l, "student", true);
  const staff = await staffWith(s.tx, institutionId, "institution.guardians.review");
  await record(s.tx, s.ctx, {
    institutionId,
    action: "guardian.request",
    target: ["guardian_link", l.id],
    summary: "A student asked to add a guardian",
    notify: staff.map((userId) => ({ userId, text: `New guardian request at ${st.institution.name}`, href: `/workspace/institution/${institutionId}/guardians` })),
  });
  return { ok: true };
}

/** A student agrees to a link, or (adults only) withdraws, which ends the guardian's access. */
export async function studentConsent(s: Scope, institutionId: string, linkId: string, granted: boolean) {
  const st = await myStudentRecord(s, institutionId);
  const [l] = await s.tx.select().from(t.guardianLink).where(and(eq(t.guardianLink.id, linkId), eq(t.guardianLink.studentId, st.id), notInArray(t.guardianLink.status, ["REJECTED", "REVOKED"]))).limit(1);
  if (!l) throw notFound("That guardian link");
  if (!granted && !isAdult(st.birthDate)) throw forbidden("Ask your institution to change a guardian link.");
  changed(await linkFrom(s, [eq(t.guardianLink.id, l.id), eq(t.guardianLink.status, l.status)], granted ? { studentConsentAt: new Date() } : { studentConsentAt: null, status: "REVOKED", codeHash: null }));
  await consent(s.tx, s.ctx, l, "student", granted);
  await record(s.tx, s.ctx, {
    institutionId,
    action: granted ? "guardian.student_consent" : "guardian.student_withdraw",
    target: ["guardian_link", l.id],
    summary: granted ? "A student agreed to a guardian link" : "A student ended a guardian link",
    notify: !granted && l.guardianId ? [{ userId: l.guardianId, text: `Your guardian access at ${st.institution.name} ended.`, href: "/workspace" }] : [],
  });
  return { ok: true };
}

// ------------------------------------------------------------------ institution

async function reviewer(s: Scope, institutionId: string, write = true) {
  const a = await staffAccess(s, institutionId, { write });
  need(a, "institution.guardians.review");
  return a;
}

export async function listGuardianLinks(s: Scope, institutionId: string) {
  await reviewer(s, institutionId, false);
  const rows = await s.tx.query.guardianLink.findMany({
    where: and(eq(t.guardianLink.workspaceId, s.ctx.workspace.id), eq(t.guardianLink.institutionId, institutionId)),
    with: { student: { columns: { fullName: true, admissionNo: true, birthDate: true } }, guardian: userCard, files: { columns: { id: true, name: true } } },
    orderBy: [desc(t.guardianLink.createdAt)],
    limit: 300,
  });
  return rows.map((l) => ({
    id: l.id, status: l.status, guardianName: l.guardianName, relationship: l.relationship, phone: l.phone, email: l.email,
    student: { name: l.student.fullName, admissionNo: l.student.admissionNo, adult: isAdult(l.student.birthDate) },
    guardian: l.guardian ? toUserDTO(l.guardian) : null,
    files: l.files, contactMethod: l.contactMethod, relationshipMethod: l.relationshipMethod, studentConsented: !!l.studentConsentAt, scopes: l.scopes ?? [],
    codePending: !!l.codeHash && !!l.codeExpiresAt && l.codeExpiresAt > new Date(), createdAt: l.createdAt.toISOString(),
  }));
}

/** Invites a guardian for one student, or approves a student's request, with a one-time code. */
export async function inviteGuardian(s: Scope, institutionId: string, d: z.infer<typeof guardianDetailsSchema> & { studentId: string }) {
  await reviewer(s, institutionId);
  const [st] = await s.tx
    .select({ id: t.studentRecord.id })
    .from(t.studentRecord)
    .where(and(eq(t.studentRecord.workspaceId, s.ctx.workspace.id), eq(t.studentRecord.institutionId, institutionId), eq(t.studentRecord.id, d.studentId), eq(t.studentRecord.status, "ACTIVE")))
    .limit(1);
  if (!st) throw notFound("That student");
  const c = newCode();
  const id = rid();
  await s.tx.insert(t.guardianLink).values({ id, workspaceId: s.ctx.workspace.id, institutionId, status: "INVITED", requestedById: s.ctx.actor.id, codeHash: c.hash, codeExpiresAt: c.expiresAt, updatedAt: new Date(), ...d });
  await record(s.tx, s.ctx, { institutionId, action: "guardian.invite", target: ["guardian_link", id], summary: "Invited a guardian" });
  return { code: c.code, expiresAt: c.expiresAt.toISOString() };
}

export async function issueGuardianCode(s: Scope, institutionId: string, linkId: string) {
  await reviewer(s, institutionId);
  const c = newCode();
  changed(
    await linkFrom(
      s,
      [eq(t.guardianLink.workspaceId, s.ctx.workspace.id), eq(t.guardianLink.institutionId, institutionId), eq(t.guardianLink.id, linkId), inArray(t.guardianLink.status, ["REQUESTED", "INVITED"])],
      { status: "INVITED", codeHash: c.hash, codeExpiresAt: c.expiresAt },
    ),
    "This invitation can’t be sent again.",
  );
  await record(s.tx, s.ctx, { institutionId, action: "guardian.issue_code", target: ["guardian_link", linkId], summary: "Issued a guardian invitation code" });
  return { code: c.code, expiresAt: c.expiresAt.toISOString() };
}

export async function decideGuardian(s: Scope, institutionId: string, linkId: string, d: z.infer<typeof decideGuardianSchema>) {
  const a = await reviewer(s, institutionId);
  const l = await s.tx.query.guardianLink.findFirst({
    where: and(eq(t.guardianLink.workspaceId, s.ctx.workspace.id), eq(t.guardianLink.institutionId, institutionId), eq(t.guardianLink.id, linkId)),
    with: { student: true },
  });
  if (!l) throw notFound("That guardian link");
  if (l.guardianId === s.ctx.actor.id) throw forbidden("You can’t review your own guardian link.");
  const now = new Date();
  if (d.action === "reject") {
    changed(
      await linkFrom(s, [eq(t.guardianLink.id, l.id), inArray(t.guardianLink.status, ["REQUESTED", "INVITED", "PENDING_REVIEW"])], {
        status: "REJECTED",
        codeHash: null,
        reviewedById: s.ctx.actor.id,
        reviewMessage: d.message,
      }),
    );
  } else {
    if (!l.contactVerifiedAt && !d.contactConfirmed) throw invalid("Confirm the guardian’s contact first: call the number or write to the address on the official record.");
    if (!d.relationshipMethod) throw invalid("Say how you validated the relationship. A matching name or phone number isn’t enough.");
    if (!studentAllowsGuardian(l.student.birthDate, l.studentConsentAt)) throw invalid("This student is an adult (or their birth date isn’t recorded), so they must agree first.");
    changed(
      await linkFrom(s, [eq(t.guardianLink.id, l.id), eq(t.guardianLink.status, "PENDING_REVIEW"), isNotNull(t.guardianLink.guardianId)], {
        status: "ACTIVE",
        relationshipMethod: d.relationshipMethod,
        scopes: d.scopes,
        reviewedById: s.ctx.actor.id,
        reviewMessage: d.message,
        ...(l.contactVerifiedAt ? {} : { contactMethod: "callback", contactVerifiedAt: now }),
      }),
      "The guardian hasn’t accepted the invitation yet.",
    );
  }
  const ok = d.action === "approve";
  await record(s.tx, s.ctx, {
    institutionId,
    action: `guardian.${d.action}`,
    target: ["guardian_link", l.id],
    summary: ok ? "Approved a guardian link" : "Rejected a guardian link",
    notify: l.guardianId
      ? [{ userId: l.guardianId, text: ok ? `${a.institution.name} approved your guardian access.` : `${a.institution.name} didn’t approve your guardian request.`, href: ok ? `/workspace/guardian/${l.id}` : "/workspace" }]
      : [],
  });
  return listGuardianLinks(s, institutionId);
}

export async function revokeGuardian(s: Scope, institutionId: string, linkId: string) {
  const a = await reviewer(s, institutionId);
  const [before] = await s.tx.select({ guardianId: t.guardianLink.guardianId }).from(t.guardianLink).where(eq(t.guardianLink.id, linkId)).limit(1);
  changed(
    await linkFrom(s, [eq(t.guardianLink.workspaceId, s.ctx.workspace.id), eq(t.guardianLink.institutionId, institutionId), eq(t.guardianLink.id, linkId), eq(t.guardianLink.status, "ACTIVE")], {
      status: "REVOKED",
      codeHash: null,
    }),
  );
  await record(s.tx, s.ctx, {
    institutionId,
    action: "guardian.revoke",
    target: ["guardian_link", linkId],
    summary: "Revoked a guardian link",
    notify: [{ userId: before!.guardianId!, text: `Your guardian access at ${a.institution.name} ended.`, href: "/workspace" }],
  });
  return listGuardianLinks(s, institutionId);
}

// ------------------------------------------------------------------ guardian

export async function acceptGuardian(s: Scope, d: z.infer<typeof acceptGuardianSchema>) {
  await s.limit(`guardian-code:${s.ctx.actor.id}`, 10, 3600, "Too many attempts. Try again in an hour.");
  const codeHash = hashCode(d.code);
  // Opens one door: the database now shows this person the one invitation whose code they typed.
  await s.tx.execute(sql`SELECT set_config('app.guardian_code_hash', ${codeHash}, true)`);
  const l = await s.tx.query.guardianLink.findFirst({
    where: and(
      eq(t.guardianLink.workspaceId, s.ctx.workspace.id),
      eq(t.guardianLink.codeHash, codeHash),
      eq(t.guardianLink.status, "INVITED"),
      gt(t.guardianLink.codeExpiresAt, new Date()),
      sql`EXISTS (SELECT 1 FROM ${t.institution} i WHERE i.id = ${t.guardianLink.institutionId} AND i.status = 'VERIFIED')`,
    ),
    with: { student: { columns: { userId: true } }, institution: { columns: { name: true } } },
  });
  if (!l) throw invalid("That code isn’t valid or has expired. Ask the institution for a new one.");
  if (l.student.userId === s.ctx.actor.id) throw invalid("This code is for your guardian. They need to enter it in their own account.");
  const now = new Date();
  // The sign-in provider has confirmed this address; the number on record is never matched.
  const account = s.ctx.session;
  const emailMatches = !!l.email && !!account?.emailVerified && account.email?.toLowerCase() === l.email;
  changed(
    await linkFrom(s, [eq(t.guardianLink.id, l.id), eq(t.guardianLink.status, "INVITED"), eq(t.guardianLink.codeHash, codeHash)], {
      status: "PENDING_REVIEW",
      guardianId: s.ctx.actor.id,
      relationship: d.relationship,
      guardianConsentAt: now,
      codeHash: null,
      codeExpiresAt: null,
      ...(emailMatches ? { contactMethod: "email", contactVerifiedAt: now } : {}),
    }),
  );
  await consent(s.tx, s.ctx, l, "guardian", true);
  const staff = await staffWith(s.tx, l.institutionId, "institution.guardians.review");
  await record(s.tx, s.ctx, {
    institutionId: l.institutionId,
    action: "guardian.accept",
    target: ["guardian_link", l.id],
    summary: "A guardian accepted an invitation",
    notify: staff.filter((u) => u !== s.ctx.actor.id).map((userId) => ({ userId, text: `A guardian link at ${l.institution.name} is ready to verify.`, href: `/workspace/institution/${l.institutionId}/guardians` })),
  });
  return { id: l.id, status: "PENDING_REVIEW" };
}

export async function addGuardianEvidence(s: Scope, storage: FileStorage, linkId: string, file: UploadedDoc) {
  const [l] = await s.tx
    .select()
    .from(t.guardianLink)
    .where(and(eq(t.guardianLink.workspaceId, s.ctx.workspace.id), eq(t.guardianLink.id, linkId), eq(t.guardianLink.guardianId, s.ctx.actor.id), eq(t.guardianLink.status, "PENDING_REVIEW")))
    .limit(1);
  if (!l) throw notFound("That guardian link");
  const [{ n }] = (await s.tx.select({ n: count() }).from(t.privateFile).where(eq(t.privateFile.guardianLinkId, l.id))) as [{ n: number }];
  if (Number(n) >= 5) throw invalid("You can attach up to 5 documents.");
  await savePrivateFile(s, storage, file, { guardianLinkId: l.id }, "relationship");
  return { ok: true };
}

/** The guardian withdraws consent: access ends and so does the link. */
export async function leaveGuardian(s: Scope, linkId: string) {
  const [l] = await s.tx
    .select()
    .from(t.guardianLink)
    .where(and(eq(t.guardianLink.workspaceId, s.ctx.workspace.id), eq(t.guardianLink.id, linkId), eq(t.guardianLink.guardianId, s.ctx.actor.id), inArray(t.guardianLink.status, ["PENDING_REVIEW", "ACTIVE"])))
    .limit(1);
  changed(await linkFrom(s, [eq(t.guardianLink.workspaceId, s.ctx.workspace.id), eq(t.guardianLink.id, linkId), eq(t.guardianLink.guardianId, s.ctx.actor.id), inArray(t.guardianLink.status, ["PENDING_REVIEW", "ACTIVE"])], { status: "REVOKED" }));
  await consent(s.tx, s.ctx, l!, "guardian", false);
  await record(s.tx, s.ctx, { institutionId: l!.institutionId, action: "guardian.withdraw", target: ["guardian_link", linkId], summary: "A guardian withdrew their consent" });
  return { ok: true };
}

/** One child, limited to the scopes the institution approved for this guardian. */
export async function guardianWorkspace(s: Scope, linkId: string) {
  const l = await myGuardianLink(s, linkId);
  const classId = l.student.enrollments[0]?.classId ?? null;
  const scopes = l.scopes ?? [];
  const has = (x: string) => scopes.includes(x);
  const cls = classId && has("CLASS") ? await classSummary(s, l.institutionId, classId) : null;
  const announcements = has("ANNOUNCEMENTS") ? await announcementsFor(s, l.institutionId, { classIds: classId ? [classId] : [], audiences: ["PUBLIC", "MEMBERS"] }) : null;
  const resources = classId && has("RESOURCES") ? await resourcesFor(s, l.institutionId, classId) : null;
  return {
    id: l.id,
    student: { fullName: l.student.fullName },
    relationship: l.relationship,
    institution: { slug: l.institution.slug, name: l.institution.name },
    class: cls && { label: cls.label, year: cls.year, teachers: cls.teachers.map((x) => ({ kind: x.kind, name: x.name, subject: x.subject })) },
    announcements,
    resources,
    scopes,
  };
}
