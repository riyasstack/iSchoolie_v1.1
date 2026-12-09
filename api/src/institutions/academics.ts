/** Academic structure, classes, teaching assignments, announcements, class resources and the overview. Ported from web/src/server/institutions/academics.ts. */
import type { z } from "zod";
import { and, asc, count, desc, eq, inArray, isNotNull, isNull, sql, type SQL } from "drizzle-orm";
import * as t from "../db/schema";
import { ApiError, forbidden, invalid, notFound } from "../common/api-error";
import { rid } from "../social/posts";
import type { FileStorage } from "../social/storage";
import type { Scope } from "../social/scope";
import { structureSchemas, type StructureKind } from "@ischoolie/shared/institutions";
import type { announcementSchema, assignTeacherSchema, createClassSchema, resourceSchema, updateClassSchema } from "@ischoolie/shared/institutions";
import { activeMembership, can, classAbilities, day, need, record, staffAccess } from "./access";
import { announcementsFor, classLabel, classSummary, resourcesFor } from "./classroom";
import { deletePrivateFile, savePrivateFile, type UploadedDoc } from "./files";

/** Postgres foreign-key violation (possibly wrapped by Drizzle). */
function isFkViolation(e: unknown): boolean {
  for (let x = e as { code?: string; cause?: unknown } | undefined, i = 0; x && i < 5; x = x.cause as typeof x, i++) if (x.code === "23503") return true;
  return false;
}

const n = async (q: Promise<{ n: number }[]>) => Number((await q)[0]?.n ?? 0);

// ------------------------------------------------------------------ structure

export async function structure(s: Scope, institutionId: string) {
  await staffAccess(s, institutionId);
  const ws = s.ctx.workspace.id;
  const years = await s.tx.select().from(t.academicYear).where(and(eq(t.academicYear.workspaceId, ws), eq(t.academicYear.institutionId, institutionId))).orderBy(desc(t.academicYear.startsOn));
  const terms = await s.tx.select().from(t.academicTerm).where(and(eq(t.academicTerm.workspaceId, ws), eq(t.academicTerm.institutionId, institutionId))).orderBy(asc(t.academicTerm.startsOn));
  const departments = await s.tx.select().from(t.department).where(and(eq(t.department.workspaceId, ws), eq(t.department.institutionId, institutionId))).orderBy(asc(t.department.name));
  const programs = await s.tx.select().from(t.academicProgram).where(and(eq(t.academicProgram.workspaceId, ws), eq(t.academicProgram.institutionId, institutionId))).orderBy(asc(t.academicProgram.name));
  const subjects = await s.tx.select().from(t.subject).where(and(eq(t.subject.workspaceId, ws), eq(t.subject.institutionId, institutionId))).orderBy(asc(t.subject.name));
  return {
    years: years.map((y) => ({ id: y.id, name: y.name, startsOn: day(y.startsOn)!, endsOn: day(y.endsOn)!, isCurrent: y.isCurrent })),
    terms: terms.map((x) => ({ id: x.id, name: x.name, yearId: x.yearId, startsOn: day(x.startsOn)!, endsOn: day(x.endsOn)! })),
    departments: departments.map((d) => ({ id: d.id, name: d.name })),
    programs: programs.map((p) => ({ id: p.id, name: p.name, departmentId: p.departmentId })),
    subjects: subjects.map((x) => ({ id: x.id, name: x.name, code: x.code, departmentId: x.departmentId })),
  };
}

type StructureTable = typeof t.academicYear | typeof t.academicTerm | typeof t.department | typeof t.academicProgram | typeof t.subject;
const TABLES: Record<StructureKind, StructureTable> = { years: t.academicYear, terms: t.academicTerm, departments: t.department, programs: t.academicProgram, subjects: t.subject };

