/**
 * Institution applications and iSchoolie's verification decisions.
 *
 * Draft → Submitted → Under review → Approved / Rejected, with "More information required" and
 * resubmission in between. An Institution (and so a workspace, an owner and a badge) is created
 * only by `approve`, in one transaction. Taking over an institution that already exists is a
 * separate ownership claim with its own review.
 */
import { prisma, type Db } from "../database/db";
import type { RequestContext } from "../auth/context";
import { AppError, forbidden, invalid, notFound } from "../api/errors";
import { rateLimit } from "../api/ratelimit";
import { mediaUrl } from "../services/graph";
import { APPLICATION_REQUIRED, EVIDENCE_KINDS } from "@/lib/institutions";
import type { applicationDraftSchema, approveApplicationSchema } from "@/lib/institutions";
import type { z } from "zod";
import { changed, namesOf, needPlatform, platformRole, platformStaff, record } from "./access";
import { deletePrivateFile, savePrivateFile } from "./files";

const EDITABLE = ["DRAFT", "MORE_INFO", "REJECTED"] as const;
const CLOSED = ["APPROVED", "WITHDRAWN"] as const;
const RESERVED_SLUGS = new Set(["register", "verification", "applications"]);

async function event(db: Db, ctx: RequestContext, e: { applicationId?: string; institutionId?: string; action: string; note?: string; internal?: boolean }) {
  await db.verificationEvent.create({ data: { workspaceId: ctx.workspace.id, actorId: ctx.actor.id, ...e } });
}

async function mine(ctx: RequestContext, id: string) {
  const a = await prisma.institutionApplication.findFirst({ where: { workspaceId: ctx.workspace.id, id, applicantId: ctx.actor.id } });
  if (!a) throw notFound("That application");
  return a;
}
async function editable(ctx: RequestContext, id: string) {
  const a = await mine(ctx, id);
  if (!EDITABLE.includes(a.status as never)) throw invalid("This application is being reviewed and can’t be changed right now.");
  return a;
}

/** Institution images must be the applicant's or manager's own uploads made for that purpose. */
export async function assertOwnImage(ctx: RequestContext, ids: (string | null | undefined)[]) {
  for (const id of ids) {
    if (!id) continue;
    const m = await prisma.mediaAsset.findFirst({ where: { workspaceId: ctx.workspace.id, id, ownerId: ctx.actor.id, scope: "INSTITUTION" }, select: { id: true } });
    if (!m) throw invalid("Upload the image again.");
  }
}

// ------------------------------------------------------------------ applicant

export async function createApplication(ctx: RequestContext, input: { institutionSlug?: string }) {
  await rateLimit(`inst-apply:${ctx.actor.id}`, 10, 86400, "You’ve started several applications today. Try again tomorrow.");
  let claim: { id: string; name: string } | null = null;
  if (input.institutionSlug) {
    claim = await prisma.institution.findFirst({ where: { workspaceId: ctx.workspace.id, slug: input.institutionSlug, status: { not: "REVOKED" } }, select: { id: true, name: true } });
    if (!claim) throw notFound("That institution");
  }
  const draft = await prisma.institutionApplication.findFirst({ where: { workspaceId: ctx.workspace.id, applicantId: ctx.actor.id, status: "DRAFT", institutionId: claim?.id ?? null } });
  if (draft) return { id: draft.id };
  const a = await prisma.institutionApplication.create({
    data: { workspaceId: ctx.workspace.id, applicantId: ctx.actor.id, ...(claim ? { kind: "OWNERSHIP_CLAIM", institutionId: claim.id, name: claim.name } : {}) },
  });
  return { id: a.id };
}

export async function updateApplication(ctx: RequestContext, id: string, data: z.infer<typeof applicationDraftSchema>) {
  const a = await editable(ctx, id);
  if (data.logoMediaId && data.logoMediaId !== a.logoMediaId) await assertOwnImage(ctx, [data.logoMediaId]);
  changed(await prisma.institutionApplication.updateMany({ where: { id, status: a.status }, data }));
  return getApplication(ctx, id);
}

export async function addEvidence(ctx: RequestContext, id: string, file: File, kind: string) {
  await editable(ctx, id);
  if (!(kind in EVIDENCE_KINDS)) throw invalid("Choose what this document shows.");
  if ((await prisma.privateFile.count({ where: { workspaceId: ctx.workspace.id, applicationId: id } })) >= 10) throw invalid("You can attach up to 10 documents.");
  await savePrivateFile(ctx, file, { applicationId: id }, kind);
  return getApplication(ctx, id);
}

