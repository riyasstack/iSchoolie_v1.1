/** Academic structure, classes, teaching assignments, announcements and class resources. */
import type { z } from "zod";
import { prisma } from "../database/db";
import type { RequestContext } from "../auth/context";
import { AppError, forbidden, invalid, notFound } from "../api/errors";
import { structureSchemas } from "@/lib/institutions";
import type { announcementSchema, assignTeacherSchema, createClassSchema, resourceSchema, StructureKind, updateClassSchema } from "@/lib/institutions";
import { activeMembership, can, classAbilities, day, need, record, staffAccess } from "./access";
import { announcementsFor, classLabel, classSummary, resourcesFor } from "./classroom";
import { deletePrivateFile, savePrivateFile } from "./files";

const isFkViolation = (e: unknown) => (e as { code?: string }).code === "P2003";

// ------------------------------------------------------------------ structure

export async function structure(ctx: RequestContext, institutionId: string) {
  await staffAccess(ctx, institutionId);
  const where = { workspaceId: ctx.workspace.id, institutionId };
  const [years, terms, departments, programs, subjects] = await Promise.all([
    prisma.academicYear.findMany({ where, orderBy: { startsOn: "desc" } }),
    prisma.academicTerm.findMany({ where, orderBy: { startsOn: "asc" } }),
    prisma.department.findMany({ where, orderBy: { name: "asc" } }),
    prisma.academicProgram.findMany({ where, orderBy: { name: "asc" } }),
    prisma.subject.findMany({ where, orderBy: { name: "asc" } }),
  ]);
  return {
    years: years.map((y) => ({ id: y.id, name: y.name, startsOn: day(y.startsOn)!, endsOn: day(y.endsOn)!, isCurrent: y.isCurrent })),
    terms: terms.map((t) => ({ id: t.id, name: t.name, yearId: t.yearId, startsOn: day(t.startsOn)!, endsOn: day(t.endsOn)! })),
    departments: departments.map((d) => ({ id: d.id, name: d.name })),
    programs: programs.map((p) => ({ id: p.id, name: p.name, departmentId: p.departmentId })),
    subjects: subjects.map((s) => ({ id: s.id, name: s.name, code: s.code, departmentId: s.departmentId })),
  };
}

/** Creates (id null) or updates one item. Related ids are tied to this institution by the database. */
export async function saveStructure(ctx: RequestContext, institutionId: string, kind: StructureKind, id: string | null, body: unknown) {
  const a = await staffAccess(ctx, institutionId, { write: true });
  need(a, "institution.structure.manage");
  const scope = { workspaceId: ctx.workspace.id, institutionId };
  const dates = (d: { startsOn: string; endsOn: string }) => {
    if (d.endsOn <= d.startsOn) throw invalid("The end date must be after the start date.");
    return { startsOn: new Date(d.startsOn), endsOn: new Date(d.endsOn) };
  };
  const one = (r: { count: number }) => {
    if (r.count !== 1) throw notFound("That item");
  };
  const input = structureSchemas[kind].parse(body);
  try {
    await prisma.$transaction(async (tx) => {
      if (kind === "years") {
        const d = structureSchemas.years.parse(body);
        const data = { name: d.name, isCurrent: d.isCurrent, ...dates(d) };
        if (d.isCurrent) await tx.academicYear.updateMany({ where: { ...scope, isCurrent: true }, data: { isCurrent: false } });
        if (id) one(await tx.academicYear.updateMany({ where: { ...scope, id }, data }));
        else await tx.academicYear.create({ data: { ...scope, ...data } });
      } else if (kind === "terms") {
        const d = structureSchemas.terms.parse(body);
        const year = await tx.academicYear.findFirst({ where: { ...scope, id: d.yearId } });
        if (!year) throw notFound("That academic year");
        const data = { name: d.name, yearId: d.yearId, ...dates(d) };
        if (data.startsOn < year.startsOn || data.endsOn > year.endsOn) throw invalid("A term must fall inside its academic year.");
        if (id) one(await tx.academicTerm.updateMany({ where: { ...scope, id }, data }));
        else await tx.academicTerm.create({ data: { ...scope, ...data } });
      } else if (kind === "departments") {
        const d = structureSchemas.departments.parse(body);
        if (id) one(await tx.department.updateMany({ where: { ...scope, id }, data: d }));
        else await tx.department.create({ data: { ...scope, ...d } });
      } else if (kind === "programs") {
        const d = structureSchemas.programs.parse(body);
        if (id) one(await tx.academicProgram.updateMany({ where: { ...scope, id }, data: d }));
        else await tx.academicProgram.create({ data: { ...scope, ...d } });
      } else {
        const d = structureSchemas.subjects.parse(body);
        if (id) one(await tx.subject.updateMany({ where: { ...scope, id }, data: d }));
        else await tx.subject.create({ data: { ...scope, ...d } });
      }
      await record(tx, ctx, { institutionId, action: `structure.${id ? "update" : "create"}`, target: [kind, id ?? input.name], summary: `${id ? "Updated" : "Added"} ${input.name} (${kind})` });
    });
  } catch (e) {
    if (isFkViolation(e)) throw notFound("That department");
    throw e;
  }
  return structure(ctx, institutionId);
}

