/**
 * The institution ecosystem's routes: the old API's institutionRoutes
 * (web/src/server/institutions/routes.ts) at the same paths under /v1, same inputs and answers.
 * Every handler checks access in the service (staffAccess, needPlatform, the person's own rows).
 */
import { Body, Controller, Delete, Get, Inject, Param, Patch, Post, Put, Query, Res, UploadedFiles, UseInterceptors } from "@nestjs/common";
import { FileFieldsInterceptor } from "@nestjs/platform-express";
import type { Response } from "express";
import { memoryStorage } from "multer";
import { z } from "zod";
import { idSchema } from "@ischoolie/shared/schemas";
import * as L from "@ischoolie/shared/institutions";
import { Allow, CurrentCtx, type Ctx } from "../auth/access";
import { invalid } from "../common/api-error";
import { Raw } from "../common/envelope";
import { ZodPipe } from "../common/zod.pipe";
import { Runner } from "../social/scope";
import { STORAGE, type FileStorage } from "../social/storage";
import * as Aca from "./academics";
import * as App from "./applications";
import * as Dir from "./directory";
import { PRIVATE_FILE_MAX, servePrivateFile, type UploadedDoc } from "./files";
import * as Gua from "./guardians";
import { myWorkspaces } from "./me";
import * as Mem from "./members";
import * as Stu from "./students";

const slug = new ZodPipe(z.string().min(1).max(160).regex(/^[a-z0-9-]+$/, "Unknown institution."));
const id = new ZodPipe(idSchema);
const kind = new ZodPipe(z.enum(L.STRUCTURE_KINDS));
const search = z.string().max(120).default("");
const type = z.enum(Object.keys(L.INSTITUTION_TYPES) as [L.InstitutionTypeKey, ...L.InstitutionTypeKey[]]);
const W = "workspace/institutions/:id";

type Files = { file?: Express.Multer.File[] };
/** Multipart: one document and text fields. The size limit with the old wording is in app.ts. */
const docForm = FileFieldsInterceptor([{ name: "file", maxCount: 1 }], { storage: memoryStorage(), limits: { fileSize: PRIVATE_FILE_MAX + 64 * 1024, files: 1, fields: 20, fieldSize: 16 * 1024 } });
const doc = (files: Files | undefined): UploadedDoc | null => {
  const f = files?.file?.[0];
  return f ? { name: Buffer.from(f.originalname, "latin1").toString("utf8"), data: f.buffer } : null;
};

const directoryQ = z.object({ q: search, type: type.optional(), city: search, state: search, program: search, cursor: z.string().max(10).optional() });
const queueQ = z.object({ queue: z.enum(["pending", "review", "info", "approved", "rejected", "disputes"]).default("pending") });
const platformStatusQ = z.object({ status: z.enum(["VERIFIED", "SUSPENDED", "REVOKED"]).optional() });
const statusBody = L.reviewNoteSchema.extend({ action: z.enum(["suspend", "reinstate", "revoke"]) });
const studentsQ = z.object({ q: search, class: idSchema.optional(), cursor: z.string().max(10).optional() });
const enrollmentQ = z.object({ class: idSchema.optional(), closed: z.enum(["1"]).optional() });

@Controller()
export class InstitutionRoutes {
  constructor(
    @Inject(Runner) private readonly r: Runner,
    @Inject(STORAGE) private readonly storage: FileStorage,
  ) {}

  // ------------------------------------------------------------------ public discovery
  @Get("institutions")
  @Allow("guest")
  list(@CurrentCtx() ctx: Ctx, @Query(new ZodPipe(directoryQ)) q: z.output<typeof directoryQ>) {
    return this.r.run(ctx, (s) => Dir.listInstitutions(s, q));
  }

  @Get("institutions/:slug")
  @Allow("guest")
  publicPage(@CurrentCtx() ctx: Ctx, @Param("slug", slug) sl: string) {
    return this.r.run(ctx, (s) => Dir.publicInstitution(s, sl));
  }

  @Post("institutions/:slug/membership-requests")
  requestMembership(@CurrentCtx() ctx: Ctx, @Param("slug", slug) sl: string, @Body(new ZodPipe(L.membershipRequestSchema)) body: z.output<typeof L.membershipRequestSchema>) {
    return this.r.run(ctx, (s) => Mem.requestMembership(s, sl, body));
  }