export async function removeEvidence(ctx: RequestContext, id: string, fileId: string) {
  await editable(ctx, id);
  const f = await prisma.privateFile.findFirst({ where: { workspaceId: ctx.workspace.id, id: fileId, applicationId: id } });
  if (!f) throw notFound("That document");
  await deletePrivateFile(f);
  return getApplication(ctx, id);
}

const host = (url: string) => (URL.canParse(url) ? new URL(url).hostname.replace(/^www\./, "") : "");

async function duplicates(ws: string, a: { id: string; name: string; legalName: string; website: string; kind: string }) {
  if (a.kind === "OWNERSHIP_CLAIM") return { institutions: [], applications: [] };
  const names = [a.name.toLowerCase(), a.legalName.toLowerCase()].filter(Boolean);
  const site = host(a.website);
  const [institutions, applications] = await Promise.all([
    prisma.institution.findMany({
      where: { workspaceId: ws, status: { not: "REVOKED" }, OR: [{ nameLower: { in: names } }, { legalName: { in: [a.name, a.legalName].filter(Boolean), mode: "insensitive" } }, ...(site ? [{ website: { contains: site, mode: "insensitive" as const } }] : [])] },
      select: { slug: true, name: true, city: true, website: true },
      take: 5,
    }),
    prisma.institutionApplication.findMany({
      where: { workspaceId: ws, id: { not: a.id }, status: { in: ["SUBMITTED", "UNDER_REVIEW", "MORE_INFO"] }, name: { equals: a.name, mode: "insensitive" } },
      select: { id: true, name: true, city: true },
      take: 5,
    }),
  ]);
  return { institutions, applications };
}

export async function submitApplication(ctx: RequestContext, id: string, input: { notDuplicate: boolean }) {
  const a = await editable(ctx, id);
  const missing = Object.entries(APPLICATION_REQUIRED).filter(([k]) => !String(a[k as keyof typeof APPLICATION_REQUIRED]).trim()).map(([, label]) => label);
  if (missing.length) throw invalid(`Fill in: ${missing.join(", ")}.`, { missing });
  if (!(await prisma.privateFile.count({ where: { workspaceId: ctx.workspace.id, applicationId: id } }))) throw invalid("Attach at least one verification document.");
  const same = (await duplicates(ctx.workspace.id, a)).institutions;
  if (same.length && !input.notDuplicate) throw new AppError("CONFLICT", "An institution like this is already on iSchoolie. Request ownership of it, or confirm yours is different.", { institutions: same });
  await prisma.$transaction(async (tx) => {
    const now = new Date();
    changed(await tx.institutionApplication.updateMany({ where: { id, status: a.status }, data: { status: "SUBMITTED", submittedAt: now, acknowledgedAt: now, reviewerId: null } }));
    await event(tx, ctx, { applicationId: id, action: a.status === "DRAFT" ? "submitted" : "resubmitted" });
    const reviewers = (await platformStaff(tx, ctx.workspace.id)).filter((u) => u !== a.applicantId);
    await record(tx, ctx, {
      action: "application.submit", target: ["application", id], summary: `Submitted the application for ${a.name}`,
      notify: [
        { userId: a.applicantId, text: `Your application for ${a.name} was submitted. iSchoolie will review it.`, href: `/institutions/applications/${id}` },
        ...reviewers.map((userId) => ({ userId, text: `New institution application: ${a.name}`, href: `/admin/institutions/${id}` })),
      ],
    });
  });
  return getApplication(ctx, id);
}

export async function withdrawApplication(ctx: RequestContext, id: string) {
  const a = await mine(ctx, id);
  await prisma.$transaction(async (tx) => {
    changed(await tx.institutionApplication.updateMany({ where: { id, status: { notIn: [...CLOSED] } }, data: { status: "WITHDRAWN" } }), "This application is already closed.");
    await event(tx, ctx, { applicationId: id, action: "withdrawn" });
    await record(tx, ctx, { action: "application.withdraw", target: ["application", id], summary: `Withdrew the application for ${a.name}` });
  });
  return getApplication(ctx, id);
}

