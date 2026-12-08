/**
 * The institution's student roster, and linking a student's own iSchoolie account to it.
 *
 * Knowing a roll or admission number never links anyone. A claim is approved only by authorized
 * staff, against a roster record no one else is linked to, with either a one-time code the
 * institution handed to that student or an identity check the reviewer names (and is recorded for).
 */
import type { z } from "zod";
import { prisma } from "../database/db";
import type { RequestContext } from "../auth/context";
import { AppError, forbidden, invalid, notFound } from "../api/errors";
import { rateLimit } from "../api/ratelimit";
import { toUserDTO, userSelect } from "../services/graph";
import type { decideClaimSchema, enrollmentClaimSchema, importStudentsSchema, moveStudentSchema, studentSchema } from "@/lib/institutions";
import { activeMembership, can, changed, classAbilities, day, hashCode, need, newCode, record, staffAccess, staffWith } from "./access";
import { announcementsFor, classLabel, classSummary, myStudentRecord, resourcesFor } from "./classroom";

const current = { where: { endedAt: null }, take: 1, include: { class: { select: { id: true, grade: true, section: true } } } } as const;
const OPEN = ["PENDING", "NEEDS_INFO"] as const;

// ------------------------------------------------------------------ roster

export async function listStudents(ctx: RequestContext, institutionId: string, f: { q: string; classId?: string; cursor?: string }) {
  const a = await staffAccess(ctx, institutionId);
  const all = can(a, "institution.students.read");
  if (f.classId ? !classAbilities(a, f.classId).roster : !all) throw forbidden("You can only see students in classes you teach.");
  const records = all || (!!f.classId && classAbilities(a, f.classId).records);
  const offset = Math.max(0, Number.parseInt(f.cursor ?? "0", 10) || 0);
  const q = f.q.trim();
  const rows = await prisma.studentRecord.findMany({
    where: {
      workspaceId: ctx.workspace.id,
      institutionId,
      ...(f.classId ? { status: { not: "WITHDRAWN" as const }, enrollments: { some: { classId: f.classId, endedAt: null } } } : {}),
      ...(q ? { OR: [{ fullName: { contains: q, mode: "insensitive" as const } }, ...(records ? [{ admissionNo: { contains: q, mode: "insensitive" as const } }] : [])] } : {}),
    },
    include: { enrollments: current, user: { select: userSelect } },
    orderBy: [{ fullName: "asc" }, { id: "asc" }],
    skip: offset,
    take: 101,
  });
  return {
    items: rows.slice(0, 100).map((s) => ({
      id: s.id,
      fullName: s.fullName,
      status: s.status,
      classId: s.enrollments[0]?.classId ?? null,
      className: s.enrollments[0] ? classLabel(s.enrollments[0].class) : null,
      rollNumber: s.enrollments[0]?.rollNumber ?? "",
      // Subject teachers see names and roll numbers only.
      record: records ? { admissionNo: s.admissionNo, birthDate: day(s.birthDate), account: s.user ? toUserDTO(s.user) : null, codePending: !!s.claimCodeHash && s.claimCodeExpiresAt! > new Date() } : null,
    })),
    nextCursor: rows.length > 100 ? String(offset + 100) : null,
  };
}

async function manage(ctx: RequestContext, institutionId: string) {
  const a = await staffAccess(ctx, institutionId, { write: true });
  need(a, "institution.students.manage");
  return a;
}
async function openClass(ctx: RequestContext, institutionId: string, id: string) {
  const c = await prisma.classSection.findFirst({ where: { workspaceId: ctx.workspace.id, institutionId, id, status: { not: "ARCHIVED" } } });
  if (!c) throw notFound("That class");
  return c;
}
async function student(ctx: RequestContext, institutionId: string, id: string) {
  const s = await prisma.studentRecord.findFirst({ where: { workspaceId: ctx.workspace.id, institutionId, id }, include: { enrollments: current } });
  if (!s) throw notFound("That student");
  return s;
}