  @Get("institutions/:slug/enrollment-options")
  enrollmentOptions(@CurrentCtx() ctx: Ctx, @Param("slug", slug) sl: string) {
    return this.r.run(ctx, (s) => Stu.enrollmentOptions(s, sl));
  }

  @Post("institutions/:slug/enrollment-claims")
  createClaim(@CurrentCtx() ctx: Ctx, @Param("slug", slug) sl: string, @Body(new ZodPipe(L.enrollmentClaimSchema)) body: z.output<typeof L.enrollmentClaimSchema>) {
    return this.r.run(ctx, (s) => Stu.createClaim(s, sl, body));
  }

  // ------------------------------------------------------------------ the signed-in person
  @Get("me/workspaces")
  workspaces(@CurrentCtx() ctx: Ctx) {
    return this.r.run(ctx, (s) => myWorkspaces(s));
  }

  @Post("me/memberships/:id")
  respondMembership(@CurrentCtx() ctx: Ctx, @Param("id", id) mid: string, @Body(new ZodPipe(z.object({ action: z.enum(["accept", "decline", "cancel", "leave"]) }))) body: { action: "accept" | "decline" | "cancel" | "leave" }) {
    return this.r.run(ctx, (s) => Mem.respondMembership(s, mid, body.action));
  }

  @Post("me/enrollment-claims/:id")
  updateMyClaim(
    @CurrentCtx() ctx: Ctx,
    @Param("id", id) cid: string,
    @Body(new ZodPipe(z.object({ action: z.enum(["answer", "cancel"]), note: z.string().trim().max(1000).default("") }))) body: { action: "answer" | "cancel"; note: string },
  ) {
    return this.r.run(ctx, (s) => Stu.updateMyClaim(s, cid, body));
  }

  @Get("me/student/:id")
  studentWorkspace(@CurrentCtx() ctx: Ctx, @Param("id", id) iid: string) {
    return this.r.run(ctx, (s) => Stu.studentWorkspace(s, iid));
  }

  @Post("me/student/:id/guardians")
  requestGuardian(@CurrentCtx() ctx: Ctx, @Param("id", id) iid: string, @Body(new ZodPipe(L.guardianDetailsSchema)) body: z.output<typeof L.guardianDetailsSchema>) {
    return this.r.run(ctx, (s) => Gua.requestGuardian(s, iid, body));
  }

  @Post("me/student/:id/guardians/:link")
  studentConsent(@CurrentCtx() ctx: Ctx, @Param("id", id) iid: string, @Param("link", id) link: string, @Body(new ZodPipe(z.object({ consent: z.boolean() }))) body: { consent: boolean }) {
    return this.r.run(ctx, (s) => Gua.studentConsent(s, iid, link, body.consent));
  }

  @Post("me/guardian")
  acceptGuardian(@CurrentCtx() ctx: Ctx, @Body(new ZodPipe(L.acceptGuardianSchema)) body: z.output<typeof L.acceptGuardianSchema>) {
    return this.r.run(ctx, (s) => Gua.acceptGuardian(s, body));
  }

  @Get("me/guardian/:id")
  guardianWorkspace(@CurrentCtx() ctx: Ctx, @Param("id", id) link: string) {
    return this.r.run(ctx, (s) => Gua.guardianWorkspace(s, link));
  }

  @Delete("me/guardian/:id")
  leaveGuardian(@CurrentCtx() ctx: Ctx, @Param("id", id) link: string) {
    return this.r.run(ctx, (s) => Gua.leaveGuardian(s, link));
  }

  @Post("me/guardian/:id/files")
  @UseInterceptors(docForm)
  guardianFile(@CurrentCtx() ctx: Ctx, @Param("id", id) link: string, @UploadedFiles() files?: Files) {
    const f = doc(files);
    if (!f) throw invalid("Choose a file to upload.");
    return this.r.run(ctx, (s) => Gua.addGuardianEvidence(s, this.storage, link, f));
  }

  @Get("private-files/:id")
  @Raw()
  async privateFile(@CurrentCtx() ctx: Ctx, @Param("id", id) fid: string, @Res() res: Response) {
    const out = await this.r.run(ctx, (s) => servePrivateFile(s, this.storage, fid));
    res.status(200).set(out.headers);
    const body = out.file.stream();
    body.on("error", () => res.destroy());
    body.pipe(res);
  }

  // ------------------------------------------------------------------ applications
  @Post("institution-applications")
  createApplication(@CurrentCtx() ctx: Ctx, @Body(new ZodPipe(z.object({ institutionSlug: z.string().min(1).max(160).regex(/^[a-z0-9-]+$/, "Unknown institution.").optional() }))) body: { institutionSlug?: string }) {
    return this.r.run(ctx, (s) => App.createApplication(s, body));
  }