/** The applicant's own view, or a platform reviewer's (with internal notes and duplicate checks). */
export async function getApplication(ctx: RequestContext, id: string) {
  const a = await prisma.institutionApplication.findFirst({
    where: { workspaceId: ctx.workspace.id, id },
    include: { applicant: { select: { displayName: true, handle: true } }, institution: { select: { id: true, slug: true, name: true, status: true } }, files: { orderBy: { createdAt: "asc" } }, events: { orderBy: { createdAt: "asc" } } },
  });
  const reviewer = a && a.applicantId !== ctx.actor.id ? await platformRole(ctx) : null;
  if (!a || (a.applicantId !== ctx.actor.id && !reviewer)) throw notFound("That application");
  if (reviewer && a.status === "DRAFT") throw notFound("That application");
  const names = reviewer ? await namesOf(ctx.workspace.id, [a.reviewerId, ...a.events.map((e) => e.actorId)]) : null;
  const { files, events, logoMediaId, reviewerId, institution, ...fields } = a;
  return {
    ...fields,
    logoMediaId,
    logoUrl: mediaUrl(logoMediaId),
    institution: institution && (a.kind === "OWNERSHIP_CLAIM" || a.status === "APPROVED") ? institution : null,
    files: files.map((f) => ({ id: f.id, name: f.name, kind: f.kind, bytes: f.bytes })),
    events: events.filter((e) => reviewer || !e.internal).map((e) => ({ action: e.action, note: e.note, internal: e.internal, createdAt: e.createdAt.toISOString(), by: names ? (names.get(e.actorId) ?? null) : e.actorId === a.applicantId ? "You" : "iSchoolie" })),
    editable: !reviewer && EDITABLE.includes(a.status as never),
    review: reviewer ? { role: reviewer, assignedToMe: reviewerId === ctx.actor.id, reviewer: reviewerId ? (names!.get(reviewerId) ?? null) : null, duplicates: await duplicates(ctx.workspace.id, a) } : null,
  };
}

// ------------------------------------------------------------------ platform review

const QUEUES = {
  pending: ["SUBMITTED"],
  review: ["UNDER_REVIEW"],
  info: ["MORE_INFO"],
  approved: ["APPROVED"],
  rejected: ["REJECTED"],
} as const;
export type Queue = keyof typeof QUEUES | "disputes";

export async function reviewQueue(ctx: RequestContext, queue: Queue) {
  await needPlatform(ctx);
  const ws = ctx.workspace.id;
  const where = queue === "disputes" ? { kind: "OWNERSHIP_CLAIM" as const, status: { in: ["SUBMITTED", "UNDER_REVIEW", "MORE_INFO"] as ("SUBMITTED" | "UNDER_REVIEW" | "MORE_INFO")[] } } : { status: { in: [...QUEUES[queue]] } };
  const [rows, counts, disputes] = await Promise.all([
    prisma.institutionApplication.findMany({ where: { workspaceId: ws, ...where }, orderBy: { submittedAt: "asc" }, take: 100, include: { applicant: { select: { displayName: true, handle: true } } } }),
    prisma.institutionApplication.groupBy({ by: ["status"], where: { workspaceId: ws }, _count: true }),
    prisma.institutionApplication.count({ where: { workspaceId: ws, kind: "OWNERSHIP_CLAIM", status: { in: ["SUBMITTED", "UNDER_REVIEW", "MORE_INFO"] } } }),
  ]);
  const n = (s: string) => counts.find((c) => c.status === s)?._count ?? 0;
  return {
    items: rows.map((a) => ({ id: a.id, kind: a.kind, status: a.status, name: a.name, type: a.type, city: a.city, state: a.state, applicant: a.applicant.displayName, submittedAt: a.submittedAt?.toISOString() ?? null })),
    counts: { pending: n("SUBMITTED"), review: n("UNDER_REVIEW"), info: n("MORE_INFO"), approved: n("APPROVED"), rejected: n("REJECTED"), disputes },
  };
}

async function reviewable(ctx: RequestContext, id: string) {
  await needPlatform(ctx);
  const a = await prisma.institutionApplication.findFirst({ where: { workspaceId: ctx.workspace.id, id, status: { not: "DRAFT" } } });
  if (!a) throw notFound("That application");
  if (a.applicantId === ctx.actor.id) throw forbidden("You can’t review your own application.");
  return a;
}

