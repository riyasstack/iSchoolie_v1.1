/**
 * Data for the row-level security tests, inserted by the superuser (who isn't subject to the
 * policies). Every id says what it is. Institutions:
 *   A  verified, takes enrollment requests. Staff: owner, principal, registrar, librarian (no
 *      permissions), class teacher of A1, subject teacher of A2. Students: one linked (A1), one
 *      unlinked with a claim code (A2), one adult (A1). Guardians: one with every category, one
 *      with none, one invitation waiting for its code.
 *   B  verified, no enrollment requests. Owner and one student.
 *   S  suspended. Owner.
 *   R  verified: one member per role template (every role), for the permission matrix.
 *   X  in another workspace entirely.
 */
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import * as t from "../../src/db/schema";
import { ROLE_KEYS } from "../../src/institutions/roles";

export const WS = "ws_live";
export const WS2 = "ws_other";
const now = new Date("2026-12-08T10:00:00Z");
const future = new Date("2099-01-01T00:00:00Z");

export const CLAIM_CODE_HASH = "claimhash-s-a2";
export const GUARDIAN_CODE_HASH = "guardianhash-g-invite";

export const ACTORS = {
  owner_a: "u_owner_a",
  principal_a: "u_principal_a",
  registrar_a: "u_registrar_a",
  librarian_a: "u_librarian_a",
  teacher_a1: "u_teacher_a1",
  teacher_a2: "u_teacher_a2",
  student_a1: "u_student_a1",
  guardian_a1: "u_guardian_a1",
  guardian_noscope: "u_guardian_noscope",
  requester: "u_requester",
  owner_b: "u_owner_b",
  student_b1: "u_student_b1",
  owner_s: "u_owner_s",
  outsider: "u_outsider",
  reviewer: "u_reviewer",
  applicant: "u_applicant",
} as const;
export type ActorName = keyof typeof ACTORS | "guest" | "other_ws";
export const roleUser = (role: string) => `u_role_${role.toLowerCase()}`;
export const roleMembership = (role: string) => `m_role_${role.toLowerCase()}`;

const user = (id: string, ws = WS) => ({ id, workspaceId: ws, handle: id, handleLower: id, displayName: id });