  @Get("institution-applications/:id")
  getApplication(@CurrentCtx() ctx: Ctx, @Param("id", id) aid: string) {
    return this.r.run(ctx, (s) => App.getApplication(s, aid));
  }

  @Patch("institution-applications/:id")
  updateApplication(@CurrentCtx() ctx: Ctx, @Param("id", id) aid: string, @Body(new ZodPipe(L.applicationDraftSchema)) body: z.output<typeof L.applicationDraftSchema>) {
    return this.r.run(ctx, (s) => App.updateApplication(s, aid, body));
  }

  @Post("institution-applications/:id/submit")
  submit(@CurrentCtx() ctx: Ctx, @Param("id", id) aid: string, @Body(new ZodPipe(L.submitSchema)) body: z.output<typeof L.submitSchema>) {
    return this.r.run(ctx, (s) => App.submitApplication(s, aid, body));
  }

  @Post("institution-applications/:id/withdraw")
  withdraw(@CurrentCtx() ctx: Ctx, @Param("id", id) aid: string) {
    return this.r.run(ctx, (s) => App.withdrawApplication(s, aid));
  }

  @Post("institution-applications/:id/files")
  @UseInterceptors(docForm)
  addEvidence(@CurrentCtx() ctx: Ctx, @Param("id", id) aid: string, @UploadedFiles() files?: Files, @Body() body: Record<string, string> = {}) {
    const f = doc(files);
    if (!f) throw invalid("Choose a file to upload.");
    return this.r.run(ctx, (s) => App.addEvidence(s, this.storage, aid, f, String(body.kind ?? "")));
  }

  @Delete("institution-applications/:id/files/:file")
  removeEvidence(@CurrentCtx() ctx: Ctx, @Param("id", id) aid: string, @Param("file", id) fid: string) {
    return this.r.run(ctx, (s) => App.removeEvidence(s, this.storage, aid, fid));
  }

  // ------------------------------------------------------------------ iSchoolie verification center
  @Get("platform/applications")
  queue(@CurrentCtx() ctx: Ctx, @Query(new ZodPipe(queueQ)) q: z.output<typeof queueQ>) {
    return this.r.run(ctx, (s) => App.reviewQueue(s, q.queue));
  }

  @Post("platform/applications/:id/assign")
  assign(@CurrentCtx() ctx: Ctx, @Param("id", id) aid: string) {
    return this.r.run(ctx, (s) => App.assignReview(s, aid));
  }

  @Post("platform/applications/:id/note")
  note(@CurrentCtx() ctx: Ctx, @Param("id", id) aid: string, @Body(new ZodPipe(L.reviewNoteSchema)) body: { note: string }) {
    return this.r.run(ctx, (s) => App.addReviewNote(s, aid, body.note));
  }

  @Post("platform/applications/:id/request-info")
  requestInfo(@CurrentCtx() ctx: Ctx, @Param("id", id) aid: string, @Body(new ZodPipe(L.reviewNoteSchema)) body: { note: string }) {
    return this.r.run(ctx, (s) => App.sendBack(s, aid, "MORE_INFO", body.note));
  }

  @Post("platform/applications/:id/reject")
  reject(@CurrentCtx() ctx: Ctx, @Param("id", id) aid: string, @Body(new ZodPipe(L.reviewNoteSchema)) body: { note: string }) {
    return this.r.run(ctx, (s) => App.sendBack(s, aid, "REJECTED", body.note));
  }

  @Post("platform/applications/:id/approve")
  approve(@CurrentCtx() ctx: Ctx, @Param("id", id) aid: string, @Body(new ZodPipe(L.approveApplicationSchema)) body: z.output<typeof L.approveApplicationSchema>) {
    return this.r.run(ctx, (s) => App.approveApplication(s, aid, body));
  }

  @Get("platform/institutions")
  platformInstitutions(@CurrentCtx() ctx: Ctx, @Query(new ZodPipe(platformStatusQ)) q: z.output<typeof platformStatusQ>) {
    return this.r.run(ctx, (s) => App.platformInstitutions(s, q.status));
  }

  @Post("platform/institutions/:id/status")
  setStatus(@CurrentCtx() ctx: Ctx, @Param("id", id) iid: string, @Body(new ZodPipe(statusBody)) body: z.output<typeof statusBody>) {
    return this.r.run(ctx, (s) => App.setInstitutionStatus(s, iid, body.action, body.note));
  }