export async function createStudents(ctx: RequestContext, institutionId: string, rows: z.infer<typeof studentSchema>[]) {
  await manage(ctx, institutionId);
  for (const id of new Set(rows.map((r) => r.classId))) if (id) await openClass(ctx, institutionId, id);
  const base = { workspaceId: ctx.workspace.id, institutionId };
  await prisma
    .$transaction(
      async (tx) => {
        const made = await tx.studentRecord.createManyAndReturn({ data: rows.map((r) => ({ ...base, admissionNo: r.admissionNo, fullName: r.fullName, birthDate: r.birthDate ? new Date(r.birthDate) : null })), select: { id: true, admissionNo: true } });
        const ids = new Map(made.map((m) => [m.admissionNo, m.id]));
        await tx.studentEnrollment.createMany({ data: rows.filter((r) => r.classId).map((r) => ({ ...base, studentId: ids.get(r.admissionNo)!, classId: r.classId!, rollNumber: r.rollNumber })) });
        await record(tx, ctx, { institutionId, action: "student.create", target: ["student", made.length === 1 ? made[0].id : "import"], summary: `Added ${made.length} student record${made.length === 1 ? "" : "s"}` });
      },
      { timeout: 20_000 },
    )
    .catch((e) => {
      if ((e as { code?: string }).code === "P2002") throw new AppError("CONFLICT", "An admission number or class roll number is already in use. Nothing was added.");
      throw e;
    });
  return { added: rows.length };
}
export const importStudents = (ctx: RequestContext, institutionId: string, d: z.infer<typeof importStudentsSchema>) => createStudents(ctx, institutionId, d.rows.map((r) => ({ ...r, classId: d.classId })));

/** Moves a student to another class; the old enrollment is kept as history and stops giving access. */
export async function moveStudent(ctx: RequestContext, institutionId: string, studentId: string, d: z.infer<typeof moveStudentSchema>) {
  const a = await manage(ctx, institutionId);
  const [s, c] = [await student(ctx, institutionId, studentId), await openClass(ctx, institutionId, d.classId)];
  if (s.status === "WITHDRAWN") throw invalid("This student has left. Reactivate the record first.");
  await prisma.$transaction(async (tx) => {
    await tx.studentEnrollment.updateMany({ where: { studentId, endedAt: null }, data: { endedAt: new Date(), endReason: "transferred" } });
    await tx.studentEnrollment.create({ data: { workspaceId: ctx.workspace.id, institutionId, studentId, classId: c.id, rollNumber: d.rollNumber } });
    await record(tx, ctx, {
      institutionId, action: "student.transfer", target: ["student", studentId], summary: `Moved a student to ${classLabel(c)}`,
      notify: s.userId ? [{ userId: s.userId, text: `Your class at ${a.institution.name} changed.`, href: `/workspace/student/${institutionId}` }] : [],
    });
  });
  return { ok: true };
}

/** suspend / reactivate / withdraw the record, or unlink the student's account from it. */
export async function setStudentStatus(ctx: RequestContext, institutionId: string, studentId: string, action: "suspend" | "reactivate" | "withdraw" | "unlink") {
  const a = await manage(ctx, institutionId);
  const s = await student(ctx, institutionId, studentId);
  await prisma.$transaction(async (tx) => {
    if (action === "unlink") changed(await tx.studentRecord.updateMany({ where: { id: studentId, userId: { not: null } }, data: { userId: null, linkedAt: null } }), "No account is linked to this student.");
    else {
      const status = ({ suspend: "SUSPENDED", reactivate: "ACTIVE", withdraw: "WITHDRAWN" } as const)[action];
      changed(await tx.studentRecord.updateMany({ where: { id: studentId, status: { not: status } }, data: { status } }));
      if (action === "withdraw") await tx.studentEnrollment.updateMany({ where: { studentId, endedAt: null }, data: { endedAt: new Date(), endReason: "withdrawn" } });
    }
    const guardians = action === "unlink" ? [] : await tx.guardianLink.findMany({ where: { studentId, status: "ACTIVE", guardianId: { not: null } }, select: { guardianId: true } });
    const notice = `Student access at ${a.institution.name} was ${action === "reactivate" ? "restored" : "changed"}.`;
    await record(tx, ctx, {
      institutionId, action: `student.${action}`, target: ["student", studentId], summary: `${{ suspend: "Suspended", reactivate: "Reactivated", withdraw: "Withdrew", unlink: "Unlinked the account of" }[action]} a student`,
      notify: [...(s.userId ? [s.userId] : []), ...guardians.map((g) => g.guardianId!)].map((userId) => ({ userId, text: notice, href: "/workspace" })),
    });
  });
  return { ok: true };
}