export async function seedRlsFixtures(db: NodePgDatabase<typeof t>) {
  await db.insert(t.demoWorkspace).values([
    { id: WS, kind: "LIVE", seedVersion: 1 },
    { id: WS2, kind: "DEMO", seedVersion: 1 },
  ]);
  await db.insert(t.user).values([
    ...Object.values(ACTORS).map((id) => user(id)),
    ...ROLE_KEYS.map((r) => user(roleUser(r))),
    user("u_role_target"),
    user("u_other", WS2),
  ]);
  await db.insert(t.platformGrant).values({ workspaceId: WS, userId: ACTORS.reviewer, role: "REVIEWER" });

  const inst = (id: string, status: "VERIFIED" | "SUSPENDED", accepts: boolean, ws = WS) => ({
    id, workspaceId: ws, slug: id, type: "SCHOOL" as const, status, legalName: `${id} legal`, name: id, nameLower: id,
    city: "Chennai", state: "TN", country: "IN", acceptsEnrollmentClaims: accepts, updatedAt: now,
  });
  await db.insert(t.institution).values([
    inst("inst_a", "VERIFIED", true), inst("inst_b", "VERIFIED", false), inst("inst_s", "SUSPENDED", false),
    inst("inst_r", "VERIFIED", false), inst("inst_x", "VERIFIED", true, WS2),
  ]);

  const member = (id: string, institutionId: string, userId: string, status: "ACTIVE" | "REQUESTED" = "ACTIVE", ws = WS) =>
    ({ id, workspaceId: ws, institutionId, userId, status, updatedAt: now });
  await db.insert(t.institutionMembership).values([
    member("m_owner_a", "inst_a", ACTORS.owner_a), member("m_principal_a", "inst_a", ACTORS.principal_a),
    member("m_registrar_a", "inst_a", ACTORS.registrar_a), member("m_librarian_a", "inst_a", ACTORS.librarian_a),
    member("m_teacher_a1", "inst_a", ACTORS.teacher_a1), member("m_teacher_a2", "inst_a", ACTORS.teacher_a2),
    member("m_req_a", "inst_a", ACTORS.requester, "REQUESTED"),
    member("m_owner_b", "inst_b", ACTORS.owner_b), member("m_owner_s", "inst_s", ACTORS.owner_s),
    ...ROLE_KEYS.map((r) => member(roleMembership(r), "inst_r", roleUser(r))),
    member("m_role_target", "inst_r", "u_role_target"),
    member("m_other", "inst_x", "u_other", "ACTIVE", WS2),
  ]);
  const grant = (membershipId: string, institutionId: string, role: string, ws = WS) =>
    ({ workspaceId: ws, institutionId, membershipId, role, grantedById: ACTORS.reviewer });
  await db.insert(t.institutionRoleGrant).values([
    grant("m_owner_a", "inst_a", "OWNER"), grant("m_principal_a", "inst_a", "PRINCIPAL"), grant("m_registrar_a", "inst_a", "REGISTRAR"),
    grant("m_librarian_a", "inst_a", "LIBRARIAN"), grant("m_teacher_a1", "inst_a", "CLASS_TEACHER"), grant("m_teacher_a2", "inst_a", "SUBJECT_TEACHER"),
    grant("m_owner_b", "inst_b", "OWNER"), grant("m_owner_s", "inst_s", "OWNER"),
    ...ROLE_KEYS.map((r) => grant(roleMembership(r), "inst_r", r)),
    grant("m_role_target", "inst_r", "SUPPORT_STAFF"),
    grant("m_other", "inst_x", "OWNER", WS2),
  ]);

  const year = (id: string, institutionId: string) => ({ id, workspaceId: WS, institutionId, name: "2026-27", startsOn: new Date("2026-06-01"), endsOn: new Date("2027-04-30") });
  await db.insert(t.academicYear).values([year("y_a", "inst_a"), year("y_b", "inst_b"), year("y_s", "inst_s"), year("y_r", "inst_r")]);
  await db.insert(t.department).values([{ id: "dept_a", workspaceId: WS, institutionId: "inst_a", name: "Science" }]);
  await db.insert(t.subject).values([
    { id: "subj_a", workspaceId: WS, institutionId: "inst_a", name: "Physics" },
    { id: "subj_b", workspaceId: WS, institutionId: "inst_b", name: "Physics" },
  ]);
  const cls = (id: string, institutionId: string, yearId: string, status: "ACTIVE" | "DRAFT" = "ACTIVE") =>
    ({ id, workspaceId: WS, institutionId, yearId, grade: "Grade 10", section: id, status });
  await db.insert(t.classSection).values([
    cls("c_a1", "inst_a", "y_a"), cls("c_a2", "inst_a", "y_a"), cls("c_a_draft", "inst_a", "y_a", "DRAFT"),
    cls("c_b1", "inst_b", "y_b"), cls("c_s1", "inst_s", "y_s"), cls("c_r1", "inst_r", "y_r"),
  ]);
  await db.insert(t.teacherAssignment).values([
    { id: "ta_a1", workspaceId: WS, institutionId: "inst_a", classId: "c_a1", membershipId: "m_teacher_a1", kind: "CLASS_TEACHER", assignedById: ACTORS.owner_a },
    { id: "ta_a2", workspaceId: WS, institutionId: "inst_a", classId: "c_a2", membershipId: "m_teacher_a2", kind: "SUBJECT_TEACHER", subjectId: "subj_a", assignedById: ACTORS.owner_a },
  ]);

  const student = (id: string, institutionId: string, userId: string | null, birthDate: string, extra: Partial<typeof t.studentRecord.$inferInsert> = {}) =>
    ({ id, workspaceId: WS, institutionId, admissionNo: id, fullName: id, userId, birthDate: new Date(birthDate), status: "ACTIVE" as const, updatedAt: now, ...extra });
  await db.insert(t.studentRecord).values([
    student("s_a1", "inst_a", ACTORS.student_a1, "2013-05-01"),
    student("s_a2", "inst_a", null, "2012-01-01", { claimCodeHash: CLAIM_CODE_HASH, claimCodeExpiresAt: future }),
    student("s_adult", "inst_a", null, "2000-01-01"),
    student("s_b1", "inst_b", ACTORS.student_b1, "2013-05-01"),
    student("s_r1", "inst_r", null, "2013-05-01"),
  ]);
  const enroll = (id: string, institutionId: string, studentId: string, classId: string) => ({ id, workspaceId: WS, institutionId, studentId, classId });
  await db.insert(t.studentEnrollment).values([
    enroll("e_a1", "inst_a", "s_a1", "c_a1"), enroll("e_a2", "inst_a", "s_a2", "c_a2"), enroll("e_adult", "inst_a", "s_adult", "c_a1"),
    enroll("e_b1", "inst_b", "s_b1", "c_b1"), enroll("e_r1", "inst_r", "s_r1", "c_r1"),
  ]);

  const active = { status: "ACTIVE" as const, contactVerifiedAt: now, relationshipMethod: "in_person", guardianConsentAt: now, reviewedById: ACTORS.registrar_a };
  const link = (id: string, institutionId: string, studentId: string, extra: Partial<typeof t.guardianLink.$inferInsert>) =>
    ({ id, workspaceId: WS, institutionId, studentId, status: "REQUESTED" as const, guardianName: id, relationship: "parent", requestedById: ACTORS.registrar_a, updatedAt: now, ...extra });
  await db.insert(t.guardianLink).values([
    link("g_a1", "inst_a", "s_a1", { ...active, guardianId: ACTORS.guardian_a1, scopes: ["CLASS", "ANNOUNCEMENTS", "RESOURCES"] }),
    link("g_noscope", "inst_a", "s_a1", { ...active, guardianId: ACTORS.guardian_noscope, scopes: [] }),
    // An adult who hasn't agreed: the guardian must not see them.
    link("g_adult", "inst_a", "s_adult", { ...active, guardianId: ACTORS.guardian_a1, scopes: ["CLASS", "ANNOUNCEMENTS", "RESOURCES"] }),
    link("g_invite", "inst_a", "s_a2", { status: "INVITED", codeHash: GUARDIAN_CODE_HASH, codeExpiresAt: future }),
    link("g_r1", "inst_r", "s_r1", {}),
  ]);
  await db.insert(t.consentEvent).values({ id: "ce_a1", workspaceId: WS, institutionId: "inst_a", guardianLinkId: "g_a1", userId: ACTORS.guardian_a1, party: "guardian", granted: true, version: "2026-12" });
  await db.insert(t.enrollmentClaim).values([
    { id: "cl_a1", workspaceId: WS, institutionId: "inst_a", userId: ACTORS.requester, classId: "c_a1", fullName: "x", updatedAt: now },
    { id: "cl_b1", workspaceId: WS, institutionId: "inst_b", userId: ACTORS.requester, classId: "c_b1", fullName: "x", updatedAt: now },
    { id: "cl_r1", workspaceId: WS, institutionId: "inst_r", userId: ACTORS.requester, classId: "c_r1", fullName: "x", updatedAt: now },
  ]);

  const ann = (id: string, institutionId: string, audience: "PUBLIC" | "STAFF" | "MEMBERS" | "CLASS", classId: string | null = null) =>
    ({ id, workspaceId: WS, institutionId, audience, classId, title: id, body: id, authorId: ACTORS.owner_a });
  await db.insert(t.institutionAnnouncement).values([
    ann("an_a_pub", "inst_a", "PUBLIC"), ann("an_a_staff", "inst_a", "STAFF"), ann("an_a_members", "inst_a", "MEMBERS"),
    ann("an_a_c1", "inst_a", "CLASS", "c_a1"), ann("an_a_c2", "inst_a", "CLASS", "c_a2"),
    ann("an_b_staff", "inst_b", "STAFF"), ann("an_s_pub", "inst_s", "PUBLIC"),
  ]);
  await db.insert(t.classResource).values([
    { id: "r_a1", workspaceId: WS, institutionId: "inst_a", classId: "c_a1", title: "r_a1", addedById: ACTORS.teacher_a1 },
    { id: "r_a2", workspaceId: WS, institutionId: "inst_a", classId: "c_a2", title: "r_a2", addedById: ACTORS.teacher_a2 },
    { id: "r_b1", workspaceId: WS, institutionId: "inst_b", classId: "c_b1", title: "r_b1", addedById: ACTORS.owner_b },
    { id: "r_r1", workspaceId: WS, institutionId: "inst_r", classId: "c_r1", title: "r_r1", addedById: ACTORS.owner_b },
  ]);
  await db.insert(t.institutionApplication).values({ id: "app_1", workspaceId: WS, applicantId: ACTORS.applicant, status: "SUBMITTED", updatedAt: now });
  await db.insert(t.verificationEvent).values([
    { id: "ve_pub", workspaceId: WS, applicationId: "app_1", actorId: ACTORS.reviewer, action: "more_info", internal: false },
    { id: "ve_int", workspaceId: WS, applicationId: "app_1", actorId: ACTORS.reviewer, action: "note", internal: true },
  ]);
  const file = (id: string, uploadedById: string, owner: { applicationId?: string; guardianLinkId?: string; resourceId?: string }) =>
    ({ id, workspaceId: WS, uploadedById, name: id, mime: "application/pdf", bytes: 1, storageKey: `ws/${WS}/private/${id}`, kind: "doc", ...owner });
  await db.insert(t.privateFile).values([
    file("pf_evidence", ACTORS.applicant, { applicationId: "app_1" }), file("pf_guardian", ACTORS.guardian_a1, { guardianLinkId: "g_a1" }),
    file("pf_r_a1", ACTORS.teacher_a1, { resourceId: "r_a1" }), file("pf_r_b1", ACTORS.owner_b, { resourceId: "r_b1" }),
  ]);
  const audit = (id: string, institutionId: string | null, actorId: string) => ({ id, workspaceId: WS, institutionId, actorId, action: "x", targetType: "x", targetId: "x", summary: "x" });
  await db.insert(t.auditEvent).values([audit("au_a", "inst_a", ACTORS.owner_a), audit("au_b", "inst_b", ACTORS.owner_b), audit("au_platform", null, ACTORS.reviewer), audit("au_r", "inst_r", ACTORS.reviewer)]);

  // ---------------------------------------------------------------- campus network
  await db.insert(t.post).values([
    { id: "p_a", workspaceId: WS, authorId: ACTORS.owner_a, text: "hello", textLower: "hello" },
    { id: "p_other", workspaceId: WS2, authorId: "u_other", text: "hello", textLower: "hello" },
  ]);
  await db.insert(t.bookmark).values({ workspaceId: WS, userId: ACTORS.student_a1, postId: "p_a" });
  await db.insert(t.draft).values({ id: "d_student", workspaceId: WS, userId: ACTORS.student_a1, payload: {}, updatedAt: now });
  await db.insert(t.notification).values({ id: "n_student", workspaceId: WS, recipientId: ACTORS.student_a1, actorId: ACTORS.owner_a, type: "LIKE", dedupeKey: "n1" });
  await db.insert(t.report).values({ id: "rep_student", workspaceId: WS, reporterId: ACTORS.student_a1, targetType: "POST", targetId: "p_a", category: "spam" });
  await db.insert(t.block).values({ workspaceId: WS, blockerId: ACTORS.owner_a, blockedId: ACTORS.outsider });
  await db.insert(t.list).values([
    { id: "l_private", workspaceId: WS, ownerId: ACTORS.owner_a, name: "private", isPrivate: true },
    { id: "l_public", workspaceId: WS, ownerId: ACTORS.owner_a, name: "public", isPrivate: false },
  ]);
  await db.insert(t.conversation).values([
    { id: "dm_1", workspaceId: WS, kind: "DIRECT", createdById: ACTORS.student_a1 },
    { id: "grp_1", workspaceId: WS, kind: "GROUP", createdById: ACTORS.owner_a },
  ]);
  await db.insert(t.participant).values([
    { workspaceId: WS, conversationId: "dm_1", userId: ACTORS.student_a1 },
    { workspaceId: WS, conversationId: "dm_1", userId: ACTORS.guardian_a1 },
    { workspaceId: WS, conversationId: "grp_1", userId: ACTORS.owner_a, role: "ADMIN" },
    { workspaceId: WS, conversationId: "grp_1", userId: ACTORS.teacher_a1 },
    { workspaceId: WS, conversationId: "grp_1", userId: ACTORS.registrar_a, leftAt: now },
  ]);
  await db.insert(t.message).values([
    { id: "msg_dm", workspaceId: WS, conversationId: "dm_1", senderId: ACTORS.student_a1, text: "hi", clientKey: "k1" },
    { id: "msg_grp", workspaceId: WS, conversationId: "grp_1", senderId: ACTORS.owner_a, text: "hi", clientKey: "k2" },
  ]);
  const media = (id: string, ownerId: string, scope: "MESSAGE" | "POST") =>
    ({ id, workspaceId: WS, ownerId, kind: "IMAGE" as const, scope, mime: "image/jpeg", storageKey: `ws/${WS}/${id}`, bytes: 1, status: "READY" as const });
  await db.insert(t.mediaAsset).values([media("media_dm", ACTORS.student_a1, "MESSAGE"), media("media_post", ACTORS.owner_a, "POST")]);
  await db.insert(t.messageAttachment).values({ workspaceId: WS, messageId: "msg_dm", mediaId: "media_dm" });
}