  // ------------------------------------------------------------------ institution workspace
  @Get(W)
  workspace(@CurrentCtx() ctx: Ctx, @Param("id", id) iid: string) {
    return this.r.run(ctx, (s) => Mem.workspaceInfo(s, iid));
  }

  @Get(`${W}/overview`)
  overview(@CurrentCtx() ctx: Ctx, @Param("id", id) iid: string) {
    return this.r.run(ctx, (s) => Aca.overview(s, iid));
  }

  @Patch(`${W}/profile`)
  profile(@CurrentCtx() ctx: Ctx, @Param("id", id) iid: string, @Body(new ZodPipe(L.institutionProfileSchema)) body: z.output<typeof L.institutionProfileSchema>) {
    return this.r.run(ctx, (s) => Mem.updateProfile(s, iid, body));
  }

  @Put(`${W}/official-account`)
  linkOfficial(@CurrentCtx() ctx: Ctx, @Param("id", id) iid: string) {
    return this.r.run(ctx, (s) => Mem.setOfficialAccount(s, iid, true));
  }

  @Delete(`${W}/official-account`)
  unlinkOfficial(@CurrentCtx() ctx: Ctx, @Param("id", id) iid: string) {
    return this.r.run(ctx, (s) => Mem.setOfficialAccount(s, iid, false));
  }

  @Get(`${W}/audit`)
  audit(@CurrentCtx() ctx: Ctx, @Param("id", id) iid: string, @Query(new ZodPipe(z.object({ cursor: z.string().datetime().optional() }))) q: { cursor?: string }) {
    return this.r.run(ctx, (s) => Mem.auditLog(s, iid, q.cursor));
  }

  @Get(`${W}/members`)
  members(@CurrentCtx() ctx: Ctx, @Param("id", id) iid: string) {
    return this.r.run(ctx, (s) => Mem.listMembers(s, iid));
  }

  @Post(`${W}/members`)
  invite(@CurrentCtx() ctx: Ctx, @Param("id", id) iid: string, @Body(new ZodPipe(L.inviteMemberSchema)) body: z.output<typeof L.inviteMemberSchema>) {
    return this.r.run(ctx, (s) => Mem.inviteMember(s, iid, body));
  }

  @Post(`${W}/members/:member/review`)
  reviewMember(@CurrentCtx() ctx: Ctx, @Param("id", id) iid: string, @Param("member", id) mid: string, @Body(new ZodPipe(L.reviewMemberSchema)) body: z.output<typeof L.reviewMemberSchema>) {
    return this.r.run(ctx, (s) => Mem.reviewMember(s, iid, mid, body));
  }

  @Put(`${W}/members/:member/roles`)
  roles(@CurrentCtx() ctx: Ctx, @Param("id", id) iid: string, @Param("member", id) mid: string, @Body(new ZodPipe(L.memberRolesSchema)) body: z.output<typeof L.memberRolesSchema>) {
    return this.r.run(ctx, (s) => Mem.setMemberRoles(s, iid, mid, body.roles));
  }

  @Post(`${W}/members/:member/status`)
  memberStatus(@CurrentCtx() ctx: Ctx, @Param("id", id) iid: string, @Param("member", id) mid: string, @Body(new ZodPipe(L.memberStatusSchema)) body: z.output<typeof L.memberStatusSchema>) {
    return this.r.run(ctx, (s) => Mem.setMemberStatus(s, iid, mid, body.action, body.note));
  }

  @Get(`${W}/structure`)
  structure(@CurrentCtx() ctx: Ctx, @Param("id", id) iid: string) {
    return this.r.run(ctx, (s) => Aca.structure(s, iid));
  }

  @Post(`${W}/structure/:kind`)
  addStructure(@CurrentCtx() ctx: Ctx, @Param("id", id) iid: string, @Param("kind", kind) k: L.StructureKind, @Body() body: unknown) {
    return this.r.run(ctx, (s) => Aca.saveStructure(s, iid, k, null, body));
  }

  @Put(`${W}/structure/:kind/:item`)
  saveStructure(@CurrentCtx() ctx: Ctx, @Param("id", id) iid: string, @Param("kind", kind) k: L.StructureKind, @Param("item", id) item: string, @Body() body: unknown) {
    return this.r.run(ctx, (s) => Aca.saveStructure(s, iid, k, item, body));
  }