/** Takes the application for review (or takes it over from another reviewer). */
export async function assignReview(ctx: RequestContext, id: string) {
  const a = await reviewable(ctx, id);
  await prisma.$transaction(async (tx) => {
    changed(await tx.institutionApplication.updateMany({ where: { id, status: { in: ["SUBMITTED", "UNDER_REVIEW"] } }, data: { status: "UNDER_REVIEW", reviewerId: ctx.actor.id } }), "This application isn’t waiting for review.");
    await event(tx, ctx, { applicationId: id, action: "review started", internal: a.status === "UNDER_REVIEW" });
    await record(tx, ctx, {
      action: "application.assign", target: ["application", id], summary: `Took the review of ${a.name}`,
      notify: a.status === "SUBMITTED" ? [{ userId: a.applicantId, text: `iSchoolie started reviewing your application for ${a.name}.`, href: `/institutions/applications/${id}` }] : [],
    });
  });
  return getApplication(ctx, id);
}

export async function addReviewNote(ctx: RequestContext, id: string, note: string) {
  await reviewable(ctx, id);
  await event(prisma, ctx, { applicationId: id, action: "note", note, internal: true });
  return getApplication(ctx, id);
}

/** Ask for more information, or reject. Only the assigned reviewer decides. */
export async function sendBack(ctx: RequestContext, id: string, status: "MORE_INFO" | "REJECTED", note: string) {
  const a = await reviewable(ctx, id);
  await prisma.$transaction(async (tx) => {
    changed(await tx.institutionApplication.updateMany({ where: { id, status: "UNDER_REVIEW", reviewerId: ctx.actor.id }, data: { status, reviewMessage: note, ...(status === "REJECTED" ? { decidedAt: new Date() } : {}) } }), "Start the review before deciding.");
    await event(tx, ctx, { applicationId: id, action: status === "REJECTED" ? "rejected" : "more information requested", note });
    await record(tx, ctx, {
      action: status === "REJECTED" ? "application.reject" : "application.request_info", target: ["application", id],
      summary: status === "REJECTED" ? `Rejected the application for ${a.name}` : `Asked for more information about ${a.name}`,
      notify: [{ userId: a.applicantId, text: status === "REJECTED" ? `Your application for ${a.name} wasn’t approved. See why and what you can do.` : `iSchoolie needs more information about ${a.name}.`, href: `/institutions/applications/${id}` }],
    });
  });
  return getApplication(ctx, id);
}

async function uniqueSlug(db: Db, ws: string, name: string, city: string) {
  const slugify = (s: string) => s.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60);
  const base = slugify(name) || "institution";
  for (const slug of [base, `${base}-${slugify(city)}`, `${base}-${crypto.randomUUID().slice(0, 6)}`]) {
    if (RESERVED_SLUGS.has(slug)) continue;
    if (!(await db.institution.findUnique({ where: { workspaceId_slug: { workspaceId: ws, slug } }, select: { id: true } }))) return slug;
  }
  return `${base}-${crypto.randomUUID()}`;
}

