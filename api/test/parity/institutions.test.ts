/**
 * Parity: the institution ecosystem end to end. An application is verified, the new institution
 * sets up its structure, staff, classes, students, enrollment and guardians, and every request
 * along the way goes to both APIs. One-time codes differ per API, so each API gets its own.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Parity, parityEnabled } from "./harness";

type M = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
const PDF = Buffer.from("%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n");

describe.skipIf(!parityEnabled)("parity: institutions", () => {
  const p = new Parity();
  beforeAll(() => p.start(), 300_000);
  afterAll(() => p.stop());

  const same = async (method: M, path: string, body?: unknown) => {
    const r = await p.both(method, path, body);
    if (process.env.PARITY_DEBUG) console.log("DBG", method, path, JSON.stringify(r.old.body).slice(0, 300));
    const c = p.compare(r);
    expect(c.new, `${method} ${path}`).toEqual(c.old);
    return { old: r.old.body as { data: any }, new: r.new.body as { data: any } };
  };
  const expectSame = (c: { old: unknown; new: unknown }, label: string) => expect(c.new, label).toEqual(c.old);

  const draft = {
    type: "SCHOOL", legalName: "Northfield Public School Trust", name: "Northfield Public School", website: "https://example.org/nps",
    officialEmail: "office@example.org", officialPhone: "+919876543210", address: "1 School Road", city: "Northfield", state: "Kerala", country: "India",
    description: "A day school.", logoMediaId: null, repName: "Maya Okafor", repPosition: "Coordinator", repEmail: "maya@example.org", repPhone: "+919876543211",
    repAuthority: "Appointed by the trust.",
  };

  let app = "";
  let inst = "";

  it("applies, is reviewed and verified", async () => {
    p.as("maya_learns");
    app = (await same("POST", "/institution-applications", {})).old.data.id;
    await same("POST", "/institution-applications", {});
    await same("PATCH", `/institution-applications/${app}`, draft);
    await same("POST", `/institution-applications/${app}/submit`, { acknowledged: true });
    const up = await p.bothForm(`/institution-applications/${app}/files`, { kind: "registration" }, { file: { data: PDF, name: "registration.pdf", type: "application/pdf" } });
    expectSame(up, "evidence upload");
    await same("POST", `/institution-applications/${app}/submit`, { acknowledged: true });
    await same("GET", `/institution-applications/${app}`);
    await same("GET", "/me/workspaces");
    p.as("omar_runs");
    await same("GET", `/institution-applications/${app}`);
    await same("GET", "/platform/applications");
    p.as("ischoolie_team");
    for (const q of ["pending", "review", "info", "approved", "rejected", "disputes"]) await same("GET", `/platform/applications?queue=${q}`);
    await same("GET", `/institution-applications/${app}`);
    await same("POST", `/platform/applications/${app}/approve`, { note: "too early" });
    await same("POST", `/platform/applications/${app}/assign`);
    await same("POST", `/platform/applications/${app}/note`, { note: "Checked the registration." });
    const ok = await same("POST", `/platform/applications/${app}/approve`, { note: "Documents match." });
    inst = ok.old.data.institution.id;
    await same("GET", "/platform/institutions");
    p.as("maya_learns");
    await same("GET", "/me/workspaces");
    await same("GET", "/notifications");
  });

  it("is public, and sets up its profile and structure", async () => {
    for (const who of [null, "omar_runs"]) {
      p.as(who);
      await same("GET", "/institutions");
      await same("GET", "/institutions?q=north&type=SCHOOL");
      await same("GET", "/institutions/northfield-public-school");
    }
    p.as("maya_learns");
    await same("GET", `/workspace/institutions/${inst}`);
    await same("GET", `/workspace/institutions/${inst}/overview`);
    await same("PATCH", `/workspace/institutions/${inst}/profile`, { description: "A day school in Northfield.", acceptsStaffRequests: true, acceptsEnrollmentClaims: true, programsOffered: ["Science"] });
    await same("PUT", `/workspace/institutions/${inst}/official-account`);
    await same("POST", `/workspace/institutions/${inst}/structure/years`, { name: "2026-27", startsOn: "2026-06-01", endsOn: "2027-04-30", isCurrent: true });
    const st = await same("GET", `/workspace/institutions/${inst}/structure`);
    const year = st.old.data.years[0].id;
    await same("POST", `/workspace/institutions/${inst}/structure/terms`, { name: "Term 1", yearId: year, startsOn: "2026-06-01", endsOn: "2026-10-31" });
    await same("POST", `/workspace/institutions/${inst}/structure/terms`, { name: "Bad", yearId: year, startsOn: "2026-01-01", endsOn: "2026-02-01" });
    await same("POST", `/workspace/institutions/${inst}/structure/departments`, { name: "Science" });
    await same("POST", `/workspace/institutions/${inst}/structure/subjects`, { name: "Physics", code: "PHY" });
    await same("POST", `/workspace/institutions/${inst}/structure/nope`, { name: "x" });
    const cls = await same("POST", `/workspace/institutions/${inst}/classes`, { yearId: year, grade: "Grade 8", section: "A" });
    const clsB = await same("POST", `/workspace/institutions/${inst}/classes`, { yearId: year, grade: "Grade 8", section: "B" });
    await same("PATCH", `/workspace/institutions/${inst}/classes/${cls.old.data.id}`, { status: "ACTIVE" });
    await same("PATCH", `/workspace/institutions/${inst}/classes/${clsB.old.data.id}`, { status: "ACTIVE" });
    await same("GET", `/workspace/institutions/${inst}/classes`);
    await same("GET", `/workspace/institutions/${inst}/classes/${cls.old.data.id}`);
    await same("DELETE", `/workspace/institutions/${inst}/structure/years/${year}`);
    p.as("omar_runs");
    await same("GET", `/workspace/institutions/${inst}`);
    await same("PATCH", `/workspace/institutions/${inst}/profile`, { description: "x" });
  });

  it("staff: requests, invitations, roles, class teachers, audit", async () => {
    p.as("prof_lindqvist");
    await same("POST", "/institutions/northfield-public-school/membership-requests", { professionalName: "Dr. A. Lindqvist", title: "Physics teacher", subjects: ["Physics"] });
    await same("POST", "/institutions/northfield-public-school/membership-requests", { professionalName: "Dr. A. Lindqvist", title: "Physics teacher" });
    p.as("maya_learns");
    const members = await same("GET", `/workspace/institutions/${inst}/members`);
    const prof = members.old.data.find((m: { user: { handle: string } }) => m.user.handle === "prof_lindqvist").id;
    await same("POST", `/workspace/institutions/${inst}/members/${prof}/review`, { approve: true, roles: ["REGISTRAR"] });
    await same("POST", `/workspace/institutions/${inst}/members`, { handle: "@chem_with_ana", title: "Chemistry teacher", roles: [] });
    await same("POST", `/workspace/institutions/${inst}/members`, { handle: "nobody_here", title: "x" });
    p.as("chem_with_ana");
    const ws = await same("GET", "/me/workspaces");
    await same("POST", `/me/memberships/${ws.old.data.staff[0].id}`, { action: "accept" });
    p.as("maya_learns");
    const all = await same("GET", `/workspace/institutions/${inst}/members`);
    const ana = all.old.data.find((m: { user: { handle: string } }) => m.user.handle === "chem_with_ana").id;
    const own = all.old.data.find((m: { user: { handle: string } }) => m.user.handle === "maya_learns").id;
    await same("PUT", `/workspace/institutions/${inst}/members/${ana}/roles`, { roles: ["CLASS_TEACHER"] });
    await same("PUT", `/workspace/institutions/${inst}/members/${own}/roles`, { roles: [] });
    const classes = await same("GET", `/workspace/institutions/${inst}/classes`);
    const classA = classes.old.data.find((c: { label: string }) => c.label.endsWith("A")).id;
    await same("POST", `/workspace/institutions/${inst}/classes/${classA}/teachers`, { membershipId: ana, kind: "CLASS_TEACHER" });
    await same("GET", `/workspace/institutions/${inst}/classes/${classA}`);
    await same("GET", `/workspace/institutions/${inst}/audit`);
    p.as("chem_with_ana");
    await same("GET", `/workspace/institutions/${inst}`);
    await same("GET", `/workspace/institutions/${inst}/classes`);
    await same("GET", `/workspace/institutions/${inst}/members`);
    await same("GET", `/workspace/institutions/${inst}/overview`);
  });

  it("students, enrollment codes and claims", async () => {
    p.as("prof_lindqvist");
    const classes = await same("GET", `/workspace/institutions/${inst}/classes`);
    const classA = classes.old.data.find((c: { label: string }) => c.label.endsWith("A")).id;
    await same("POST", `/workspace/institutions/${inst}/students`, { admissionNo: "A-001", fullName: "Nia Brooks", rollNumber: "1", birthDate: "2012-04-01", classId: classA });
    await same("POST", `/workspace/institutions/${inst}/students/import`, { classId: classA, rows: [{ admissionNo: "A-002", fullName: "Sam Okoye", rollNumber: "2" }, { admissionNo: "A-003", fullName: "Ben Adeyemi", rollNumber: "3" }] });
    await same("POST", `/workspace/institutions/${inst}/students`, { admissionNo: "A-001", fullName: "Duplicate", classId: classA });
    const roster = await same("GET", `/workspace/institutions/${inst}/students`);
    await same("GET", `/workspace/institutions/${inst}/students?q=nia&class=${classA}`);
    const nia = roster.old.data.items.find((x: { fullName: string }) => x.fullName === "Nia Brooks").id;
    const sam = roster.old.data.items.find((x: { fullName: string }) => x.fullName === "Sam Okoye").id;
    // Codes are random per API: each API's own code goes to that API.
    const code = await p.both("POST", `/workspace/institutions/${inst}/students/${nia}/code`);
    expectSame(p.compare({ old: { ...code.old, body: { ...(code.old.body as object), data: "<code>" } }, new: { ...code.new, body: { ...(code.new.body as object), data: "<code>" } } }), "issue code");
    const oldCode = (code.old.body as { data: { code: string } }).data.code;
    const newCode = (code.new.body as { data: { code: string } }).data.code;
    p.as("newbie_nia");
    await same("GET", "/institutions/northfield-public-school/enrollment-options");
    await same("POST", "/institutions/northfield-public-school/enrollment-claims", { fullName: "Nia Brooks", code: "WRONG-CODE-0000" });
    const withCode = await p.bothWith("POST", "/institutions/northfield-public-school/enrollment-claims", { fullName: "Nia Brooks", code: oldCode }, { fullName: "Nia Brooks", code: newCode });
    if (process.env.PARITY_DEBUG) console.log("DBG claim", JSON.stringify(withCode.old).slice(0, 300));
    expectSame(withCode, "claim with code");
    await same("GET", "/me/workspaces");
    p.as("stargazer_sam");
    await same("POST", "/institutions/northfield-public-school/enrollment-claims", { fullName: "Sam Okoye", classId: classA, rollNumber: "2" });
    p.as("chem_with_ana");
    const claims = await same("GET", `/workspace/institutions/${inst}/enrollment`);
    const samClaim = claims.old.data.find((c: { fullName: string }) => c.fullName === "Sam Okoye").id;
    const niaClaim = claims.old.data.find((c: { fullName: string }) => c.fullName === "Nia Brooks").id;
    await same("POST", `/workspace/institutions/${inst}/enrollment/${samClaim}`, { action: "request_info", message: "Which bus do you take?" });
    p.as("stargazer_sam");
    const sws = await same("GET", "/me/workspaces");
    await same("POST", `/me/enrollment-claims/${sws.old.data.claims[0].id}`, { action: "answer", note: "Bus 4" });
    p.as("chem_with_ana");
    await same("POST", `/workspace/institutions/${inst}/enrollment/${samClaim}`, { action: "approve", studentId: sam });
    await same("POST", `/workspace/institutions/${inst}/enrollment/${samClaim}`, { action: "approve", studentId: sam, method: "in_person" });
    await same("POST", `/workspace/institutions/${inst}/enrollment/${niaClaim}`, { action: "approve" });
    await same("GET", `/workspace/institutions/${inst}/enrollment?closed=1`);
    await same("POST", `/workspace/institutions/${inst}/announcements`, { audience: "CLASS", classId: classA, title: "Lab day", body: "Bring goggles." });
    await same("POST", `/workspace/institutions/${inst}/announcements`, { audience: "MEMBERS", title: "Assembly", body: "Friday 9am." });
    p.as("newbie_nia");
    await same("GET", `/me/student/${inst}`);
    await same("GET", "/notifications");
    p.as("prof_lindqvist");
    const classB = classes.old.data.find((c: { label: string }) => c.label.endsWith("B")).id;
    await same("POST", `/workspace/institutions/${inst}/students/${sam}/move`, { classId: classB, rollNumber: "9" });
    await same("POST", `/workspace/institutions/${inst}/students/${sam}/status`, { action: "suspend" });
    await same("POST", `/workspace/institutions/${inst}/students/${sam}/status`, { action: "suspend" });
    await same("POST", `/workspace/institutions/${inst}/students/${sam}/status`, { action: "reactivate" });
    await same("GET", `/workspace/institutions/${inst}/announcements`);
    await same("GET", `/workspace/institutions/${inst}/overview`);
  });

  it("guardians: request, invitation code, acceptance, verification, access", async () => {
    p.as("newbie_nia");
    await same("POST", `/me/student/${inst}/guardians`, { guardianName: "Omar Farouk", relationship: "Uncle", phone: "+919800000000" });
    p.as("prof_lindqvist");
    const links = await same("GET", `/workspace/institutions/${inst}/guardians`);
    const link = links.old.data[0].id;
    const code = await p.both("POST", `/workspace/institutions/${inst}/guardians/${link}/code`);
    const oldCode = (code.old.body as { data: { code: string } }).data.code;
    const newCode = (code.new.body as { data: { code: string } }).data.code;
    p.as("newbie_nia");
    expectSame(await p.bothWith("POST", "/me/guardian", { code: oldCode, relationship: "Uncle", consent: true }, { code: newCode, relationship: "Uncle", consent: true }), "student enters guardian code");
    p.as("omar_runs");
    await same("POST", "/me/guardian", { code: "NOPE-NOPE-NOPE", relationship: "Uncle", consent: true });
    expectSame(await p.bothWith("POST", "/me/guardian", { code: oldCode, relationship: "Uncle", consent: true }, { code: newCode, relationship: "Uncle", consent: true }), "guardian enters code");
    await same("GET", "/me/workspaces");
    const doc = await p.bothForm(`/me/guardian/${link}/files`, {}, { file: { data: PDF, name: "id.pdf", type: "application/pdf" } });
    expectSame(doc, "guardian document");
    await same("GET", `/me/guardian/${link}`);
    p.as("prof_lindqvist");
    await same("POST", `/workspace/institutions/${inst}/guardians/${link}/decision`, { action: "approve" });
    await same("POST", `/workspace/institutions/${inst}/guardians/${link}/decision`, { action: "approve", relationshipMethod: "legal_document", contactConfirmed: true, scopes: ["CLASS", "ANNOUNCEMENTS", "RESOURCES"] });
    p.as("omar_runs");
    await same("GET", `/me/guardian/${link}`);
    p.as("prof_lindqvist");
    await same("POST", `/workspace/institutions/${inst}/guardians`, { guardianName: "Second", relationship: "Aunt", email: "aunt@example.org", studentId: (await same("GET", `/workspace/institutions/${inst}/students`)).old.data.items[0].id });
    await same("DELETE", `/workspace/institutions/${inst}/guardians/${link}`);
    p.as("omar_runs");
    await same("GET", `/me/guardian/${link}`);
  });

  it("iSchoolie suspends and reinstates; access follows", async () => {
    p.as("ischoolie_team");
    await same("POST", `/platform/institutions/${inst}/status`, { action: "suspend", note: "Checking a complaint." });
    p.as("newbie_nia");
    await same("GET", `/me/student/${inst}`);
    p.as("maya_learns");
    await same("PATCH", `/workspace/institutions/${inst}/profile`, { description: "x" });
    p.as(null);
    await same("GET", "/institutions/northfield-public-school");
    p.as("omar_runs");
    await same("POST", `/platform/institutions/${inst}/status`, { action: "reinstate", note: "x" });
    p.as("ischoolie_team");
    await same("POST", `/platform/institutions/${inst}/status`, { action: "reinstate", note: "Resolved." });
    await same("GET", "/platform/institutions?status=VERIFIED");
    p.as("maya_learns");
    await same("GET", "/notifications");
  });
});
