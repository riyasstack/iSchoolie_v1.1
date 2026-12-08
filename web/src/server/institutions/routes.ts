/** API routes of the institution ecosystem, merged into the table in ../api-routes.ts. */
import { z } from "zod";
import type { RouteDef } from "../api/http";
import { idSchema } from "@/lib/schemas";
import * as L from "@/lib/institutions";
import * as App from "./applications";
import * as Dir from "./directory";
import * as Mem from "./members";
import * as Aca from "./academics";
import * as Stu from "./students";
import * as Gua from "./guardians";
import { boundedForm, fileFromForm, servePrivateFile } from "./files";
import { myWorkspaces } from "./me";

const slug = z.string().min(1).max(160).regex(/^[a-z0-9-]+$/, "Unknown institution.");
const id = (v: string) => idSchema.parse(v);
const search = z.string().max(120).default("");
const type = z.enum(Object.keys(L.INSTITUTION_TYPES) as [L.InstitutionTypeKey, ...L.InstitutionTypeKey[]]);
const kind = z.enum(L.STRUCTURE_KINDS);
const W = "/workspace/institutions/:id";

export const institutionRoutes: RouteDef[] = [
  // ------------------------------------------------------------------ public discovery
  {
    method: "GET", pattern: "/institutions", guest: true,
    handler: ({ ctx, query }) => Dir.listInstitutions(ctx, query(z.object({ q: search, type: type.optional(), city: search, state: search, program: search, cursor: z.string().max(10).optional() }))),
  },
  { method: "GET", pattern: "/institutions/:slug", guest: true, handler: ({ ctx, params }) => Dir.publicInstitution(ctx, slug.parse(params.slug)) },
  { method: "POST", pattern: "/institutions/:slug/membership-requests", handler: async ({ ctx, params, json }) => Mem.requestMembership(ctx, slug.parse(params.slug), await json(L.membershipRequestSchema)) },
  { method: "GET", pattern: "/institutions/:slug/enrollment-options", handler: ({ ctx, params }) => Stu.enrollmentOptions(ctx, slug.parse(params.slug)) },
  { method: "POST", pattern: "/institutions/:slug/enrollment-claims", handler: async ({ ctx, params, json }) => Stu.createClaim(ctx, slug.parse(params.slug), await json(L.enrollmentClaimSchema)) },

  // ------------------------------------------------------------------ the signed-in person
  { method: "GET", pattern: "/me/workspaces", handler: ({ ctx }) => myWorkspaces(ctx) },
  { method: "POST", pattern: "/me/memberships/:id", handler: async ({ ctx, params, json }) => Mem.respondMembership(ctx, id(params.id), (await json(z.object({ action: z.enum(["accept", "decline", "cancel", "leave"]) }))).action) },
  { method: "POST", pattern: "/me/enrollment-claims/:id", handler: async ({ ctx, params, json }) => Stu.updateMyClaim(ctx, id(params.id), await json(z.object({ action: z.enum(["answer", "cancel"]), note: z.string().trim().max(1000).default("") }))) },
  { method: "GET", pattern: "/me/student/:id", handler: ({ ctx, params }) => Stu.studentWorkspace(ctx, id(params.id)) },
  { method: "POST", pattern: "/me/student/:id/guardians", handler: async ({ ctx, params, json }) => Gua.requestGuardian(ctx, id(params.id), await json(L.guardianDetailsSchema)) },
  { method: "POST", pattern: "/me/student/:id/guardians/:link", handler: async ({ ctx, params, json }) => Gua.studentConsent(ctx, id(params.id), id(params.link), (await json(z.object({ consent: z.boolean() }))).consent) },
  { method: "POST", pattern: "/me/guardian", handler: async ({ ctx, json }) => Gua.acceptGuardian(ctx, await json(L.acceptGuardianSchema)) },
  { method: "GET", pattern: "/me/guardian/:id", handler: ({ ctx, params }) => Gua.guardianWorkspace(ctx, id(params.id)) },
  { method: "DELETE", pattern: "/me/guardian/:id", handler: ({ ctx, params }) => Gua.leaveGuardian(ctx, id(params.id)) },
  { method: "POST", pattern: "/me/guardian/:id/files", handler: async ({ ctx, params, req }) => Gua.addGuardianEvidence(ctx, id(params.id), (await fileFromForm(req)).file) },
  { method: "GET", pattern: "/private-files/:id", handler: ({ ctx, params }) => servePrivateFile(ctx, id(params.id)) },

  // ------------------------------------------------------------------ applications
  { method: "POST", pattern: "/institution-applications", handler: async ({ ctx, json }) => App.createApplication(ctx, await json(z.object({ institutionSlug: slug.optional() }))) },
  { method: "GET", pattern: "/institution-applications/:id", handler: ({ ctx, params }) => App.getApplication(ctx, id(params.id)) },
  { method: "PATCH", pattern: "/institution-applications/:id", handler: async ({ ctx, params, json }) => App.updateApplication(ctx, id(params.id), await json(L.applicationDraftSchema)) },
  { method: "POST", pattern: "/institution-applications/:id/submit", handler: async ({ ctx, params, json }) => App.submitApplication(ctx, id(params.id), await json(L.submitSchema)) },
  { method: "POST", pattern: "/institution-applications/:id/withdraw", handler: ({ ctx, params }) => App.withdrawApplication(ctx, id(params.id)) },
  { method: "POST", pattern: "/institution-applications/:id/files", handler: async ({ ctx, params, req }) => { const f = await fileFromForm(req); return App.addEvidence(ctx, id(params.id), f.file, f.kind); } },
  { method: "DELETE", pattern: "/institution-applications/:id/files/:file", handler: ({ ctx, params }) => App.removeEvidence(ctx, id(params.id), id(params.file)) },

  // ------------------------------------------------------------------ iSchoolie verification center
  { method: "GET", pattern: "/platform/applications", handler: ({ ctx, query }) => App.reviewQueue(ctx, query(z.object({ queue: z.enum(["pending", "review", "info", "approved", "rejected", "disputes"]).default("pending") })).queue) },
  { method: "POST", pattern: "/platform/applications/:id/assign", handler: ({ ctx, params }) => App.assignReview(ctx, id(params.id)) },
  { method: "POST", pattern: "/platform/applications/:id/note", handler: async ({ ctx, params, json }) => App.addReviewNote(ctx, id(params.id), (await json(L.reviewNoteSchema)).note) },
  { method: "POST", pattern: "/platform/applications/:id/request-info", handler: async ({ ctx, params, json }) => App.sendBack(ctx, id(params.id), "MORE_INFO", (await json(L.reviewNoteSchema)).note) },
  { method: "POST", pattern: "/platform/applications/:id/reject", handler: async ({ ctx, params, json }) => App.sendBack(ctx, id(params.id), "REJECTED", (await json(L.reviewNoteSchema)).note) },
  { method: "POST", pattern: "/platform/applications/:id/approve", handler: async ({ ctx, params, json }) => App.approveApplication(ctx, id(params.id), await json(L.approveApplicationSchema)) },
  { method: "GET", pattern: "/platform/institutions", handler: ({ ctx, query }) => App.platformInstitutions(ctx, query(z.object({ status: z.enum(["VERIFIED", "SUSPENDED", "REVOKED"]).optional() })).status) },
  {
    method: "POST", pattern: "/platform/institutions/:id/status",
    handler: async ({ ctx, params, json }) => { const b = await json(L.reviewNoteSchema.extend({ action: z.enum(["suspend", "reinstate", "revoke"]) })); return App.setInstitutionStatus(ctx, id(params.id), b.action, b.note); },
  },

  // ------------------------------------------------------------------ institution workspace
  { method: "GET", pattern: W, handler: ({ ctx, params }) => Mem.workspaceInfo(ctx, id(params.id)) },
  { method: "GET", pattern: `${W}/overview`, handler: ({ ctx, params }) => Aca.overview(ctx, id(params.id)) },
  { method: "PATCH", pattern: `${W}/profile`, handler: async ({ ctx, params, json }) => Mem.updateProfile(ctx, id(params.id), await json(L.institutionProfileSchema)) },
  { method: "PUT", pattern: `${W}/official-account`, handler: ({ ctx, params }) => Mem.setOfficialAccount(ctx, id(params.id), true) },
  { method: "DELETE", pattern: `${W}/official-account`, handler: ({ ctx, params }) => Mem.setOfficialAccount(ctx, id(params.id), false) },
  { method: "GET", pattern: `${W}/audit`, handler: ({ ctx, params, query }) => Mem.auditLog(ctx, id(params.id), query(z.object({ cursor: z.string().datetime().optional() })).cursor) },

  { method: "GET", pattern: `${W}/members`, handler: ({ ctx, params }) => Mem.listMembers(ctx, id(params.id)) },
  { method: "POST", pattern: `${W}/members`, handler: async ({ ctx, params, json }) => Mem.inviteMember(ctx, id(params.id), await json(L.inviteMemberSchema)) },
  { method: "POST", pattern: `${W}/members/:member/review`, handler: async ({ ctx, params, json }) => Mem.reviewMember(ctx, id(params.id), id(params.member), await json(L.reviewMemberSchema)) },
  { method: "PUT", pattern: `${W}/members/:member/roles`, handler: async ({ ctx, params, json }) => Mem.setMemberRoles(ctx, id(params.id), id(params.member), (await json(L.memberRolesSchema)).roles) },
  { method: "POST", pattern: `${W}/members/:member/status`, handler: async ({ ctx, params, json }) => { const b = await json(L.memberStatusSchema); return Mem.setMemberStatus(ctx, id(params.id), id(params.member), b.action, b.note); } },

  { method: "GET", pattern: `${W}/structure`, handler: ({ ctx, params }) => Aca.structure(ctx, id(params.id)) },
  { method: "POST", pattern: `${W}/structure/:kind`, handler: async ({ ctx, params, json }) => Aca.saveStructure(ctx, id(params.id), kind.parse(params.kind), null, await json(z.unknown())) },
  { method: "PUT", pattern: `${W}/structure/:kind/:item`, handler: async ({ ctx, params, json }) => Aca.saveStructure(ctx, id(params.id), kind.parse(params.kind), id(params.item), await json(z.unknown())) },
  { method: "DELETE", pattern: `${W}/structure/:kind/:item`, handler: ({ ctx, params }) => Aca.deleteStructure(ctx, id(params.id), kind.parse(params.kind), id(params.item)) },

  { method: "GET", pattern: `${W}/classes`, handler: ({ ctx, params, query }) => Aca.listClasses(ctx, id(params.id), query(z.object({ year: idSchema.optional() })).year) },
  { method: "POST", pattern: `${W}/classes`, handler: async ({ ctx, params, json }) => Aca.createClass(ctx, id(params.id), await json(L.createClassSchema)) },
  { method: "GET", pattern: `${W}/classes/:class`, handler: ({ ctx, params }) => Aca.getClass(ctx, id(params.id), id(params.class)) },
  { method: "PATCH", pattern: `${W}/classes/:class`, handler: async ({ ctx, params, json }) => Aca.updateClass(ctx, id(params.id), id(params.class), await json(L.updateClassSchema)) },
  { method: "POST", pattern: `${W}/classes/:class/teachers`, handler: async ({ ctx, params, json }) => Aca.assignTeacher(ctx, id(params.id), id(params.class), await json(L.assignTeacherSchema)) },
  { method: "DELETE", pattern: `${W}/classes/:class/teachers/:item`, handler: ({ ctx, params }) => Aca.endAssignment(ctx, id(params.id), id(params.class), id(params.item)) },
  {
    method: "POST", pattern: `${W}/classes/:class/resources`,
    // Multipart: the details as text fields, plus an optional file.
    handler: async ({ ctx, params, req }) => {
      const form = await boundedForm(req);
      const file = form.get("file");
      const fields = Object.fromEntries([...form].filter(([k, v]) => k !== "file" && typeof v === "string" && v !== ""));
      return Aca.addResource(ctx, id(params.id), id(params.class), L.resourceSchema.parse(fields), file instanceof File && file.size ? file : null);
    },
  },
  { method: "DELETE", pattern: `${W}/classes/:class/resources/:item`, handler: ({ ctx, params }) => Aca.deleteResource(ctx, id(params.id), id(params.class), id(params.item)) },

  { method: "GET", pattern: `${W}/announcements`, handler: ({ ctx, params }) => Aca.listAnnouncements(ctx, id(params.id)) },
  { method: "POST", pattern: `${W}/announcements`, handler: async ({ ctx, params, json }) => Aca.createAnnouncement(ctx, id(params.id), await json(L.announcementSchema)) },
  { method: "DELETE", pattern: `${W}/announcements/:item`, handler: ({ ctx, params }) => Aca.deleteAnnouncement(ctx, id(params.id), id(params.item)) },

  {
    method: "GET", pattern: `${W}/students`,
    handler: ({ ctx, params, query }) => { const q = query(z.object({ q: search, class: idSchema.optional(), cursor: z.string().max(10).optional() })); return Stu.listStudents(ctx, id(params.id), { q: q.q, classId: q.class, cursor: q.cursor }); },
  },
  { method: "POST", pattern: `${W}/students`, handler: async ({ ctx, params, json }) => Stu.createStudents(ctx, id(params.id), [await json(L.studentSchema)]) },
  { method: "POST", pattern: `${W}/students/import`, handler: async ({ ctx, params, json }) => Stu.importStudents(ctx, id(params.id), await json(L.importStudentsSchema)) },
  { method: "POST", pattern: `${W}/students/:student/move`, handler: async ({ ctx, params, json }) => Stu.moveStudent(ctx, id(params.id), id(params.student), await json(L.moveStudentSchema)) },
  { method: "POST", pattern: `${W}/students/:student/status`, handler: async ({ ctx, params, json }) => Stu.setStudentStatus(ctx, id(params.id), id(params.student), (await json(z.object({ action: z.enum(["suspend", "reactivate", "withdraw", "unlink"]) }))).action) },
  { method: "POST", pattern: `${W}/students/:student/code`, handler: ({ ctx, params }) => Stu.issueEnrollmentCode(ctx, id(params.id), id(params.student)) },

  {
    method: "GET", pattern: `${W}/enrollment`,
    handler: ({ ctx, params, query }) => { const q = query(z.object({ class: idSchema.optional(), closed: z.enum(["1"]).optional() })); return Stu.listClaims(ctx, id(params.id), { classId: q.class, closed: !!q.closed }); },
  },
  { method: "POST", pattern: `${W}/enrollment/:claim`, handler: async ({ ctx, params, json }) => Stu.decideClaim(ctx, id(params.id), id(params.claim), await json(L.decideClaimSchema)) },

  { method: "GET", pattern: `${W}/guardians`, handler: ({ ctx, params }) => Gua.listGuardianLinks(ctx, id(params.id)) },
  { method: "POST", pattern: `${W}/guardians`, handler: async ({ ctx, params, json }) => Gua.inviteGuardian(ctx, id(params.id), await json(L.guardianDetailsSchema.and(z.object({ studentId: idSchema })))) },
  { method: "POST", pattern: `${W}/guardians/:link/code`, handler: ({ ctx, params }) => Gua.issueGuardianCode(ctx, id(params.id), id(params.link)) },
  { method: "POST", pattern: `${W}/guardians/:link/decision`, handler: async ({ ctx, params, json }) => Gua.decideGuardian(ctx, id(params.id), id(params.link), await json(L.decideGuardianSchema)) },
  { method: "DELETE", pattern: `${W}/guardians/:link`, handler: ({ ctx, params }) => Gua.revokeGuardian(ctx, id(params.id), id(params.link)) },
];