export async function deleteStructure(ctx: RequestContext, institutionId: string, kind: StructureKind, id: string) {
  const a = await staffAccess(ctx, institutionId, { write: true });
  need(a, "institution.structure.manage");
  const where = { workspaceId: ctx.workspace.id, institutionId, id };
  try {
    await prisma.$transaction(async (tx) => {
      const r =
        kind === "years" ? await tx.academicYear.deleteMany({ where })
        : kind === "terms" ? await tx.academicTerm.deleteMany({ where })
        : kind === "departments" ? await tx.department.deleteMany({ where })
        : kind === "programs" ? await tx.academicProgram.deleteMany({ where })
        : await tx.subject.deleteMany({ where });
      if (!r.count) throw notFound("That item");
      await record(tx, ctx, { institutionId, action: "structure.delete", target: [kind, id], summary: `Removed an item from ${kind}` });
    });
  } catch (e) {
    if (isFkViolation(e)) throw new AppError("CONFLICT", "This is in use by a class, subject or program, so it can’t be removed.");
    throw e;
  }
  return structure(ctx, institutionId);
}

// ------------------------------------------------------------------ classes

export async function listClasses(ctx: RequestContext, institutionId: string, yearId?: string) {
  const a = await staffAccess(ctx, institutionId);
  const rows = await prisma.classSection.findMany({
    where: { workspaceId: ctx.workspace.id, institutionId, ...(yearId ? { yearId } : {}), ...(can(a, "institution.classes.read") ? {} : { id: { in: [...a.classes.keys()] } }) },
    include: {
      year: { select: { name: true } },
      assignments: { where: { kind: "CLASS_TEACHER", endedAt: null, membership: activeMembership() }, select: { membership: { select: { professionalName: true, user: { select: { displayName: true } } } } } },
      _count: { select: { enrollments: { where: { endedAt: null } } } },
    },
    orderBy: [{ year: { startsOn: "desc" } }, { grade: "asc" }, { section: "asc" }],
    take: 500,
  });
  return rows.map((c) => {
    const t = c.assignments[0]?.membership;
    return { id: c.id, label: classLabel(c), yearId: c.yearId, year: c.year.name, status: c.status, classTeacher: t ? t.professionalName || t.user.displayName : null, students: c._count.enrollments };
  });
}

const findClass = (ctx: RequestContext, institutionId: string, id: string) => prisma.classSection.findFirst({ where: { workspaceId: ctx.workspace.id, institutionId, id } });