/** Creates (id null) or updates one item. Related ids are tied to this institution by the database. */
export async function saveStructure(s: Scope, institutionId: string, kind: StructureKind, id: string | null, body: unknown) {
  const a = await staffAccess(s, institutionId, { write: true });
  need(a, "institution.structure.manage");
  const ws = s.ctx.workspace.id;
  const scope = { workspaceId: ws, institutionId };
  const dates = (d: { startsOn: string; endsOn: string }) => {
    if (d.endsOn <= d.startsOn) throw invalid("The end date must be after the start date.");
    return { startsOn: new Date(d.startsOn), endsOn: new Date(d.endsOn) };
  };
  const table = TABLES[kind];
  const mine = (extra?: SQL) => and(eq(table.workspaceId, ws), eq(table.institutionId, institutionId), extra);
  const one = (r: { rowCount: number | null }) => {
    if (r.rowCount !== 1) throw notFound("That item");
  };
  const input = structureSchemas[kind].parse(body);
  const save = async (data: Record<string, unknown>) => {
    if (id) one(await s.tx.update(table).set(data).where(mine(eq(table.id, id))));
    else await s.tx.insert(table).values({ id: rid(), ...scope, ...data } as never);
  };
  try {
    await s.tx.transaction(async () => {
      if (kind === "years") {
        const d = structureSchemas.years.parse(body);
        if (d.isCurrent) await s.tx.update(t.academicYear).set({ isCurrent: false }).where(and(eq(t.academicYear.workspaceId, ws), eq(t.academicYear.institutionId, institutionId), eq(t.academicYear.isCurrent, true)));
        await save({ name: d.name, isCurrent: d.isCurrent, ...dates(d) });
      } else if (kind === "terms") {
        const d = structureSchemas.terms.parse(body);
        const [year] = await s.tx.select().from(t.academicYear).where(and(eq(t.academicYear.workspaceId, ws), eq(t.academicYear.institutionId, institutionId), eq(t.academicYear.id, d.yearId))).limit(1);
        if (!year) throw notFound("That academic year");
        const data = { name: d.name, yearId: d.yearId, ...dates(d) };
        if (data.startsOn < year.startsOn || data.endsOn > year.endsOn) throw invalid("A term must fall inside its academic year.");
        await save(data);
      } else if (kind === "departments") {
        await save(structureSchemas.departments.parse(body));
      } else if (kind === "programs") {
        await save(structureSchemas.programs.parse(body));
      } else {
        await save(structureSchemas.subjects.parse(body));
      }
      await record(s.tx, s.ctx, { institutionId, action: `structure.${id ? "update" : "create"}`, target: [kind, id ?? input.name], summary: `${id ? "Updated" : "Added"} ${input.name} (${kind})` });
    });
  } catch (e) {
    if (isFkViolation(e)) throw notFound("That department");
    throw e;
  }
  return structure(s, institutionId);
}

export async function deleteStructure(s: Scope, institutionId: string, kind: StructureKind, id: string) {
  const a = await staffAccess(s, institutionId, { write: true });
  need(a, "institution.structure.manage");
  const table = TABLES[kind];
  try {
    await s.tx.transaction(async () => {
      const r = await s.tx.delete(table).where(and(eq(table.workspaceId, s.ctx.workspace.id), eq(table.institutionId, institutionId), eq(table.id, id)));
      if (!r.rowCount) throw notFound("That item");
      await record(s.tx, s.ctx, { institutionId, action: "structure.delete", target: [kind, id], summary: `Removed an item from ${kind}` });
    });
  } catch (e) {
    if (isFkViolation(e)) throw new ApiError("CONFLICT", "This is in use by a class, subject or program, so it can’t be removed.");
    throw e;
  }
  return structure(s, institutionId);
}

// ------------------------------------------------------------------ classes

const activeTeacherOf = sql`EXISTS (SELECT 1 FROM ${t.institutionMembership} im WHERE im.id = ${t.teacherAssignment.membershipId} AND im.status = 'ACTIVE' AND (im."expiresAt" IS NULL OR im."expiresAt" > ${new Date()}))`;