/** A new one-time enrollment code (replacing any earlier one). Shown once; only its hash is kept. */
export async function issueEnrollmentCode(ctx: RequestContext, institutionId: string, studentId: string) {
  const a = await staffAccess(ctx, institutionId, { write: true });
  const s = await student(ctx, institutionId, studentId);
  const classId = s.enrollments[0]?.classId;
  if (!can(a, "institution.students.verify_enrollment") && !(classId && a.classes.get(classId)?.has("CLASS_TEACHER"))) throw forbidden("Only the class teacher or registrar can issue enrollment codes.");
  if (s.userId) throw invalid("This student already has a linked account.");
  const c = await newCode();
  await prisma.$transaction(async (tx) => {
    changed(await tx.studentRecord.updateMany({ where: { id: studentId, userId: null, status: "ACTIVE" }, data: { claimCodeHash: c.hash, claimCodeExpiresAt: c.expiresAt } }));
    await record(tx, ctx, { institutionId, action: "student.issue_code", target: ["student", studentId], summary: "Issued an enrollment code" });
  });
  return { code: c.code, expiresAt: c.expiresAt.toISOString() };
}

// ------------------------------------------------------------------ the student's side

/** Class names a student can pick from. No teachers, no rosters. */
export async function enrollmentOptions(ctx: RequestContext, slug: string) {
  const inst = await prisma.institution.findFirst({ where: { workspaceId: ctx.workspace.id, slug, status: "VERIFIED", acceptsEnrollmentClaims: true }, select: { id: true, name: true } });
  if (!inst) throw notFound("That institution");
  const classes = await prisma.classSection.findMany({ where: { institutionId: inst.id, status: "ACTIVE" }, include: { year: { select: { name: true } } }, orderBy: [{ grade: "asc" }, { section: "asc" }] });
  return { name: inst.name, classes: classes.map((c) => ({ id: c.id, label: `${classLabel(c)} (${c.year.name})` })) };
}

async function reviewersOf(institutionId: string, classId: string | null) {
  const teachers = classId ? await prisma.teacherAssignment.findMany({ where: { classId, kind: "CLASS_TEACHER", endedAt: null, membership: activeMembership() }, select: { membership: { select: { userId: true } } } }) : [];
  return [...(await staffWith(prisma, institutionId, "institution.students.verify_enrollment")), ...teachers.map((t) => t.membership.userId)];
}