export async function getClass(ctx: RequestContext, institutionId: string, classId: string) {
  const a = await staffAccess(ctx, institutionId);
  const abilities = classAbilities(a, classId);
  if (!abilities.read || !(await findClass(ctx, institutionId, classId))) throw notFound("That class");
  const [summary, announcements, resources] = await Promise.all([classSummary(institutionId, classId), announcementsFor(ctx, institutionId, { classIds: [classId], audiences: [] }), resourcesFor(ctx, institutionId, classId)]);
  return { ...summary, announcements, resources, can: { ...abilities, assign: can(a, "institution.classes.assign_teacher") } };
}

export async function createClass(ctx: RequestContext, institutionId: string, d: z.infer<typeof createClassSchema>) {
  const a = await staffAccess(ctx, institutionId, { write: true });
  need(a, "institution.classes.create");
  const year = await prisma.academicYear.findFirst({ where: { workspaceId: ctx.workspace.id, institutionId, id: d.yearId } });
  if (!year) throw notFound("That academic year");
  if (d.programId && !(await prisma.academicProgram.findFirst({ where: { institutionId, id: d.programId } }))) throw notFound("That program");
  return prisma.$transaction(async (tx) => {
    const c = await tx.classSection.create({ data: { workspaceId: ctx.workspace.id, institutionId, ...d } });
    await record(tx, ctx, { institutionId, action: "class.create", target: ["class", c.id], summary: `Created ${classLabel(c)} for ${year.name}` });
    return { id: c.id };
  });
}

export async function updateClass(ctx: RequestContext, institutionId: string, classId: string, d: z.infer<typeof updateClassSchema>) {
  const a = await staffAccess(ctx, institutionId, { write: true });
  need(a, "institution.classes.update");
  if (!(await findClass(ctx, institutionId, classId))) throw notFound("That class");
  await prisma.$transaction(async (tx) => {
    const c = await tx.classSection.update({ where: { id: classId }, data: d });
    await record(tx, ctx, { institutionId, action: "class.update", target: ["class", classId], summary: `Updated ${classLabel(c)}${d.status ? ` (${d.status.toLowerCase()})` : ""}` });
  });
  return getClass(ctx, institutionId, classId);
}

/** Assigning a new class teacher ends the previous one's responsibility; history is kept. */
export async function assignTeacher(ctx: RequestContext, institutionId: string, classId: string, d: z.infer<typeof assignTeacherSchema>) {
  const a = await staffAccess(ctx, institutionId, { write: true });
  need(a, "institution.classes.assign_teacher");
  const ws = ctx.workspace.id;
  const [c, m] = await Promise.all([
    findClass(ctx, institutionId, classId),
    prisma.institutionMembership.findFirst({ where: { workspaceId: ws, institutionId, id: d.membershipId, ...activeMembership() }, include: { user: { select: { displayName: true } } } }),
  ]);
  if (!c) throw notFound("That class");
  if (c.status === "ARCHIVED") throw invalid("This class is archived.");
  if (!m) throw invalid("Choose a current member of this institution.");
  if (d.subjectId && !(await prisma.subject.findFirst({ where: { institutionId, id: d.subjectId } }))) throw notFound("That subject");
  await prisma.$transaction(async (tx) => {
    if (d.kind === "CLASS_TEACHER") await tx.teacherAssignment.updateMany({ where: { classId, kind: "CLASS_TEACHER", endedAt: null }, data: { endedAt: new Date() } });
    await tx.teacherAssignment.create({ data: { workspaceId: ws, institutionId, classId, assignedById: ctx.actor.id, ...d } });
    await record(tx, ctx, {
      institutionId, action: "class.assign_teacher", target: ["class", classId], summary: `Assigned ${m.user.displayName} to ${classLabel(c)} as ${d.kind === "CLASS_TEACHER" ? "class" : "subject"} teacher`,
      notify: [{ userId: m.userId, text: `You were assigned to ${classLabel(c)} at ${a.institution.name}.`, href: `/workspace/institution/${institutionId}/classes/${classId}` }],
    });
  });
  return getClass(ctx, institutionId, classId);
}