export async function listClasses(s: Scope, institutionId: string, yearId?: string) {
  const a = await staffAccess(s, institutionId);
  const rows = await s.tx
    .select({ c: t.classSection, year: t.academicYear.name })
    .from(t.classSection)
    .innerJoin(t.academicYear, eq(t.academicYear.id, t.classSection.yearId))
    .where(
      and(
        eq(t.classSection.workspaceId, s.ctx.workspace.id),
        eq(t.classSection.institutionId, institutionId),
        yearId ? eq(t.classSection.yearId, yearId) : undefined,
        can(a, "institution.classes.read") ? undefined : a.classes.size ? inArray(t.classSection.id, [...a.classes.keys()]) : sql`false`,
      ),
    )
    .orderBy(desc(t.academicYear.startsOn), asc(t.classSection.grade), asc(t.classSection.section))
    .limit(500);
  const ids = rows.map((r) => r.c.id);
  const teachers = ids.length
    ? await s.tx.query.teacherAssignment.findMany({
        where: and(inArray(t.teacherAssignment.classId, ids), eq(t.teacherAssignment.kind, "CLASS_TEACHER"), isNull(t.teacherAssignment.endedAt), activeTeacherOf),
        columns: { classId: true },
        with: { membership: { columns: { professionalName: true }, with: { user: { columns: { displayName: true } } } } },
      })
    : [];
  const counts = new Map(
    (ids.length
      ? await s.tx
          .select({ k: t.studentEnrollment.classId, n: count() })
          .from(t.studentEnrollment)
          .where(and(inArray(t.studentEnrollment.classId, ids), isNull(t.studentEnrollment.endedAt)))
          .groupBy(t.studentEnrollment.classId)
      : []
    ).map((r) => [r.k, Number(r.n)]),
  );
  return rows.map(({ c, year }) => {
    const tm = teachers.find((x) => x.classId === c.id)?.membership;
    return { id: c.id, label: classLabel(c), yearId: c.yearId, year, status: c.status, classTeacher: tm ? tm.professionalName || tm.user.displayName : null, students: counts.get(c.id) ?? 0 };
  });
}

const findClass = (s: Scope, institutionId: string, id: string) =>
  s.tx
    .select()
    .from(t.classSection)
    .where(and(eq(t.classSection.workspaceId, s.ctx.workspace.id), eq(t.classSection.institutionId, institutionId), eq(t.classSection.id, id)))
    .limit(1)
    .then((r) => r[0]);

export async function getClass(s: Scope, institutionId: string, classId: string) {
  const a = await staffAccess(s, institutionId);
  const abilities = classAbilities(a, classId);
  if (!abilities.read || !(await findClass(s, institutionId, classId))) throw notFound("That class");
  const summary = await classSummary(s, institutionId, classId);
  const announcements = await announcementsFor(s, institutionId, { classIds: [classId], audiences: [] });
  const resources = await resourcesFor(s, institutionId, classId);
  return { ...summary, announcements, resources, can: { ...abilities, assign: can(a, "institution.classes.assign_teacher") } };
}

export async function createClass(s: Scope, institutionId: string, d: z.infer<typeof createClassSchema>) {
  const a = await staffAccess(s, institutionId, { write: true });
  need(a, "institution.classes.create");
  const ws = s.ctx.workspace.id;
  const [year] = await s.tx.select().from(t.academicYear).where(and(eq(t.academicYear.workspaceId, ws), eq(t.academicYear.institutionId, institutionId), eq(t.academicYear.id, d.yearId))).limit(1);
  if (!year) throw notFound("That academic year");
  if (d.programId && !(await s.tx.select({ id: t.academicProgram.id }).from(t.academicProgram).where(and(eq(t.academicProgram.institutionId, institutionId), eq(t.academicProgram.id, d.programId))).limit(1)).length)
    throw notFound("That program");
  const id = rid();
  const [c] = await s.tx.insert(t.classSection).values({ id, workspaceId: ws, institutionId, ...d }).returning();
  await record(s.tx, s.ctx, { institutionId, action: "class.create", target: ["class", id], summary: `Created ${classLabel(c!)} for ${year.name}` });
  return { id };
}