  @Delete(`${W}/structure/:kind/:item`)
  deleteStructure(@CurrentCtx() ctx: Ctx, @Param("id", id) iid: string, @Param("kind", kind) k: L.StructureKind, @Param("item", id) item: string) {
    return this.r.run(ctx, (s) => Aca.deleteStructure(s, iid, k, item));
  }

  @Get(`${W}/classes`)
  classes(@CurrentCtx() ctx: Ctx, @Param("id", id) iid: string, @Query(new ZodPipe(z.object({ year: idSchema.optional() }))) q: { year?: string }) {
    return this.r.run(ctx, (s) => Aca.listClasses(s, iid, q.year));
  }

  @Post(`${W}/classes`)
  createClass(@CurrentCtx() ctx: Ctx, @Param("id", id) iid: string, @Body(new ZodPipe(L.createClassSchema)) body: z.output<typeof L.createClassSchema>) {
    return this.r.run(ctx, (s) => Aca.createClass(s, iid, body));
  }

  @Get(`${W}/classes/:class`)
  getClass(@CurrentCtx() ctx: Ctx, @Param("id", id) iid: string, @Param("class", id) cid: string) {
    return this.r.run(ctx, (s) => Aca.getClass(s, iid, cid));
  }

  @Patch(`${W}/classes/:class`)
  updateClass(@CurrentCtx() ctx: Ctx, @Param("id", id) iid: string, @Param("class", id) cid: string, @Body(new ZodPipe(L.updateClassSchema)) body: z.output<typeof L.updateClassSchema>) {
    return this.r.run(ctx, (s) => Aca.updateClass(s, iid, cid, body));
  }

  @Post(`${W}/classes/:class/teachers`)
  assignTeacher(@CurrentCtx() ctx: Ctx, @Param("id", id) iid: string, @Param("class", id) cid: string, @Body(new ZodPipe(L.assignTeacherSchema)) body: z.output<typeof L.assignTeacherSchema>) {
    return this.r.run(ctx, (s) => Aca.assignTeacher(s, iid, cid, body));
  }

  @Delete(`${W}/classes/:class/teachers/:item`)
  endAssignment(@CurrentCtx() ctx: Ctx, @Param("id", id) iid: string, @Param("class", id) cid: string, @Param("item", id) item: string) {
    return this.r.run(ctx, (s) => Aca.endAssignment(s, iid, cid, item));
  }

  /** Multipart: the details as text fields, plus an optional file. */
  @Post(`${W}/classes/:class/resources`)
  @UseInterceptors(docForm)
  addResource(@CurrentCtx() ctx: Ctx, @Param("id", id) iid: string, @Param("class", id) cid: string, @UploadedFiles() files?: Files, @Body() body: Record<string, unknown> = {}) {
    const fields = Object.fromEntries(Object.entries(body).filter(([k, v]) => k !== "file" && typeof v === "string" && v !== ""));
    const d = L.resourceSchema.parse(fields);
    const f = doc(files);
    return this.r.run(ctx, (s) => Aca.addResource(s, this.storage, iid, cid, d, f && f.data.length ? f : null));
  }

  @Delete(`${W}/classes/:class/resources/:item`)
  deleteResource(@CurrentCtx() ctx: Ctx, @Param("id", id) iid: string, @Param("class", id) cid: string, @Param("item", id) item: string) {
    return this.r.run(ctx, (s) => Aca.deleteResource(s, this.storage, iid, cid, item));
  }

  @Get(`${W}/announcements`)
  announcements(@CurrentCtx() ctx: Ctx, @Param("id", id) iid: string) {
    return this.r.run(ctx, (s) => Aca.listAnnouncements(s, iid));
  }

  @Post(`${W}/announcements`)
  announce(@CurrentCtx() ctx: Ctx, @Param("id", id) iid: string, @Body(new ZodPipe(L.announcementSchema)) body: z.output<typeof L.announcementSchema>) {
    return this.r.run(ctx, (s) => Aca.createAnnouncement(s, iid, body));
  }

  @Delete(`${W}/announcements/:item`)
  deleteAnnouncement(@CurrentCtx() ctx: Ctx, @Param("id", id) iid: string, @Param("item", id) item: string) {
    return this.r.run(ctx, (s) => Aca.deleteAnnouncement(s, iid, item));
  }