export async function endAssignment(ctx: RequestContext, institutionId: string, classId: string, assignmentId: string) {
  const a = await staffAccess(ctx, institutionId, { write: true });
  need(a, "institution.classes.assign_teacher");
  await prisma.$transaction(async (tx) => {
    const r = await tx.teacherAssignment.updateMany({ where: { workspaceId: ctx.workspace.id, institutionId, classId, id: assignmentId, endedAt: null }, data: { endedAt: new Date() } });
    if (!r.count) throw notFound("That assignment");
    const t = await tx.teacherAssignment.findUniqueOrThrow({ where: { id: assignmentId }, include: { membership: { select: { userId: true } }, class: true } });
    await record(tx, ctx, {
      institutionId, action: "class.end_assignment", target: ["class", classId], summary: `Ended a teaching assignment in ${classLabel(t.class)}`,
      notify: [{ userId: t.membership.userId, text: `Your assignment to ${classLabel(t.class)} at ${a.institution.name} ended.`, href: `/workspace/institution/${institutionId}` }],
    });
  });
  return getClass(ctx, institutionId, classId);
}

// ------------------------------------------------------------------ announcements

export async function listAnnouncements(ctx: RequestContext, institutionId: string) {
  const a = await staffAccess(ctx, institutionId);
  const classIds = can(a, "institution.classes.read") ? (await prisma.classSection.findMany({ where: { institutionId }, select: { id: true } })).map((c) => c.id) : [...a.classes.keys()];
  return announcementsFor(ctx, institutionId, { classIds, audiences: ["PUBLIC", "STAFF", "MEMBERS"], take: 100 });
}

export async function createAnnouncement(ctx: RequestContext, institutionId: string, d: z.infer<typeof announcementSchema>) {
  const a = await staffAccess(ctx, institutionId, { write: true });
  if (d.classId ? !classAbilities(a, d.classId).publish : !can(a, "institution.announcements.publish")) throw forbidden("You can only post announcements to classes you teach.");
  if (d.classId && !(await findClass(ctx, institutionId, d.classId))) throw notFound("That class");
  await prisma.$transaction(async (tx) => {
    const row = await tx.institutionAnnouncement.create({ data: { workspaceId: ctx.workspace.id, institutionId, authorId: ctx.actor.id, ...d } });
    const students = d.classId
      ? await tx.studentRecord.findMany({ where: { institutionId, status: "ACTIVE", userId: { not: null }, enrollments: { some: { classId: d.classId, endedAt: null } } }, select: { userId: true } })
      : [];
    await record(tx, ctx, {
      institutionId, action: "announcement.publish", target: ["announcement", row.id], summary: `Published “${d.title}”`,
      notify: students.map((s) => ({ userId: s.userId!, text: `New class announcement from ${a.institution.name}`, href: `/workspace/student/${institutionId}` })),
    });
  });
  return { ok: true };
}

export async function deleteAnnouncement(ctx: RequestContext, institutionId: string, id: string) {
  const a = await staffAccess(ctx, institutionId, { write: true });
  const row = await prisma.institutionAnnouncement.findFirst({ where: { workspaceId: ctx.workspace.id, institutionId, id } });
  if (!row) throw notFound("That announcement");
  if (row.authorId !== ctx.actor.id) need(a, "institution.announcements.publish");
  await prisma.$transaction(async (tx) => {
    await tx.institutionAnnouncement.deleteMany({ where: { id } });
    await record(tx, ctx, { institutionId, action: "announcement.delete", target: ["announcement", id], summary: `Deleted “${row.title}”` });
  });
  return { ok: true };
}

// ------------------------------------------------------------------ resources