export async function updateClass(s: Scope, institutionId: string, classId: string, d: z.infer<typeof updateClassSchema>) {
  const a = await staffAccess(s, institutionId, { write: true });
  need(a, "institution.classes.update");
  if (!(await findClass(s, institutionId, classId))) throw notFound("That class");
  const [c] = Object.keys(d).length
    ? await s.tx.update(t.classSection).set(d).where(eq(t.classSection.id, classId)).returning()
    : [await findClass(s, institutionId, classId)];
  await record(s.tx, s.ctx, { institutionId, action: "class.update", target: ["class", classId], summary: `Updated ${classLabel(c!)}${d.status ? ` (${d.status.toLowerCase()})` : ""}` });
  return getClass(s, institutionId, classId);
}

/** Assigning a new class teacher ends the previous one's responsibility; history is kept. */
export async function assignTeacher(s: Scope, institutionId: string, classId: string, d: z.infer<typeof assignTeacherSchema>) {
  const a = await staffAccess(s, institutionId, { write: true });
  need(a, "institution.classes.assign_teacher");
  const ws = s.ctx.workspace.id;
  const c = await findClass(s, institutionId, classId);
  const m = await s.tx.query.institutionMembership.findFirst({
    where: and(eq(t.institutionMembership.workspaceId, ws), eq(t.institutionMembership.institutionId, institutionId), eq(t.institutionMembership.id, d.membershipId), activeMembership()),
    with: { user: { columns: { displayName: true } } },
  });
  if (!c) throw notFound("That class");
  if (c.status === "ARCHIVED") throw invalid("This class is archived.");
  if (!m) throw invalid("Choose a current member of this institution.");
  if (d.subjectId && !(await s.tx.select({ id: t.subject.id }).from(t.subject).where(and(eq(t.subject.institutionId, institutionId), eq(t.subject.id, d.subjectId))).limit(1)).length)
    throw notFound("That subject");
  if (d.kind === "CLASS_TEACHER")
    await s.tx.update(t.teacherAssignment).set({ endedAt: new Date() }).where(and(eq(t.teacherAssignment.classId, classId), eq(t.teacherAssignment.kind, "CLASS_TEACHER"), isNull(t.teacherAssignment.endedAt)));
  await s.tx.insert(t.teacherAssignment).values({ id: rid(), workspaceId: ws, institutionId, classId, assignedById: s.ctx.actor.id, ...d });
  await record(s.tx, s.ctx, {
    institutionId,
    action: "class.assign_teacher",
    target: ["class", classId],
    summary: `Assigned ${m.user.displayName} to ${classLabel(c)} as ${d.kind === "CLASS_TEACHER" ? "class" : "subject"} teacher`,
    notify: [{ userId: m.userId, text: `You were assigned to ${classLabel(c)} at ${a.institution.name}.`, href: `/workspace/institution/${institutionId}/classes/${classId}` }],
  });
  return getClass(s, institutionId, classId);
}

export async function endAssignment(s: Scope, institutionId: string, classId: string, assignmentId: string) {
  const a = await staffAccess(s, institutionId, { write: true });
  need(a, "institution.classes.assign_teacher");
  const r = await s.tx
    .update(t.teacherAssignment)
    .set({ endedAt: new Date() })
    .where(and(eq(t.teacherAssignment.workspaceId, s.ctx.workspace.id), eq(t.teacherAssignment.institutionId, institutionId), eq(t.teacherAssignment.classId, classId), eq(t.teacherAssignment.id, assignmentId), isNull(t.teacherAssignment.endedAt)));
  if (!r.rowCount) throw notFound("That assignment");
  const ta = (await s.tx.query.teacherAssignment.findFirst({ where: eq(t.teacherAssignment.id, assignmentId), with: { membership: { columns: { userId: true } }, class: true } }))!;
  await record(s.tx, s.ctx, {
    institutionId,
    action: "class.end_assignment",
    target: ["class", classId],
    summary: `Ended a teaching assignment in ${classLabel(ta.class)}`,
    notify: [{ userId: ta.membership.userId, text: `Your assignment to ${classLabel(ta.class)} at ${a.institution.name} ended.`, href: `/workspace/institution/${institutionId}` }],
  });
  return getClass(s, institutionId, classId);
}

// ------------------------------------------------------------------ announcements