export async function approveApplication(ctx: RequestContext, id: string, input: z.infer<typeof approveApplicationSchema>) {
  const before = await reviewable(ctx, id);
  const ws = ctx.workspace.id;
  await prisma.$transaction(async (tx) => {
    changed(await tx.institutionApplication.updateMany({ where: { id, status: "UNDER_REVIEW", reviewerId: ctx.actor.id }, data: { status: "APPROVED", reviewMessage: "", decidedAt: new Date() } }), "Start the review before deciding.");
    const a = await tx.institutionApplication.findUniqueOrThrow({ where: { id } });
    let inst: { id: string; name: string };
    if (a.kind === "OWNERSHIP_CLAIM") {
      const found = await tx.institution.findFirst({ where: { workspaceId: ws, id: a.institutionId!, status: { not: "REVOKED" } } });
      if (!found) throw invalid("That institution is no longer active.");
      inst = found;
      if (input.replaceOwners) await tx.institutionRoleGrant.deleteMany({ where: { institutionId: inst.id, role: "OWNER" } });
    } else {
      inst = await tx.institution.create({
        data: {
          workspaceId: ws, slug: await uniqueSlug(tx, ws, a.name, a.city), type: a.type, legalName: a.legalName, name: a.name, nameLower: a.name.toLowerCase(),
          description: a.description, website: a.website, city: a.city, state: a.state, country: a.country, logoMediaId: a.logoMediaId,
        },
      });
      await tx.institutionApplication.update({ where: { id }, data: { institutionId: inst.id } });
    }
    const active = { status: "ACTIVE" as const, title: a.repPosition, startedAt: new Date(), endedAt: null, expiresAt: null, reviewedById: ctx.actor.id };
    const m = await tx.institutionMembership.upsert({
      where: { institutionId_userId: { institutionId: inst.id, userId: a.applicantId } },
      create: { workspaceId: ws, institutionId: inst.id, userId: a.applicantId, professionalName: a.repName, ...active },
      update: active,
    });
    await tx.institutionRoleGrant.upsert({
      where: { membershipId_role: { membershipId: m.id, role: "OWNER" } },
      create: { workspaceId: ws, institutionId: inst.id, membershipId: m.id, role: "OWNER", grantedById: ctx.actor.id },
      update: {},
    });
    await event(tx, ctx, { applicationId: id, institutionId: inst.id, action: "approved", note: input.note, internal: true });
    await record(tx, ctx, {
      institutionId: inst.id, action: a.kind === "NEW" ? "institution.verify" : "institution.transfer_ownership", target: ["institution", inst.id],
      summary: a.kind === "NEW" ? `iSchoolie verified ${inst.name}` : `iSchoolie approved an ownership claim for ${inst.name}`,
      notify: [{ userId: a.applicantId, text: `${before.name} is verified. Your institution workspace is ready.`, href: `/workspace/institution/${inst.id}` }],
    });
  });
  return getApplication(ctx, id);
}

export async function platformInstitutions(ctx: RequestContext, status?: "VERIFIED" | "SUSPENDED" | "REVOKED") {
  await needPlatform(ctx);
  const rows = await prisma.institution.findMany({ where: { workspaceId: ctx.workspace.id, ...(status ? { status } : {}) }, orderBy: { nameLower: "asc" }, take: 200, include: { verificationEvents: { orderBy: { createdAt: "desc" }, take: 1 } } });
  return rows.map((i) => ({ id: i.id, slug: i.slug, name: i.name, type: i.type, city: i.city, status: i.status, verifiedAt: i.verifiedAt.toISOString(), lastNote: i.verificationEvents[0]?.note ?? "" }));
}

/** Suspend, reinstate or revoke. Badges, search and access follow at once: they read this status. */
export async function setInstitutionStatus(ctx: RequestContext, id: string, action: "suspend" | "reinstate" | "revoke", note: string) {
  await needPlatform(ctx, action === "revoke");
  const inst = await prisma.institution.findFirst({ where: { workspaceId: ctx.workspace.id, id } });
  if (!inst) throw notFound("That institution");
  const own = await prisma.institutionMembership.findFirst({ where: { institutionId: id, userId: ctx.actor.id, status: "ACTIVE" }, select: { id: true } });
  if (own) throw forbidden("You can’t decide on an institution you belong to.");
  const [from, to, done] = {
    suspend: [["VERIFIED"], "SUSPENDED", "suspended"],
    reinstate: [["SUSPENDED"], "VERIFIED", "reinstated"],
    revoke: [["VERIFIED", "SUSPENDED"], "REVOKED", "revoked"],
  }[action] as [("VERIFIED" | "SUSPENDED")[], "VERIFIED" | "SUSPENDED" | "REVOKED", string];
  await prisma.$transaction(async (tx) => {
    changed(await tx.institution.updateMany({ where: { id, status: { in: from } }, data: { status: to } }), "That isn’t possible from the institution’s current status.");
    await event(tx, ctx, { institutionId: id, action: done, note });
    const staff = await tx.institutionMembership.findMany({ where: { institutionId: id, status: "ACTIVE" }, select: { userId: true } });
    await record(tx, ctx, {
      institutionId: id, action: `institution.${action}`, target: ["institution", id], summary: `iSchoolie ${done} ${inst.name}: ${note}`,
      notify: staff.map((m) => ({ userId: m.userId, text: `iSchoolie ${done} the verification of ${inst.name}.`, href: to === "REVOKED" ? "/workspace" : `/workspace/institution/${id}` })),
    });
  });
  return { status: to };
}