export async function createClaim(ctx: RequestContext, slug: string, d: z.infer<typeof enrollmentClaimSchema>) {
  // Also caps guesses at enrollment codes.
  await rateLimit(`enroll:${ctx.actor.id}`, 10, 3600, "Too many enrollment attempts. Try again in an hour.");
  const inst = await prisma.institution.findFirst({ where: { workspaceId: ctx.workspace.id, slug, status: "VERIFIED" } });
  if (!inst) throw notFound("That institution");
  if (!inst.acceptsEnrollmentClaims) throw forbidden("This institution isn’t taking enrollment requests right now.");
  if (await prisma.studentRecord.findUnique({ where: { institutionId_userId: { institutionId: inst.id, userId: ctx.actor.id } } })) throw new AppError("CONFLICT", "Your account is already linked here.");
  if (!d.code && !d.classId) throw invalid("Choose your class, or enter the code your institution gave you.");
  if (d.classId && !(await prisma.classSection.findFirst({ where: { institutionId: inst.id, id: d.classId, status: "ACTIVE" } }))) throw notFound("That class");
  await prisma.$transaction(async (tx) => {
    let verified: { id: string; classId: string | null } | null = null;
    if (d.code) {
      const codeHash = await hashCode(d.code);
      const s = await tx.studentRecord.findFirst({ where: { institutionId: inst.id, claimCodeHash: codeHash, claimCodeExpiresAt: { gt: new Date() }, userId: null, status: "ACTIVE" }, include: { enrollments: current } });
      if (!s) throw invalid("That code isn’t valid here or has expired. Ask your institution for a new one.");
      changed(await tx.studentRecord.updateMany({ where: { id: s.id, claimCodeHash: codeHash }, data: { claimCodeHash: null, claimCodeExpiresAt: null } }), "That code was just used.");
      verified = { id: s.id, classId: s.enrollments[0]?.classId ?? null };
    }
    const classId = verified ? verified.classId : d.classId;
    const c = await tx.enrollmentClaim.create({
      data: { workspaceId: ctx.workspace.id, institutionId: inst.id, userId: ctx.actor.id, classId, fullName: d.fullName, admissionNo: d.admissionNo, rollNumber: d.rollNumber, note: d.note, studentId: verified?.id ?? null, codeVerified: !!verified },
    }).catch((e) => {
      if ((e as { code?: string }).code === "P2002") throw new AppError("CONFLICT", "You already have an enrollment request here.");
      throw e;
    });
    await record(tx, ctx, {
      institutionId: inst.id, action: "enrollment.request", target: ["claim", c.id], summary: "New enrollment request",
      notify: [
        ...(await reviewersOf(inst.id, classId)).filter((u) => u !== ctx.actor.id).map((userId) => ({ userId, text: `New enrollment request at ${inst.name}`, href: `/workspace/institution/${inst.id}/enrollment` })),
        { userId: ctx.actor.id, text: `Your enrollment request to ${inst.name} is waiting for verification.`, href: "/workspace" },
      ],
    });
  });
  return { status: "PENDING" };
}

export async function updateMyClaim(ctx: RequestContext, claimId: string, d: { action: "answer" | "cancel"; note: string }) {
  const c = await prisma.enrollmentClaim.findFirst({ where: { workspaceId: ctx.workspace.id, id: claimId, userId: ctx.actor.id }, include: { institution: { select: { name: true } } } });
  if (!c) throw notFound("That request");
  if (d.action === "answer" && !d.note) throw invalid("Write your answer first.");
  await prisma.$transaction(async (tx) => {
    if (d.action === "cancel") changed(await tx.enrollmentClaim.updateMany({ where: { id: c.id, status: { in: [...OPEN] } }, data: { status: "CANCELED" } }));
    else changed(await tx.enrollmentClaim.updateMany({ where: { id: c.id, status: "NEEDS_INFO" }, data: { status: "PENDING", note: d.note } }));
    await record(tx, ctx, {
      institutionId: c.institutionId, action: `enrollment.${d.action}`, target: ["claim", c.id], summary: d.action === "cancel" ? "An enrollment request was canceled" : "A student answered a question about their enrollment request",
      notify: d.action === "answer" ? (await reviewersOf(c.institutionId, c.classId)).map((userId) => ({ userId, text: `An enrollment request at ${c.institution.name} has new information.`, href: `/workspace/institution/${c.institutionId}/enrollment` })) : [],
    });
  });
  return { ok: true };
}

/** The student's own class: teachers, announcements and resources. Never the roster. */
export async function studentWorkspace(ctx: RequestContext, institutionId: string) {
  const s = await myStudentRecord(ctx, institutionId);
  const classId = s.enrollments[0]?.classId ?? null;
  const [cls, announcements, resources, guardians] = await Promise.all([
    classId ? classSummary(institutionId, classId) : null,
    announcementsFor(ctx, institutionId, { classIds: classId ? [classId] : [], audiences: ["PUBLIC", "MEMBERS"] }),
    classId ? resourcesFor(ctx, institutionId, classId) : [],
    prisma.guardianLink.findMany({ where: { studentId: s.id, status: { notIn: ["REJECTED", "REVOKED"] } }, orderBy: { createdAt: "asc" } }),
  ]);
  return {
    institution: { id: s.institution.id, slug: s.institution.slug, name: s.institution.name },
    student: { fullName: s.fullName, admissionNo: s.admissionNo, rollNumber: s.enrollments[0]?.rollNumber ?? "" },
    class: cls && { id: cls.id, label: cls.label, year: cls.year, program: cls.program, teachers: cls.teachers.map((t) => ({ kind: t.kind, name: t.name, subject: t.subject })) },
    announcements,
    resources,
    guardians: guardians.map((g) => ({ id: g.id, name: g.guardianName, relationship: g.relationship, status: g.status, consented: !!g.studentConsentAt })),
  };
}