export async function listAnnouncements(s: Scope, institutionId: string) {
  const a = await staffAccess(s, institutionId);
  const classIds = can(a, "institution.classes.read")
    ? (await s.tx.select({ id: t.classSection.id }).from(t.classSection).where(eq(t.classSection.institutionId, institutionId))).map((c) => c.id)
    : [...a.classes.keys()];
  return announcementsFor(s, institutionId, { classIds, audiences: ["PUBLIC", "STAFF", "MEMBERS"], take: 100 });
}

export async function createAnnouncement(s: Scope, institutionId: string, d: z.infer<typeof announcementSchema>) {
  const a = await staffAccess(s, institutionId, { write: true });
  if (d.classId ? !classAbilities(a, d.classId).publish : !can(a, "institution.announcements.publish")) throw forbidden("You can only post announcements to classes you teach.");
  if (d.classId && !(await findClass(s, institutionId, d.classId))) throw notFound("That class");
  const id = rid();
  await s.tx.insert(t.institutionAnnouncement).values({ id, workspaceId: s.ctx.workspace.id, institutionId, authorId: s.ctx.actor.id, ...d });
  const students = d.classId
    ? await s.tx
        .select({ userId: t.studentRecord.userId })
        .from(t.studentRecord)
        .where(
          and(
            eq(t.studentRecord.institutionId, institutionId),
            eq(t.studentRecord.status, "ACTIVE"),
            isNotNull(t.studentRecord.userId),
            sql`EXISTS (SELECT 1 FROM ${t.studentEnrollment} e WHERE e."studentId" = ${t.studentRecord.id} AND e."classId" = ${d.classId} AND e."endedAt" IS NULL)`,
          ),
        )
    : [];
  await record(s.tx, s.ctx, {
    institutionId,
    action: "announcement.publish",
    target: ["announcement", id],
    summary: `Published “${d.title}”`,
    notify: students.map((x) => ({ userId: x.userId!, text: `New class announcement from ${a.institution.name}`, href: `/workspace/student/${institutionId}` })),
  });
  return { ok: true };
}

export async function deleteAnnouncement(s: Scope, institutionId: string, id: string) {
  const a = await staffAccess(s, institutionId, { write: true });
  const [row] = await s.tx
    .select()
    .from(t.institutionAnnouncement)
    .where(and(eq(t.institutionAnnouncement.workspaceId, s.ctx.workspace.id), eq(t.institutionAnnouncement.institutionId, institutionId), eq(t.institutionAnnouncement.id, id)))
    .limit(1);
  if (!row) throw notFound("That announcement");
  if (row.authorId !== s.ctx.actor.id) need(a, "institution.announcements.publish");
  await s.tx.delete(t.institutionAnnouncement).where(eq(t.institutionAnnouncement.id, id));
  await record(s.tx, s.ctx, { institutionId, action: "announcement.delete", target: ["announcement", id], summary: `Deleted “${row.title}”` });
  return { ok: true };
}

// ------------------------------------------------------------------ resources

export async function addResource(s: Scope, storage: FileStorage, institutionId: string, classId: string, d: z.infer<typeof resourceSchema>, file: UploadedDoc | null) {
  const a = await staffAccess(s, institutionId, { write: true });
  if (!classAbilities(a, classId).publish) throw forbidden("You can only add resources to classes you teach.");
  if (!(await findClass(s, institutionId, classId))) throw notFound("That class");
  if (!d.url && !file) throw invalid("Add a link or a file.");
  if (d.subjectId && !(await s.tx.select({ id: t.subject.id }).from(t.subject).where(and(eq(t.subject.institutionId, institutionId), eq(t.subject.id, d.subjectId))).limit(1)).length)
    throw notFound("That subject");
  const id = rid();
  await s.tx.insert(t.classResource).values({ id, workspaceId: s.ctx.workspace.id, institutionId, classId, addedById: s.ctx.actor.id, ...d });
  // A failed file save fails the request, and the transaction takes the resource back with it.
  if (file) await savePrivateFile(s, storage, file, { resourceId: id });
  await record(s.tx, s.ctx, { institutionId, action: "resource.add", target: ["resource", id], summary: `Added the resource “${d.title}”` });
  return getClass(s, institutionId, classId);
}