  @Get(`${W}/students`)
  students(@CurrentCtx() ctx: Ctx, @Param("id", id) iid: string, @Query(new ZodPipe(studentsQ)) q: z.output<typeof studentsQ>) {
    return this.r.run(ctx, (s) => Stu.listStudents(s, iid, { q: q.q, classId: q.class, cursor: q.cursor }));
  }

  @Post(`${W}/students`)
  addStudent(@CurrentCtx() ctx: Ctx, @Param("id", id) iid: string, @Body(new ZodPipe(L.studentSchema)) body: z.output<typeof L.studentSchema>) {
    return this.r.run(ctx, (s) => Stu.createStudents(s, iid, [body]));
  }

  @Post(`${W}/students/import`)
  importStudents(@CurrentCtx() ctx: Ctx, @Param("id", id) iid: string, @Body(new ZodPipe(L.importStudentsSchema)) body: z.output<typeof L.importStudentsSchema>) {
    return this.r.run(ctx, (s) => Stu.importStudents(s, iid, body));
  }

  @Post(`${W}/students/:student/move`)
  move(@CurrentCtx() ctx: Ctx, @Param("id", id) iid: string, @Param("student", id) sid: string, @Body(new ZodPipe(L.moveStudentSchema)) body: z.output<typeof L.moveStudentSchema>) {
    return this.r.run(ctx, (s) => Stu.moveStudent(s, iid, sid, body));
  }

  @Post(`${W}/students/:student/status`)
  studentStatus(
    @CurrentCtx() ctx: Ctx,
    @Param("id", id) iid: string,
    @Param("student", id) sid: string,
    @Body(new ZodPipe(z.object({ action: z.enum(["suspend", "reactivate", "withdraw", "unlink"]) }))) body: { action: "suspend" | "reactivate" | "withdraw" | "unlink" },
  ) {
    return this.r.run(ctx, (s) => Stu.setStudentStatus(s, iid, sid, body.action));
  }

  @Post(`${W}/students/:student/code`)
  studentCode(@CurrentCtx() ctx: Ctx, @Param("id", id) iid: string, @Param("student", id) sid: string) {
    return this.r.run(ctx, (s) => Stu.issueEnrollmentCode(s, iid, sid));
  }

  @Get(`${W}/enrollment`)
  claims(@CurrentCtx() ctx: Ctx, @Param("id", id) iid: string, @Query(new ZodPipe(enrollmentQ)) q: z.output<typeof enrollmentQ>) {
    return this.r.run(ctx, (s) => Stu.listClaims(s, iid, { classId: q.class, closed: !!q.closed }));
  }

  @Post(`${W}/enrollment/:claim`)
  decideClaim(@CurrentCtx() ctx: Ctx, @Param("id", id) iid: string, @Param("claim", id) cid: string, @Body(new ZodPipe(L.decideClaimSchema)) body: z.output<typeof L.decideClaimSchema>) {
    return this.r.run(ctx, (s) => Stu.decideClaim(s, iid, cid, body));
  }

  @Get(`${W}/guardians`)
  guardians(@CurrentCtx() ctx: Ctx, @Param("id", id) iid: string) {
    return this.r.run(ctx, (s) => Gua.listGuardianLinks(s, iid));
  }

  @Post(`${W}/guardians`)
  inviteGuardian(@CurrentCtx() ctx: Ctx, @Param("id", id) iid: string, @Body(new ZodPipe(L.guardianDetailsSchema.and(z.object({ studentId: idSchema })))) body: z.output<typeof L.guardianDetailsSchema> & { studentId: string }) {
    return this.r.run(ctx, (s) => Gua.inviteGuardian(s, iid, body));
  }

  @Post(`${W}/guardians/:link/code`)
  guardianCode(@CurrentCtx() ctx: Ctx, @Param("id", id) iid: string, @Param("link", id) link: string) {
    return this.r.run(ctx, (s) => Gua.issueGuardianCode(s, iid, link));
  }

  @Post(`${W}/guardians/:link/decision`)
  decideGuardian(@CurrentCtx() ctx: Ctx, @Param("id", id) iid: string, @Param("link", id) link: string, @Body(new ZodPipe(L.decideGuardianSchema)) body: z.output<typeof L.decideGuardianSchema>) {
    return this.r.run(ctx, (s) => Gua.decideGuardian(s, iid, link, body));
  }

  @Delete(`${W}/guardians/:link`)
  revokeGuardian(@CurrentCtx() ctx: Ctx, @Param("id", id) iid: string, @Param("link", id) link: string) {
    return this.r.run(ctx, (s) => Gua.revokeGuardian(s, iid, link));
  }
}