// ------------------------------------------------------------------ staff review

export async function listClaims(ctx: RequestContext, institutionId: string, f: { classId?: string; closed?: boolean }) {
  const a = await staffAccess(ctx, institutionId);
  const all = can(a, "institution.students.verify_enrollment");
  const mine = [...a.classes].filter(([, k]) => k.has("CLASS_TEACHER")).map(([id]) => id);
  if (!all && !mine.length) throw forbidden("Enrollment requests are reviewed by class teachers and the registrar.");
  if (f.classId && !classAbilities(a, f.classId).reviewEnrollment) throw forbidden("You can only review requests for your own class.");
  const rows = await prisma.enrollmentClaim.findMany({
    where: {
      workspaceId: ctx.workspace.id, institutionId,
      status: f.closed ? { notIn: [...OPEN] } : { in: [...OPEN] },
      // Escalated and flagged requests are for the registrar.
      ...(all ? (f.classId ? { classId: f.classId } : {}) : { classId: { in: f.classId ? [f.classId] : mine }, escalated: false, flagged: false }),
    },
    include: { user: { select: userSelect }, class: { select: { grade: true, section: true } } },
    orderBy: { createdAt: f.closed ? "desc" : "asc" },
    take: 100,
  });
  const candidates = f.closed || !rows.length ? [] : await prisma.studentRecord.findMany({
    where: {
      institutionId, status: "ACTIVE",
      ...(all ? {} : { enrollments: { some: { classId: { in: mine }, endedAt: null } } }),
      OR: rows.flatMap((r) => [
        { fullName: { equals: r.fullName, mode: "insensitive" as const } },
        ...(r.studentId ? [{ id: r.studentId }] : []),
        ...(r.admissionNo ? [{ admissionNo: r.admissionNo }] : []),
        ...(r.rollNumber && r.classId ? [{ enrollments: { some: { classId: r.classId, rollNumber: r.rollNumber, endedAt: null } } }] : []),
      ]),
    },
    include: { enrollments: current },
    take: 500,
  });
  const same = (x: string, y: string) => x.toLowerCase() === y.toLowerCase();
  return rows.map((r) => {
    const matches = candidates
      .map((s) => {
        const e = s.enrollments[0];
        const on = [
          r.codeVerified && r.studentId === s.id && "one-time code",
          r.admissionNo && r.admissionNo === s.admissionNo && "admission number",
          r.rollNumber && e?.classId === r.classId && e?.rollNumber === r.rollNumber && "roll number",
          same(r.fullName, s.fullName) && "name",
        ].filter((x): x is string => !!x);
        return { id: s.id, fullName: s.fullName, admissionNo: s.admissionNo, rollNumber: e?.rollNumber ?? "", className: e ? classLabel(e.class) : null, linked: !!s.userId, on };
      })
      .filter((m) => m.on.length && (!r.codeVerified || m.id === r.studentId))
      .sort((x, y) => y.on.length - x.on.length)
      .slice(0, 5);
    const warnings = [
      !f.closed && !matches.length && "No roster record matches what was entered.",
      matches[0]?.linked && "The closest record is already linked to another account.",
      matches[0] && !same(matches[0].fullName, r.fullName) && "The name differs from the roster record.",
      rows.some((o) => o.id !== r.id && ((!!r.admissionNo && o.admissionNo === r.admissionNo) || (!!r.rollNumber && o.rollNumber === r.rollNumber && o.classId === r.classId))) && "Someone else entered the same number.",
      r.flagged && "Flagged as suspicious.",
    ].filter((w): w is string => !!w);
    return {
      id: r.id, status: r.status, user: toUserDTO(r.user), fullName: r.fullName, admissionNo: r.admissionNo, rollNumber: r.rollNumber, note: r.note,
      classId: r.classId, className: r.class ? classLabel(r.class) : null, codeVerified: r.codeVerified, escalated: r.escalated, flagged: r.flagged,
      method: r.method, reviewMessage: r.reviewMessage, createdAt: r.createdAt.toISOString(), matches, warnings,
    };
  });
}