export async function addResource(ctx: RequestContext, institutionId: string, classId: string, d: z.infer<typeof resourceSchema>, file: File | null) {
  const a = await staffAccess(ctx, institutionId, { write: true });
  if (!classAbilities(a, classId).publish) throw forbidden("You can only add resources to classes you teach.");
  if (!(await findClass(ctx, institutionId, classId))) throw notFound("That class");
  if (!d.url && !file) throw invalid("Add a link or a file.");
  if (d.subjectId && !(await prisma.subject.findFirst({ where: { institutionId, id: d.subjectId } }))) throw notFound("That subject");
  const row = await prisma.classResource.create({ data: { workspaceId: ctx.workspace.id, institutionId, classId, addedById: ctx.actor.id, ...d } });
  if (file) {
    try {
      await savePrivateFile(ctx, file, { resourceId: row.id });
    } catch (e) {
      await prisma.classResource.delete({ where: { id: row.id } });
      throw e;
    }
  }
  await record(prisma, ctx, { institutionId, action: "resource.add", target: ["resource", row.id], summary: `Added the resource “${d.title}”` });
  return getClass(ctx, institutionId, classId);
}

export async function deleteResource(ctx: RequestContext, institutionId: string, classId: string, id: string) {
  const a = await staffAccess(ctx, institutionId, { write: true });
  const row = await prisma.classResource.findFirst({ where: { workspaceId: ctx.workspace.id, institutionId, classId, id }, include: { file: true } });
  const abilities = classAbilities(a, classId);
  if (!row || !abilities.read) throw notFound("That resource");
  // Subject teachers remove their own; the class teacher and academic managers remove any.
  const manages = a.classes.get(classId)?.has("CLASS_TEACHER") || can(a, "institution.announcements.publish");
  if (!abilities.publish || (row.addedById !== ctx.actor.id && !manages)) throw forbidden("You can only remove resources you added.");
  if (row.file) await deletePrivateFile(row.file);
  await prisma.classResource.delete({ where: { id } });
  await record(prisma, ctx, { institutionId, action: "resource.delete", target: ["resource", id], summary: `Removed the resource “${row.title}”` });
  return getClass(ctx, institutionId, classId);
}

// ------------------------------------------------------------------ overview

/** Counts from current rows, limited to what this person may see (null = not theirs to see). */
export async function overview(ctx: RequestContext, institutionId: string) {
  const a = await staffAccess(ctx, institutionId);
  const w = { workspaceId: ctx.workspace.id, institutionId };
  const when = (ok: boolean, q: () => Promise<number>) => (ok ? q() : Promise.resolve(null));
  const verify = can(a, "institution.students.verify_enrollment");
  const myClasses = [...a.classes].filter(([, k]) => k.has("CLASS_TEACHER")).map(([id]) => id);
  const [staff, staffRequests, classes, students, linkedStudents, claims, guardians] = await Promise.all([
    when(can(a, "institution.members.read"), () => prisma.institutionMembership.count({ where: { ...w, ...activeMembership() } })),
    when(can(a, "institution.members.approve"), () => prisma.institutionMembership.count({ where: { ...w, status: "REQUESTED" } })),
    when(can(a, "institution.classes.read"), () => prisma.classSection.count({ where: { ...w, status: "ACTIVE" } })),
    when(can(a, "institution.students.read"), () => prisma.studentRecord.count({ where: { ...w, status: "ACTIVE" } })),
    when(can(a, "institution.students.read"), () => prisma.studentRecord.count({ where: { ...w, status: "ACTIVE", userId: { not: null } } })),
    when(verify || myClasses.length > 0, () => prisma.enrollmentClaim.count({ where: { ...w, status: { in: ["PENDING", "NEEDS_INFO"] }, ...(verify ? {} : { classId: { in: myClasses }, escalated: false, flagged: false }) } })),
    when(can(a, "institution.guardians.review"), () => prisma.guardianLink.count({ where: { ...w, status: { in: ["REQUESTED", "PENDING_REVIEW"] } } })),
  ]);
  return { staff, staffRequests, classes, students, linkedStudents, claims, guardians };
}
