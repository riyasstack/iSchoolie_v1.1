/**
 * The institution ecosystem end to end against a real database, as separate people: verification,
 * staff, classes, enrollment, guardians, suspension and revocation, and isolation between
 * institutions. Every service re-derives access from current rows, so these call services directly.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/server/database/db";
import type { RequestContext } from "@/server/auth/context";
import * as App from "@/server/institutions/applications";
import * as Dir from "@/server/institutions/directory";
import * as Mem from "@/server/institutions/members";
import * as Aca from "@/server/institutions/academics";
import * as Stu from "@/server/institutions/students";
import * as Gua from "@/server/institutions/guardians";
import { myWorkspaces } from "@/server/institutions/me";
import { servePrivateFile } from "@/server/institutions/files";
import * as P from "@/server/services/posts";
import * as N from "@/server/services/notifications";
import * as Q from "@/server/services/search";
import { deleteWorkspace } from "@/server/services/workspace";
import { contextFromAccount } from "@/server/auth/auth";
import { seedWorkspace } from "@/server/seed/seeder";
import { createClassSchema, guardianDetailsSchema, normalizePhone, studentAllowsGuardian, structureSchemas, studentSchema } from "@/lib/institutions";
import type { PostDTO } from "@/shared/types";
import { ctxFor, expectCode, key, newWorkspace, postId } from "./helpers";

let ws: string;
let owner: RequestContext, reviewer: RequestContext, teacher: RequestContext, otherTeacher: RequestContext, registrar: RequestContext;
let student: RequestContext, impostor: RequestContext, guardian: RequestContext, stranger: RequestContext, ownerB: RequestContext;
let A: string, B: string, slugA: string;

const pdf = (name = "proof.pdf") => new File([new TextEncoder().encode("%PDF-1.4 test evidence")], name, { type: "application/pdf" });
const details = (name: string) => ({
  type: "SCHOOL" as const, legalName: `${name} Trust`, name, officialEmail: "office@example.org", officialPhone: "+442079460958", address: "1 Test Road", city: "Leeds", state: "Yorkshire", country: "UK",
  description: "A test school.", repName: "Rep Person", repPosition: "Head", repEmail: "rep@example.org", repAuthority: "Appointed by the board.", website: `https://${name.toLowerCase().replace(/\W/g, "")}.example.org/`,
});

async function apply(ctx: RequestContext, name: string) {
  const { id } = await App.createApplication(ctx, {});
  await App.updateApplication(ctx, id, details(name));
  await App.addEvidence(ctx, id, pdf(), "registration");
  await App.submitApplication(ctx, id, { notDuplicate: false });
  return id;
}
async function approve(id: string) {
  await App.assignReview(reviewer, id);
  const a = await App.approveApplication(reviewer, id, { note: "Documents check out.", replaceOwners: false });
  return a.institution!;
}
async function join(ctx: RequestContext, inst: string, by: RequestContext, title: string, roles: Parameters<typeof Mem.inviteMember>[2]["roles"] = []) {
  await Mem.inviteMember(by, inst, { handle: ctx.actor.handle, title, roles, expiresOn: null });
  const m = await prisma.institutionMembership.findFirstOrThrow({ where: { institutionId: inst, userId: ctx.actor.id } });
  await Mem.respondMembership(ctx, m.id, "accept");
  return m.id;
}
async function makeClass(by: RequestContext, inst: string, section: string) {
  let s = await Aca.structure(by, inst);
  if (!s.years.length) s = await Aca.saveStructure(by, inst, "years", null, { name: "2026–2027", startsOn: "2026-08-01", endsOn: "2027-06-30", isCurrent: true });
  const c = await Aca.createClass(by, inst, createClassSchema.parse({ yearId: s.years[0].id, grade: "Grade 10", section }));
  await Aca.updateClass(by, inst, c.id, { status: "ACTIVE" });
  return c.id;
}
const addStudent = async (by: RequestContext, inst: string, d: { admissionNo: string; fullName: string; rollNumber?: string; birthDate?: string; classId: string }) => {
  await Stu.createStudents(by, inst, [studentSchema.parse(d)]);
  return (await prisma.studentRecord.findFirstOrThrow({ where: { institutionId: inst, admissionNo: d.admissionNo } })).id;
};
const claim = (extra: object) => ({ fullName: "Maya Chen", classId: null, admissionNo: "", rollNumber: "", code: "", note: "", ...extra });
const decide = (extra: object) => ({ action: "approve" as const, studentId: null, method: null, message: "", ...extra });
const notices = async (ctx: RequestContext) => (await N.listNotifications(ctx, { tab: "all" })).items.filter((n) => n.type === "INSTITUTION").map((n) => n.notice!.text);

beforeAll(async () => {
  ws = await newWorkspace();
  [owner, reviewer, teacher, otherTeacher, registrar, student, impostor, guardian, stranger, ownerB] = await Promise.all(
    ["prof_lindqvist", "ischoolie_team", "chem_with_ana", "coach_reyes", "history_hub", "maya_learns", "spam_bot_99", "omar_runs", "lucia_writes", "theo_math"].map((h) => ctxFor(ws, h)),
  );
  const a = await approve(await apply(owner, "Northfield Academy"));
  const b = await approve(await apply(ownerB, "Southbank College"));
  [A, slugA, B] = [a.id, a.slug, b.id];
});
afterAll(async () => {
  await deleteWorkspace(ws);
  await prisma.$disconnect();
});

describe("verification", () => {
  it("creates nothing public and no workspace until iSchoolie approves", async () => {
    const id = await apply(stranger, "Pending School");
    expect((await Dir.listInstitutions(stranger, { q: "pending", city: "", state: "", program: "" })).items).toHaveLength(0);
    expect((await myWorkspaces(stranger)).staff).toHaveLength(0);
    expect((await App.getApplication(stranger, id)).status).toBe("SUBMITTED");
    expect(await notices(reviewer)).toContain("New institution application: Pending School");
    // Information request → edit → resubmit → reject; the applicant is told each time.
    await App.assignReview(reviewer, id);
    await expectCode(App.updateApplication(stranger, id, { name: "Changed" }), "VALIDATION");
    await App.sendBack(reviewer, id, "MORE_INFO", "Please add the board letter.");
    await App.updateApplication(stranger, id, { description: "More detail." });
    await App.submitApplication(stranger, id, { notDuplicate: false });
    await App.assignReview(reviewer, id);
    await App.addReviewNote(reviewer, id, "Phone number unreachable.");
    await App.sendBack(reviewer, id, "REJECTED", "We couldn’t confirm the institution.");
    const seen = await App.getApplication(stranger, id);
    expect(seen.reviewMessage).toContain("couldn’t confirm");
    expect(seen.review).toBeNull();
    expect(JSON.stringify(seen)).not.toContain("unreachable");
    expect(JSON.stringify(seen)).not.toContain(reviewer.actor.id);
  });

  it("only platform reviewers decide, never on their own application", async () => {
    const id = await apply(impostor, "Self Approved School");
    await expectCode(App.assignReview(impostor, id), "NOT_FOUND");
    await expectCode(App.approveApplication(impostor, id, { note: "ok", replaceOwners: false }), "NOT_FOUND");
    await expectCode(App.reviewQueue(owner, "pending"), "NOT_FOUND");
    await expectCode(App.approveApplication(reviewer, id, { note: "skipping the review", replaceOwners: false }), "CONFLICT");
    const own = await apply(reviewer, "Team School");
    await expectCode(App.assignReview(reviewer, own), "FORBIDDEN");
  });

  it("stops silent duplicates and keeps evidence private", async () => {
    const { id } = await App.createApplication(guardian, {});
    await App.updateApplication(guardian, id, { ...details("Northfield Academy"), website: "" });
    await expectCode(App.submitApplication(guardian, id, { notDuplicate: true }), "VALIDATION"); // no evidence yet
    const { files } = await App.addEvidence(guardian, id, pdf("letter.pdf"), "letter");
    await expectCode(App.submitApplication(guardian, id, { notDuplicate: false }), "CONFLICT");
    expect((await servePrivateFile(guardian, files[0].id)).status).toBe(200);
    expect((await servePrivateFile(reviewer, files[0].id)).headers.get("content-disposition")).toMatch(/^attachment/);
    await expectCode(servePrivateFile(stranger, files[0].id), "NOT_FOUND");
    await expectCode(App.addEvidence(guardian, id, new File(["<script>"], "x.pdf"), "letter"), "UNSUPPORTED_MEDIA");
    await expectCode(App.getApplication(stranger, id), "NOT_FOUND");
  });

  it("ownership claims go through review before anything changes hands", async () => {
    const { id } = await App.createApplication(stranger, { institutionSlug: "southbank-college" });
    await App.updateApplication(stranger, id, details("Southbank College"));
    await App.addEvidence(stranger, id, pdf(), "authorization");
    await App.submitApplication(stranger, id, { notDuplicate: false });
    await expectCode(Mem.workspaceInfo(stranger, B), "NOT_FOUND");
    expect((await Mem.workspaceInfo(ownerB, B)).roles).toEqual(["OWNER"]);
    await App.assignReview(reviewer, id);
    await App.sendBack(reviewer, id, "REJECTED", "Not authorized.");
    await expectCode(Mem.workspaceInfo(stranger, B), "NOT_FOUND");
  });

  it("shows the badge on official posts and in search only while verified", async () => {
    await Mem.setOfficialAccount(owner, A, true);
    const post = await postId(ws, "Friday demo: orbits");
    const badge = async () => ((await P.getPost(student, post)) as PostDTO).author.institution;
    expect(await badge()).toEqual({ slug: slugA, name: "Northfield Academy" });
    expect((await Q.typeahead(student, "northf")).institutions).toHaveLength(1);
    await App.setInstitutionStatus(reviewer, A, "suspend", "Investigating a report.");
    expect(await badge()).toBeNull();
    expect((await Q.typeahead(student, "northf")).institutions).toHaveLength(0);
    await expectCode(Dir.publicInstitution(student, slugA), "NOT_FOUND");
    // The workspace is read-only for staff while suspended.
    expect((await Mem.workspaceInfo(owner, A)).status).toBe("SUSPENDED");
    await expectCode(Mem.updateProfile(owner, A, { description: "x" }), "FORBIDDEN");
    await App.setInstitutionStatus(reviewer, A, "reinstate", "Resolved.");
    expect(await badge()).not.toBeNull();
  });
});

describe("staff", () => {
  it("a request grants nothing until someone else approves it", async () => {
    await Mem.requestMembership(teacher, slugA, { professionalName: "Ana Ruiz", title: "Chemistry teacher", subjects: ["Chemistry"], qualifications: "", experience: "", message: "" });
    await expectCode(Mem.workspaceInfo(teacher, A), "NOT_FOUND");
    const m = await prisma.institutionMembership.findFirstOrThrow({ where: { institutionId: A, userId: teacher.actor.id } });
    await expectCode(Mem.reviewMember(teacher, A, m.id, { approve: true, roles: ["OWNER"], note: "" }), "NOT_FOUND");
    await expectCode(Mem.respondMembership(teacher, m.id, "accept"), "CONFLICT"); // accepting is for invitations
    await Mem.reviewMember(owner, A, m.id, { approve: true, roles: ["CLASS_TEACHER"], note: "" });
    const info = await Mem.workspaceInfo(teacher, A);
    expect(info.permissions).toEqual([]);
    await expectCode(Mem.reviewMember(owner, A, m.id, { approve: false, roles: [], note: "" }), "CONFLICT");
    expect(await notices(teacher)).toContain("You’re now a member of Northfield Academy.");
  });

  it("only owners grant powerful roles; nobody changes their own; one owner always remains", async () => {
    const principal = await ctxFor(ws, "zara_designs");
    const pid = await join(principal, A, owner, "Principal", ["PRINCIPAL"]);
    await expectCode(Mem.inviteMember(principal, A, { handle: "ben_music", title: "x", roles: ["REGISTRAR"], expiresOn: null }), "FORBIDDEN");
    await expectCode(Mem.setMemberRoles(principal, A, pid, ["OWNER"]), "FORBIDDEN");
    const own = await prisma.institutionMembership.findFirstOrThrow({ where: { institutionId: A, userId: owner.actor.id } });
    await expectCode(Mem.setMemberStatus(principal, A, own.id, "revoke", ""), "FORBIDDEN");
    await expectCode(Mem.setMemberRoles(owner, A, own.id, []), "FORBIDDEN");
    await expectCode(Mem.respondMembership(owner, own.id, "leave"), "VALIDATION");
    expect((await Mem.workspaceInfo(owner, A)).roles).toContain("OWNER");
  });

  it("revocation and expiry end access at once and leave everything else alone", async () => {
    const coach = await ctxFor(ws, "ben_music");
    const id = await join(coach, A, owner, "Music teacher");
    await join(coach, B, ownerB, "Visiting faculty");
    const c = await makeClass(owner, A, "M");
    await Aca.assignTeacher(owner, A, c, { membershipId: id, kind: "CLASS_TEACHER", subjectId: null });
    expect((await Aca.getClass(coach, A, c)).label).toBe("Grade 10 – M");
    await Mem.setMemberStatus(owner, A, id, "revoke", "Contract ended");
    await expectCode(Aca.getClass(coach, A, c), "NOT_FOUND");
    expect((await Mem.workspaceInfo(coach, B)).name).toBe("Southbank College");
    expect((await prisma.user.findUniqueOrThrow({ where: { id: coach.actor.id } })).suspended).toBe(false);
    await prisma.institutionMembership.updateMany({ where: { institutionId: B, userId: coach.actor.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await expectCode(Mem.workspaceInfo(coach, B), "NOT_FOUND");
  });
});

describe("classes and institutions stay separate", () => {
  let classA: string, classOther: string, classB: string;
  beforeAll(async () => {
    const t = await prisma.institutionMembership.findFirstOrThrow({ where: { institutionId: A, userId: teacher.actor.id } });
    const o = await join(otherTeacher, A, owner, "PE teacher");
    await join(registrar, A, owner, "Registrar", ["REGISTRAR"]);
    [classA, classOther, classB] = [await makeClass(owner, A, "A"), await makeClass(owner, A, "B"), await makeClass(ownerB, B, "A")];
    await Aca.assignTeacher(owner, A, classA, { membershipId: t.id, kind: "CLASS_TEACHER", subjectId: null });
    await Aca.assignTeacher(owner, A, classOther, { membershipId: o, kind: "CLASS_TEACHER", subjectId: null });
  });

  it("scopes class teachers to their own class", async () => {
    expect((await Aca.listClasses(teacher, A)).map((c) => c.id)).toEqual([classA]);
    await expectCode(Aca.getClass(teacher, A, classOther), "NOT_FOUND");
    await expectCode(Aca.createAnnouncement(teacher, A, { audience: "CLASS", classId: classOther, title: "x", body: "x" }), "FORBIDDEN");
    await expectCode(Aca.createAnnouncement(teacher, A, { audience: "PUBLIC", classId: null, title: "x", body: "x" }), "FORBIDDEN");
    await expectCode(Stu.listStudents(teacher, A, { q: "" }), "FORBIDDEN");
    await expectCode(Stu.listStudents(teacher, A, { q: "", classId: classOther }), "FORBIDDEN");
    await expectCode(Aca.createClass(teacher, A, createClassSchema.parse({ yearId: "x", grade: "1", section: "1" })), "FORBIDDEN");
  });

  it("refuses ids from another institution, in services and in the database", async () => {
    await expectCode(Aca.getClass(owner, A, classB), "NOT_FOUND");
    await expectCode(Mem.workspaceInfo(owner, B), "NOT_FOUND");
    await expectCode(Stu.listStudents(owner, A, { q: "", classId: classB }).then((r) => { if (r.items.length) throw new Error("leaked"); throw Object.assign(new Error(), { code: "EMPTY" }); }), "EMPTY");
    const memberB = await prisma.institutionMembership.findFirstOrThrow({ where: { institutionId: B, userId: ownerB.actor.id } });
    await expectCode(Aca.assignTeacher(owner, A, classA, { membershipId: memberB.id, kind: "CLASS_TEACHER", subjectId: null }), "VALIDATION");
    await expect(prisma.teacherAssignment.create({ data: { workspaceId: ws, institutionId: A, classId: classB, membershipId: memberB.id, kind: "CLASS_TEACHER", assignedById: owner.actor.id } })).rejects.toThrow();
    await expectCode(Aca.saveStructure(owner, A, "subjects", null, { name: "Physics", departmentId: crypto.randomUUID() }), "NOT_FOUND");
  });

  it("replaces a class teacher instead of adding a second, and protects structure in use", async () => {
    const o = await prisma.institutionMembership.findFirstOrThrow({ where: { institutionId: A, userId: otherTeacher.actor.id } });
    const c = await makeClass(owner, A, "Z");
    const t = await prisma.institutionMembership.findFirstOrThrow({ where: { institutionId: A, userId: teacher.actor.id } });
    await Aca.assignTeacher(owner, A, c, { membershipId: t.id, kind: "CLASS_TEACHER", subjectId: null });
    const after = await Aca.assignTeacher(owner, A, c, { membershipId: o.id, kind: "CLASS_TEACHER", subjectId: null });
    expect(after.teachers.map((x) => x.membershipId)).toEqual([o.id]);
    await expectCode(Aca.getClass(teacher, A, c), "NOT_FOUND");
    const { years } = await Aca.structure(owner, A);
    await expectCode(Aca.deleteStructure(owner, A, "years", years[0].id), "CONFLICT");
    expect(structureSchemas.years.safeParse({ name: "", startsOn: "2026-01-01", endsOn: "2026-02-01" }).success).toBe(false);
  });

  describe("enrollment", () => {
    let record: string, otherRecord: string;
    beforeAll(async () => {
      record = await addStudent(owner, A, { admissionNo: "N-100", fullName: "Maya Chen", rollNumber: "7", birthDate: "2012-03-01", classId: classA });
      otherRecord = await addStudent(owner, A, { admissionNo: "N-200", fullName: "Other Student", rollNumber: "7", classId: classOther });
    });

    it("a correct roll number proves nothing, and the wrong teacher can’t see or decide", async () => {
      await Stu.createClaim(impostor, slugA, claim({ classId: classA, rollNumber: "7", admissionNo: "N-100" }));
      await expectCode(Stu.studentWorkspace(impostor, A), "NOT_FOUND");
      const [c] = await Stu.listClaims(teacher, A, {});
      expect(c.matches[0].on).toEqual(["admission number", "roll number", "name"]);
      await expectCode(Stu.decideClaim(teacher, A, c.id, decide({ studentId: record })), "VALIDATION"); // no identity check named
      expect(await Stu.listClaims(otherTeacher, A, {})).toHaveLength(0);
      await expectCode(Stu.decideClaim(otherTeacher, A, c.id, decide({ studentId: otherRecord, method: "in_person" })), "NOT_FOUND");
      await expectCode(Stu.decideClaim(ownerB, A, c.id, decide({ studentId: record, method: "in_person" })), "NOT_FOUND");
      await expectCode(Stu.decideClaim(teacher, A, c.id, decide({ studentId: otherRecord, method: "in_person" })), "NOT_FOUND"); // another class's record
      await Stu.decideClaim(teacher, A, c.id, decide({ action: "reject", message: "We don’t know this account." }));
      await expectCode(Stu.studentWorkspace(impostor, A), "NOT_FOUND");
      expect((await prisma.studentRecord.findUniqueOrThrow({ where: { id: record } })).userId).toBeNull();
    });

    it("escalated and flagged requests move to the registrar", async () => {
      await Stu.createClaim(stranger, slugA, claim({ fullName: "Someone", classId: classA }));
      const [c] = await Stu.listClaims(teacher, A, {});
      expect(c.warnings).toContain("No roster record matches what was entered.");
      await Stu.decideClaim(teacher, A, c.id, decide({ action: "flag" }));
      await expectCode(Stu.decideClaim(teacher, A, c.id, decide({ studentId: record, method: "in_person" })), "NOT_FOUND");
      expect(await Stu.listClaims(registrar, A, {})).toHaveLength(1);
      await Stu.decideClaim(registrar, A, c.id, decide({ action: "reject" }));
    });

    it("a one-time code plus staff approval links the student, once", async () => {
      await expectCode(Stu.issueEnrollmentCode(otherTeacher, A, record), "FORBIDDEN");
      const { code } = await Stu.issueEnrollmentCode(teacher, A, record);
      expect(JSON.stringify(await prisma.studentRecord.findUnique({ where: { id: record } }))).not.toContain(code);
      await expectCode(Stu.createClaim(student, slugA, claim({ code: "WRNG-CODE-0000" })), "VALIDATION");
      await Stu.createClaim(student, slugA, claim({ code: code.toLowerCase() }));
      await expectCode(Stu.studentWorkspace(student, A), "NOT_FOUND"); // still needs review
      await expectCode(Stu.createClaim(guardian, slugA, claim({ code })), "VALIDATION"); // code is spent
      const [c] = await Stu.listClaims(teacher, A, {});
      expect(c.codeVerified).toBe(true);
      await Stu.decideClaim(teacher, A, c.id, decide({}));
      const mine = await Stu.studentWorkspace(student, A);
      expect(mine.class?.label).toBe("Grade 10 – A");
      expect(JSON.stringify(mine)).not.toContain("Other Student");
      await expectCode(Mem.workspaceInfo(student, A), "NOT_FOUND"); // students aren't staff
      await expectCode(Stu.listStudents(student, A, { q: "", classId: classA }), "NOT_FOUND");
      expect(await notices(student)).toContain("Northfield Academy verified your enrollment.");
    });

    it("class resources reach the class only", async () => {
      const c = await Aca.addResource(teacher, A, classA, { title: "Lab sheet", description: "", url: "", subjectId: null }, pdf("lab.pdf"));
      const fileId = c.resources[0].file!.id;
      expect((await servePrivateFile(student, fileId)).status).toBe(200);
      for (const ctx of [impostor, otherTeacher, ownerB, guardian]) await expectCode(servePrivateFile(ctx, fileId), "NOT_FOUND");
    });

    it("transfer moves access with the student and keeps history", async () => {
      await Aca.createAnnouncement(teacher, A, { audience: "CLASS", classId: classA, title: "Only for A", body: "x" });
      expect((await Stu.studentWorkspace(student, A)).announcements.map((x) => x.title)).toContain("Only for A");
      await Stu.moveStudent(owner, A, record, { classId: classOther, rollNumber: "8" });
      const now = await Stu.studentWorkspace(student, A);
      expect(now.class?.label).toBe("Grade 10 – B");
      expect(now.announcements.map((x) => x.title)).not.toContain("Only for A");
      expect(await prisma.studentEnrollment.count({ where: { studentId: record } })).toBe(2);
      await Stu.moveStudent(owner, A, record, { classId: classA, rollNumber: "7" });
    });

    describe("guardians", () => {
      const invite = (studentId: string) => ({ ...guardianDetailsSchema.parse({ guardianName: "Omar Haddad", relationship: "Father", phone: "+44 20 7946 0958" }), studentId });
      const ok = { action: "approve" as const, relationshipMethod: "admission_record", contactConfirmed: true, scopes: ["CLASS", "ANNOUNCEMENTS"], message: "" };
      let link: string;

      it("needs a code, the guardian’s own account, a confirmed contact and a validated relationship", async () => {
        await expectCode(Gua.inviteGuardian(teacher, A, invite(record)), "FORBIDDEN");
        const { code } = await Gua.inviteGuardian(registrar, A, invite(record));
        const accept = { code, relationship: "Father", consent: true as const };
        await expectCode(Gua.acceptGuardian(student, accept), "VALIDATION"); // not the student themself
        link = (await Gua.acceptGuardian(guardian, accept)).id;
        await expectCode(Gua.guardianWorkspace(guardian, link), "NOT_FOUND");
        expect((await myWorkspaces(guardian)).guardian[0].student).toBeNull();
        await expectCode(Gua.decideGuardian(registrar, A, link, { ...ok, contactConfirmed: false }), "VALIDATION");
        await expectCode(Gua.decideGuardian(registrar, A, link, { ...ok, relationshipMethod: null }), "VALIDATION");
        await expect(prisma.guardianLink.update({ where: { id: link }, data: { status: "ACTIVE" } })).rejects.toThrow(); // the database refuses too
        await Gua.decideGuardian(registrar, A, link, ok);
        const child = await Gua.guardianWorkspace(guardian, link);
        expect(child.student.fullName).toBe("Maya Chen");
        expect(child.resources).toBeNull(); // scope not granted
        await expectCode(Gua.guardianWorkspace(stranger, link), "NOT_FOUND");
      });

      it("an adult student must agree, as an adult", async () => {
        const { code } = await Gua.inviteGuardian(registrar, A, invite(otherRecord)); // no birth date on record
        const l = (await Gua.acceptGuardian(guardian, { code, relationship: "Father", consent: true })).id;
        await expectCode(Gua.decideGuardian(registrar, A, l, ok), "VALIDATION");
        await expectCode(Gua.guardianWorkspace(guardian, l), "NOT_FOUND");
        expect((await Gua.guardianWorkspace(guardian, link)).student.fullName).toBe("Maya Chen");
        // Turning 18 closes access until the student agrees again.
        await prisma.studentRecord.update({ where: { id: record }, data: { birthDate: new Date("2000-01-01") } });
        await expectCode(Gua.guardianWorkspace(guardian, link), "FORBIDDEN");
        await Gua.studentConsent(student, A, link, true);
        expect((await Gua.guardianWorkspace(guardian, link)).student.fullName).toBe("Maya Chen");
        expect(studentAllowsGuardian(new Date("2008-06-01"), new Date("2026-05-01"), new Date("2026-07-01"))).toBe(false);
      });

      it("revocation is immediate, and consent history can’t be rewritten", async () => {
        await Gua.revokeGuardian(registrar, A, link);
        await expectCode(Gua.guardianWorkspace(guardian, link), "NOT_FOUND");
        expect(await prisma.consentEvent.count({ where: { guardianLinkId: link } })).toBeGreaterThan(1);
        await expect(prisma.consentEvent.updateMany({ where: { guardianLinkId: link }, data: { granted: false } })).rejects.toThrow();
        await expect(prisma.auditEvent.updateMany({ where: { institutionId: A }, data: { summary: "x" } })).rejects.toThrow();
      });
    });

    it("suspending an institution pauses its students; withdrawing a student ends access", async () => {
      await App.setInstitutionStatus(reviewer, A, "suspend", "Check");
      await expectCode(Stu.studentWorkspace(student, A), "FORBIDDEN");
      await App.setInstitutionStatus(reviewer, A, "reinstate", "Fine");
      await Stu.setStudentStatus(registrar, A, record, "withdraw");
      await expectCode(Stu.studentWorkspace(student, A), "NOT_FOUND");
    });
  });
});

describe("notifications, audit and live accounts", () => {
  it("records decisions for auditors only, without naming iSchoolie’s reviewers", async () => {
    const log = await Mem.auditLog(owner, A);
    expect(log.items.some((e) => e.action === "enrollment.approve")).toBe(true);
    expect(log.items.filter((e) => e.action.startsWith("institution.")).every((e) => e.by === "iSchoolie")).toBe(true);
    await expectCode(Mem.auditLog(teacher, A), "FORBIDDEN");
    await expectCode(Mem.auditLog(ownerB, A), "NOT_FOUND");
  });

  it("a block between two people doesn’t hide an access notice, and notices never name a child", async () => {
    await prisma.block.create({ data: { workspaceId: ws, blockerId: teacher.actor.id, blockedId: owner.actor.id } });
    expect((await notices(teacher)).length).toBeGreaterThan(0);
    const rows = await prisma.notification.findMany({ where: { workspaceId: ws, type: "INSTITUTION" }, select: { text: true } });
    expect(rows.some((r) => /Maya Chen|Other Student/.test(r.text!))).toBe(false);
  });

  it("a verified sign-in email confirms the contact, never the relationship", async () => {
    const email = `parent-${key()}@example.org`;
    const linked = { ...guardian, auth: { subject: "user_x", email, emailVerified: true } };
    const other = await ctxFor(ws, "sofia_chess");
    await Mem.workspaceInfo(ownerB, B);
    const s = await addStudent(ownerB, B, { admissionNo: "S-1", fullName: "Sam", birthDate: "2014-01-01", classId: (await Aca.listClasses(ownerB, B))[0].id });
    const { code } = await Gua.inviteGuardian(ownerB, B, { guardianName: "P", relationship: "Mother", phone: "", email, studentId: s });
    const { id } = await Gua.acceptGuardian(linked, { code, relationship: "Mother", consent: true });
    const row = await prisma.guardianLink.findUniqueOrThrow({ where: { id } });
    expect([row.contactMethod, row.status]).toEqual(["email", "PENDING_REVIEW"]);
    await expectCode(Gua.guardianWorkspace(linked, id), "NOT_FOUND");
    await expectCode(Gua.guardianWorkspace(other, id), "NOT_FOUND");
  });

  it("guests in live mode can read the directory only", async () => {
    const guest = await contextFromAccount(null);
    expect(Array.isArray((await Dir.listInstitutions(guest, { q: "", city: "", state: "", program: "" })).items)).toBe(true);
    const { institutionRoutes } = await import("@/server/institutions/routes");
    expect(institutionRoutes.filter((r) => r.guest).map((r) => r.pattern)).toEqual(["/institutions", "/institutions/:slug"]);
  });

  it("filling a live network from the demo fixtures never creates a platform reviewer", async () => {
    let grants = -1;
    const undo = new Error("roll back");
    await prisma
      .$transaction(
        async (tx) => {
          const live = await tx.demoWorkspace.create({ data: { kind: "LIVE", seedVersion: 0 } });
          await seedWorkspace(tx, live.id);
          grants = await tx.platformGrant.count({ where: { workspaceId: live.id } });
          throw undo;
        },
        { timeout: 60_000 },
      )
      .catch((e) => {
        if (e !== undo) throw e;
      });
    expect(grants).toBe(0);
  });

  it("phone numbers need a country code", () => {
    expect(normalizePhone("+91 98765 43210")).toBe("+919876543210");
    expect(normalizePhone("98765 43210")).toBeNull();
  });
});