export async function decideClaim(ctx: RequestContext, institutionId: string, claimId: string, d: z.infer<typeof decideClaimSchema>) {
  const a = await staffAccess(ctx, institutionId, { write: true });
  const c = await prisma.enrollmentClaim.findFirst({ where: { workspaceId: ctx.workspace.id, institutionId, id: claimId } });
  const registrar = can(a, "institution.students.verify_enrollment");
  const teachesClass = (id: string | null | undefined) => !!id && !!a.classes.get(id)?.has("CLASS_TEACHER");
  // Another class's request doesn't exist for this teacher, whatever id they send.
  if (!c || (!registrar && (!teachesClass(c.classId) || c.escalated || c.flagged))) throw notFound("That enrollment request");
  if (c.userId === ctx.actor.id) throw forbidden("You can’t decide your own enrollment request.");

  const href = `/workspace/student/${institutionId}`;
  const open = { id: c.id, status: { in: [...OPEN] } };
  await prisma.$transaction(async (tx) => {
    const tell = (text: string, to = "/workspace") => [{ userId: c.userId, text, href: to }];
    const log = (action: string, summary: string, notify: { userId: string; text: string; href: string }[] = []) => record(tx, ctx, { institutionId, action: `enrollment.${action}`, target: ["claim", c.id], summary, notify });
    const reviewed = { reviewedById: ctx.actor.id, reviewMessage: d.message };
    if (d.action === "approve") {
      const studentId = c.codeVerified ? c.studentId! : d.studentId;
      if (!studentId) throw invalid("Choose the roster record this student matches.");
      const method = c.codeVerified ? "code" : d.method;
      if (!method) throw invalid("Say how you confirmed the student’s identity. A roll number alone isn’t enough.");
      const s = await tx.studentRecord.findFirst({ where: { institutionId, id: studentId }, include: { enrollments: current } });
      if (!s || (!registrar && !teachesClass(s.enrollments[0]?.classId))) throw notFound("That student record");
      changed(await tx.enrollmentClaim.updateMany({ where: open, data: { status: "APPROVED", studentId, method, ...reviewed } }));
      changed(
        await tx.studentRecord.updateMany({ where: { id: studentId, userId: null, status: "ACTIVE" }, data: { userId: c.userId, linkedAt: new Date(), claimCodeHash: null, claimCodeExpiresAt: null } }),
        "That roster record is already linked to an account, or isn’t active.",
      );
      await log("approve", `Approved an enrollment (verified by ${method.replace("_", " ")})`, tell(`${a.institution.name} verified your enrollment.`, href));
    } else if (d.action === "reject" || d.action === "duplicate") {
      changed(await tx.enrollmentClaim.updateMany({ where: open, data: { status: d.action === "reject" ? "REJECTED" : "DUPLICATE", ...reviewed } }));
      await log(d.action, d.action === "reject" ? "Rejected an enrollment request" : "Closed a duplicate enrollment request", tell(`${a.institution.name} didn’t approve your enrollment request.`));
    } else if (d.action === "request_info") {
      if (!d.message) throw invalid("Say what the student should provide.");
      changed(await tx.enrollmentClaim.updateMany({ where: open, data: { status: "NEEDS_INFO", ...reviewed } }));
      await log("request_info", "Asked a student for more information", tell(`${a.institution.name} needs more information about your enrollment.`));
    } else {
      const flag = d.action === "flag" ? { flagged: true } : { escalated: true };
      changed(await tx.enrollmentClaim.updateMany({ where: open, data: { ...flag, reviewMessage: d.message } }));
      const registrars = await staffWith(tx, institutionId, "institution.students.verify_enrollment");
      await log(d.action, d.action === "flag" ? "Flagged an enrollment request as suspicious" : "Escalated an enrollment request to the registrar", registrars.filter((u) => u !== ctx.actor.id).map((userId) => ({ userId, text: `An enrollment request at ${a.institution.name} needs the registrar.`, href: `/workspace/institution/${institutionId}/enrollment` })));
    }
  });
  return { ok: true };
}