export async function deleteResource(s: Scope, storage: FileStorage, institutionId: string, classId: string, id: string) {
  const a = await staffAccess(s, institutionId, { write: true });
  const row = await s.tx.query.classResource.findFirst({
    where: and(eq(t.classResource.workspaceId, s.ctx.workspace.id), eq(t.classResource.institutionId, institutionId), eq(t.classResource.classId, classId), eq(t.classResource.id, id)),
    with: { file: true },
  });
  const abilities = classAbilities(a, classId);
  if (!row || !abilities.read) throw notFound("That resource");
  // Subject teachers remove their own; the class teacher and academic managers remove any.
  const manages = a.classes.get(classId)?.has("CLASS_TEACHER") || can(a, "institution.announcements.publish");
  if (!abilities.publish || (row.addedById !== s.ctx.actor.id && !manages)) throw forbidden("You can only remove resources you added.");
  if (row.file) await deletePrivateFile(s, storage, row.file);
  await s.tx.delete(t.classResource).where(eq(t.classResource.id, id));
  await record(s.tx, s.ctx, { institutionId, action: "resource.delete", target: ["resource", id], summary: `Removed the resource “${row.title}”` });
  return getClass(s, institutionId, classId);
}

// ------------------------------------------------------------------ overview

/** Counts from current rows, limited to what this person may see (null = not theirs to see). */
export async function overview(s: Scope, institutionId: string) {
  const a = await staffAccess(s, institutionId);
  const ws = s.ctx.workspace.id;
  const when = (ok: boolean, q: () => Promise<number>) => (ok ? q() : Promise.resolve(null));
  const verify = can(a, "institution.students.verify_enrollment");
  const myClasses = [...a.classes].filter(([, k]) => k.has("CLASS_TEACHER")).map(([id]) => id);
  const m = t.institutionMembership;
  const st = t.studentRecord;
  const staff = await when(can(a, "institution.members.read"), () => n(s.tx.select({ n: count() }).from(m).where(and(eq(m.workspaceId, ws), eq(m.institutionId, institutionId), activeMembership()))));
  const staffRequests = await when(can(a, "institution.members.approve"), () => n(s.tx.select({ n: count() }).from(m).where(and(eq(m.workspaceId, ws), eq(m.institutionId, institutionId), eq(m.status, "REQUESTED")))));
  const classes = await when(can(a, "institution.classes.read"), () =>
    n(s.tx.select({ n: count() }).from(t.classSection).where(and(eq(t.classSection.workspaceId, ws), eq(t.classSection.institutionId, institutionId), eq(t.classSection.status, "ACTIVE")))),
  );
  const students = await when(can(a, "institution.students.read"), () => n(s.tx.select({ n: count() }).from(st).where(and(eq(st.workspaceId, ws), eq(st.institutionId, institutionId), eq(st.status, "ACTIVE")))));
  const linkedStudents = await when(can(a, "institution.students.read"), () =>
    n(s.tx.select({ n: count() }).from(st).where(and(eq(st.workspaceId, ws), eq(st.institutionId, institutionId), eq(st.status, "ACTIVE"), isNotNull(st.userId)))),
  );
  const ec = t.enrollmentClaim;
  const claims = await when(verify || myClasses.length > 0, () =>
    n(
      s.tx
        .select({ n: count() })
        .from(ec)
        .where(
          and(
            eq(ec.workspaceId, ws),
            eq(ec.institutionId, institutionId),
            inArray(ec.status, ["PENDING", "NEEDS_INFO"]),
            verify ? undefined : and(myClasses.length ? inArray(ec.classId, myClasses) : sql`false`, eq(ec.escalated, false), eq(ec.flagged, false)),
          ),
        ),
    ),
  );
  const gl = t.guardianLink;
  const guardians = await when(can(a, "institution.guardians.review"), () =>
    n(s.tx.select({ n: count() }).from(gl).where(and(eq(gl.workspaceId, ws), eq(gl.institutionId, institutionId), inArray(gl.status, ["REQUESTED", "PENDING_REVIEW"])))),
  );
  return { staff, staffRequests, classes, students, linkedStudents, claims, guardians };
}

