/**
 * Institution applications and iSchoolie's verification decisions. Ported from
 * web/src/server/institutions/applications.ts.
 *
 * Draft → Submitted → Under review → Approved / Rejected, with "More information required" and
 * resubmission in between. An Institution (and so a workspace, an owner and a badge) is created
 * only by `approve`. Taking over an institution that already exists is a separate ownership claim
 * with its own review.
 */
import type { z } from "zod";
import { and, asc, count, desc, eq, inArray, ne, notInArray, sql } from "drizzle-orm";
import * as t from "../db/schema";
import type { Tx } from "../db/tx";
import type { Ctx } from "../auth/access";
import { ApiError, forbidden, invalid, notFound } from "../common/api-error";
import { mediaUrl } from "../social/graph";
import { rid } from "../social/posts";
import type { FileStorage } from "../social/storage";
import type { Scope } from "../social/scope";
import { APPLICATION_REQUIRED, EVIDENCE_KINDS } from "@ischoolie/shared/institutions";
import type { applicationDraftSchema, approveApplicationSchema } from "@ischoolie/shared/institutions";
import { changed, namesOf, needPlatform, platformRole, platformStaff, record } from "./access";
import { deletePrivateFile, savePrivateFile, type UploadedDoc } from "./files";
import { assertOwnImage } from "./members";

const EDITABLE = ["DRAFT", "MORE_INFO", "REJECTED"] as const;
const CLOSED = ["APPROVED", "WITHDRAWN"] as const;
const RESERVED_SLUGS = new Set(["register", "verification", "applications"]);
type AppStatus = (typeof t.institutionApplication.$inferSelect)["status"];

async function event(db: Tx, ctx: Ctx, e: { applicationId?: string; institutionId?: string; action: string; note?: string; internal?: boolean }) {
  await db.insert(t.verificationEvent).values({ id: rid(), workspaceId: ctx.workspace.id, actorId: ctx.actor.id, ...e });
}

async function mine(s: Scope, id: string) {
  const [a] = await s.tx
    .select()
    .from(t.institutionApplication)
    .where(and(eq(t.institutionApplication.workspaceId, s.ctx.workspace.id), eq(t.institutionApplication.id, id), eq(t.institutionApplication.applicantId, s.ctx.actor.id)))
    .limit(1);
  if (!a) throw notFound("That application");
  return a;
}
async function editable(s: Scope, id: string) {
  const a = await mine(s, id);
  if (!EDITABLE.includes(a.status as never)) throw invalid("This application is being reviewed and can’t be changed right now.");
  return a;
}

const appFrom = (s: Scope, id: string, from: AppStatus | AppStatus[], data: Partial<typeof t.institutionApplication.$inferInsert>, extra?: ReturnType<typeof eq>) =>
  s.tx
    .update(t.institutionApplication)
    .set({ ...data, updatedAt: new Date() })
    .where(and(eq(t.institutionApplication.id, id), Array.isArray(from) ? inArray(t.institutionApplication.status, from) : eq(t.institutionApplication.status, from), extra));

// ------------------------------------------------------------------ applicant

export async function createApplication(s: Scope, input: { institutionSlug?: string }) {
  await s.limit(`inst-apply:${s.ctx.actor.id}`, 10, 86400, "You’ve started several applications today. Try again tomorrow.");
  let claim: { id: string; name: string } | null = null;
  if (input.institutionSlug) {
    claim =
      (
        await s.tx
          .select({ id: t.institution.id, name: t.institution.name })
          .from(t.institution)
          .where(and(eq(t.institution.workspaceId, s.ctx.workspace.id), eq(t.institution.slug, input.institutionSlug), ne(t.institution.status, "REVOKED")))
          .limit(1)
      )[0] ?? null;
    if (!claim) throw notFound("That institution");
  }
  const [draft] = await s.tx
    .select({ id: t.institutionApplication.id })
    .from(t.institutionApplication)
    .where(
      and(
        eq(t.institutionApplication.workspaceId, s.ctx.workspace.id),
        eq(t.institutionApplication.applicantId, s.ctx.actor.id),
        eq(t.institutionApplication.status, "DRAFT"),
        claim ? eq(t.institutionApplication.institutionId, claim.id) : sql`${t.institutionApplication.institutionId} IS NULL`,
      ),
    )
    .limit(1);
  if (draft) return { id: draft.id };
  const id = rid();
  await s.tx.insert(t.institutionApplication).values({
    id,
    workspaceId: s.ctx.workspace.id,
    applicantId: s.ctx.actor.id,
    updatedAt: new Date(),
    ...(claim ? { kind: "OWNERSHIP_CLAIM" as const, institutionId: claim.id, name: claim.name } : {}),
  });
  return { id };
}

export async function updateApplication(s: Scope, id: string, data: z.infer<typeof applicationDraftSchema>) {
  const a = await editable(s, id);
  if (data.logoMediaId && data.logoMediaId !== a.logoMediaId) await assertOwnImage(s, [data.logoMediaId]);
  changed(await appFrom(s, id, a.status, data));
  return getApplication(s, id);
}

export async function addEvidence(s: Scope, storage: FileStorage, id: string, file: UploadedDoc, kind: string) {
  await editable(s, id);
  if (!(kind in EVIDENCE_KINDS)) throw invalid("Choose what this document shows.");
  const [{ n }] = (await s.tx.select({ n: count() }).from(t.privateFile).where(and(eq(t.privateFile.workspaceId, s.ctx.workspace.id), eq(t.privateFile.applicationId, id)))) as [{ n: number }];
  if (Number(n) >= 10) throw invalid("You can attach up to 10 documents.");
  await savePrivateFile(s, storage, file, { applicationId: id }, kind);
  return getApplication(s, id);
}

export async function removeEvidence(s: Scope, storage: FileStorage, id: string, fileId: string) {
  await editable(s, id);
  const [f] = await s.tx.select().from(t.privateFile).where(and(eq(t.privateFile.workspaceId, s.ctx.workspace.id), eq(t.privateFile.id, fileId), eq(t.privateFile.applicationId, id))).limit(1);
  if (!f) throw notFound("That document");
  await deletePrivateFile(s, storage, f);
  return getApplication(s, id);
}

const host = (url: string) => (URL.canParse(url) ? new URL(url).hostname.replace(/^www\./, "") : "");

/** Possible duplicates: through rls.similar_institutions (applicants can't see suspended institutions directly). */
async function duplicates(s: Scope, a: { id: string; name: string; legalName: string; website: string; kind: string }) {
  if (a.kind === "OWNERSHIP_CLAIM") return { institutions: [], applications: [] };
  const names = [a.name, a.legalName].filter(Boolean);
  const site = host(a.website);
  const institutions = (
    await s.tx.execute(sql`SELECT * FROM rls.similar_institutions(ARRAY[${sql.join(names.length ? names.map((x) => sql`${x}`) : [sql`NULL`], sql`, `)}]::text[], ${site})`)
  ).rows as { slug: string; name: string; city: string; website: string }[];
  const applications = await s.tx
    .select({ id: t.institutionApplication.id, name: t.institutionApplication.name, city: t.institutionApplication.city })
    .from(t.institutionApplication)
    .where(
      and(
        eq(t.institutionApplication.workspaceId, s.ctx.workspace.id),
        ne(t.institutionApplication.id, a.id),
        inArray(t.institutionApplication.status, ["SUBMITTED", "UNDER_REVIEW", "MORE_INFO"]),
        sql`lower(${t.institutionApplication.name}) = lower(${a.name})`,
      ),
    )
    .limit(5);
  return { institutions, applications };
}

export async function submitApplication(s: Scope, id: string, input: { notDuplicate: boolean }) {
  const a = await editable(s, id);
  const missing = Object.entries(APPLICATION_REQUIRED)
    .filter(([k]) => !String(a[k as keyof typeof APPLICATION_REQUIRED]).trim())
    .map(([, label]) => label);
  if (missing.length) throw invalid(`Fill in: ${missing.join(", ")}.`, { missing });
  const [{ n }] = (await s.tx.select({ n: count() }).from(t.privateFile).where(and(eq(t.privateFile.workspaceId, s.ctx.workspace.id), eq(t.privateFile.applicationId, id)))) as [{ n: number }];
  if (!Number(n)) throw invalid("Attach at least one verification document.");
  const same = (await duplicates(s, a)).institutions;
  if (same.length && !input.notDuplicate) throw new ApiError("CONFLICT", "An institution like this is already on iSchoolie. Request ownership of it, or confirm yours is different.", { institutions: same });
  const now = new Date();
  changed(await appFrom(s, id, a.status, { status: "SUBMITTED", submittedAt: now, acknowledgedAt: now, reviewerId: null }));
  await event(s.tx, s.ctx, { applicationId: id, action: a.status === "DRAFT" ? "submitted" : "resubmitted" });
  const reviewers = (await platformStaff(s.tx)).filter((u) => u !== a.applicantId);
  await record(s.tx, s.ctx, {
    action: "application.submit",
    target: ["application", id],
    summary: `Submitted the application for ${a.name}`,
    notify: [
      { userId: a.applicantId, text: `Your application for ${a.name} was submitted. iSchoolie will review it.`, href: `/institutions/applications/${id}` },
      ...reviewers.map((userId) => ({ userId, text: `New institution application: ${a.name}`, href: `/admin/institutions/${id}` })),
    ],
  });
  return getApplication(s, id);
}

export async function withdrawApplication(s: Scope, id: string) {
  const a = await mine(s, id);
  changed(
    await s.tx
      .update(t.institutionApplication)
      .set({ status: "WITHDRAWN", updatedAt: new Date() })
      .where(and(eq(t.institutionApplication.id, id), notInArray(t.institutionApplication.status, [...CLOSED]))),
    "This application is already closed.",
  );
  await event(s.tx, s.ctx, { applicationId: id, action: "withdrawn" });
  await record(s.tx, s.ctx, { action: "application.withdraw", target: ["application", id], summary: `Withdrew the application for ${a.name}` });
  return getApplication(s, id);
}

/** The applicant's own view, or a platform reviewer's (with internal notes and duplicate checks). */
export async function getApplication(s: Scope, id: string) {
  const a = await s.tx.query.institutionApplication.findFirst({
    where: and(eq(t.institutionApplication.workspaceId, s.ctx.workspace.id), eq(t.institutionApplication.id, id)),
    with: {
      applicant: { columns: { displayName: true, handle: true } },
      institution: { columns: { id: true, slug: true, name: true, status: true } },
      files: { orderBy: [asc(t.privateFile.createdAt)] },
      events: { orderBy: [asc(t.verificationEvent.createdAt)] },
    },
  });
  const reviewer = a && a.applicantId !== s.ctx.actor.id ? await platformRole(s) : null;
  if (!a || (a.applicantId !== s.ctx.actor.id && !reviewer)) throw notFound("That application");
  if (reviewer && a.status === "DRAFT") throw notFound("That application");
  const names = reviewer ? await namesOf(s, [a.reviewerId, ...a.events.map((e) => e.actorId)]) : null;
  const { files, events, logoMediaId, reviewerId, institution, ...fields } = a;
  return {
    ...fields,
    acknowledgedAt: fields.acknowledgedAt?.toISOString() ?? null,
    submittedAt: fields.submittedAt?.toISOString() ?? null,
    decidedAt: fields.decidedAt?.toISOString() ?? null,
    createdAt: fields.createdAt.toISOString(),
    updatedAt: fields.updatedAt.toISOString(),
    logoMediaId,
    logoUrl: mediaUrl(logoMediaId),
    institution: institution && (a.kind === "OWNERSHIP_CLAIM" || a.status === "APPROVED") ? institution : null,
    files: files.map((f) => ({ id: f.id, name: f.name, kind: f.kind, bytes: f.bytes })),
    events: events
      .filter((e) => reviewer || !e.internal)
      .map((e) => ({ action: e.action, note: e.note, internal: e.internal, createdAt: e.createdAt.toISOString(), by: names ? (names.get(e.actorId) ?? null) : e.actorId === a.applicantId ? "You" : "iSchoolie" })),
    editable: !reviewer && EDITABLE.includes(a.status as never),
    review: reviewer
      ? { role: reviewer, assignedToMe: reviewerId === s.ctx.actor.id, reviewer: reviewerId ? (names!.get(reviewerId) ?? null) : null, duplicates: await duplicates(s, a) }
      : null,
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
const OPEN_REVIEW = ["SUBMITTED", "UNDER_REVIEW", "MORE_INFO"] as AppStatus[];

export async function reviewQueue(s: Scope, queue: Queue) {
  await needPlatform(s);
  const ws = s.ctx.workspace.id;
  const ia = t.institutionApplication;
  const where = queue === "disputes" ? and(eq(ia.kind, "OWNERSHIP_CLAIM"), inArray(ia.status, OPEN_REVIEW)) : inArray(ia.status, [...QUEUES[queue]] as AppStatus[]);
  const rows = await s.tx.query.institutionApplication.findMany({
    where: and(eq(ia.workspaceId, ws), where),
    orderBy: [asc(ia.submittedAt)],
    limit: 100,
    with: { applicant: { columns: { displayName: true, handle: true } } },
  });
  const counts = await s.tx.select({ status: ia.status, n: count() }).from(ia).where(eq(ia.workspaceId, ws)).groupBy(ia.status);
  const [{ n: disputes }] = (await s.tx.select({ n: count() }).from(ia).where(and(eq(ia.workspaceId, ws), eq(ia.kind, "OWNERSHIP_CLAIM"), inArray(ia.status, OPEN_REVIEW)))) as [{ n: number }];
  const n = (st: string) => Number(counts.find((c) => c.status === st)?.n ?? 0);
  return {
    items: rows.map((a) => ({ id: a.id, kind: a.kind, status: a.status, name: a.name, type: a.type, city: a.city, state: a.state, applicant: a.applicant.displayName, submittedAt: a.submittedAt?.toISOString() ?? null })),
    counts: { pending: n("SUBMITTED"), review: n("UNDER_REVIEW"), info: n("MORE_INFO"), approved: n("APPROVED"), rejected: n("REJECTED"), disputes: Number(disputes) },
  };
}

async function reviewable(s: Scope, id: string) {
  await needPlatform(s);
  const [a] = await s.tx
    .select()
    .from(t.institutionApplication)
    .where(and(eq(t.institutionApplication.workspaceId, s.ctx.workspace.id), eq(t.institutionApplication.id, id), ne(t.institutionApplication.status, "DRAFT")))
    .limit(1);
  if (!a) throw notFound("That application");
  if (a.applicantId === s.ctx.actor.id) throw forbidden("You can’t review your own application.");
  return a;
}

/** Takes the application for review (or takes it over from another reviewer). */
export async function assignReview(s: Scope, id: string) {
  const a = await reviewable(s, id);
  changed(await appFrom(s, id, ["SUBMITTED", "UNDER_REVIEW"], { status: "UNDER_REVIEW", reviewerId: s.ctx.actor.id }), "This application isn’t waiting for review.");
  await event(s.tx, s.ctx, { applicationId: id, action: "review started", internal: a.status === "UNDER_REVIEW" });
  await record(s.tx, s.ctx, {
    action: "application.assign",
    target: ["application", id],
    summary: `Took the review of ${a.name}`,
    notify: a.status === "SUBMITTED" ? [{ userId: a.applicantId, text: `iSchoolie started reviewing your application for ${a.name}.`, href: `/institutions/applications/${id}` }] : [],
  });
  return getApplication(s, id);
}

export async function addReviewNote(s: Scope, id: string, note: string) {
  await reviewable(s, id);
  await event(s.tx, s.ctx, { applicationId: id, action: "note", note, internal: true });
  return getApplication(s, id);
}

/** Ask for more information, or reject. Only the assigned reviewer decides. */
export async function sendBack(s: Scope, id: string, status: "MORE_INFO" | "REJECTED", note: string) {
  const a = await reviewable(s, id);
  changed(
    await appFrom(s, id, "UNDER_REVIEW", { status, reviewMessage: note, ...(status === "REJECTED" ? { decidedAt: new Date() } : {}) }, eq(t.institutionApplication.reviewerId, s.ctx.actor.id)),
    "Start the review before deciding.",
  );
  await event(s.tx, s.ctx, { applicationId: id, action: status === "REJECTED" ? "rejected" : "more information requested", note });
  await record(s.tx, s.ctx, {
    action: status === "REJECTED" ? "application.reject" : "application.request_info",
    target: ["application", id],
    summary: status === "REJECTED" ? `Rejected the application for ${a.name}` : `Asked for more information about ${a.name}`,
    notify: [
      {
        userId: a.applicantId,
        text: status === "REJECTED" ? `Your application for ${a.name} wasn’t approved. See why and what you can do.` : `iSchoolie needs more information about ${a.name}.`,
        href: `/institutions/applications/${id}`,
      },
    ],
  });
  return getApplication(s, id);
}

async function uniqueSlug(s: Scope, name: string, city: string) {
  const slugify = (x: string) => x.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60);
  const base = slugify(name) || "institution";
  for (const slug of [base, `${base}-${slugify(city)}`, `${base}-${crypto.randomUUID().slice(0, 6)}`]) {
    if (RESERVED_SLUGS.has(slug)) continue;
    const taken = await s.tx.select({ id: t.institution.id }).from(t.institution).where(and(eq(t.institution.workspaceId, s.ctx.workspace.id), eq(t.institution.slug, slug))).limit(1);
    if (!taken.length) return slug;
  }
  return `${base}-${crypto.randomUUID()}`;
}

export async function approveApplication(s: Scope, id: string, input: z.infer<typeof approveApplicationSchema>) {
  const before = await reviewable(s, id);
  const ws = s.ctx.workspace.id;
  changed(await appFrom(s, id, "UNDER_REVIEW", { status: "APPROVED", reviewMessage: "", decidedAt: new Date() }, eq(t.institutionApplication.reviewerId, s.ctx.actor.id)), "Start the review before deciding.");
  const [a] = await s.tx.select().from(t.institutionApplication).where(eq(t.institutionApplication.id, id));
  let inst: { id: string; name: string };
  if (a!.kind === "OWNERSHIP_CLAIM") {
    const [found] = await s.tx.select().from(t.institution).where(and(eq(t.institution.workspaceId, ws), eq(t.institution.id, a!.institutionId!), ne(t.institution.status, "REVOKED"))).limit(1);
    if (!found) throw invalid("That institution is no longer active.");
    inst = found;
    if (input.replaceOwners) await s.tx.delete(t.institutionRoleGrant).where(and(eq(t.institutionRoleGrant.institutionId, inst.id), eq(t.institutionRoleGrant.role, "OWNER")));
  } else {
    const iid = rid();
    inst = { id: iid, name: a!.name };
    await s.tx.insert(t.institution).values({
      id: iid,
      workspaceId: ws,
      slug: await uniqueSlug(s, a!.name, a!.city),
      type: a!.type,
      legalName: a!.legalName,
      name: a!.name,
      nameLower: a!.name.toLowerCase(),
      description: a!.description,
      website: a!.website,
      city: a!.city,
      state: a!.state,
      country: a!.country,
      logoMediaId: a!.logoMediaId,
      updatedAt: new Date(),
    });
    await s.tx.update(t.institutionApplication).set({ institutionId: iid, updatedAt: new Date() }).where(eq(t.institutionApplication.id, id));
  }
  const active = { status: "ACTIVE" as const, title: a!.repPosition, startedAt: new Date(), endedAt: null, expiresAt: null, reviewedById: s.ctx.actor.id, updatedAt: new Date() };
  const [m] = await s.tx
    .insert(t.institutionMembership)
    .values({ id: rid(), workspaceId: ws, institutionId: inst.id, userId: a!.applicantId, professionalName: a!.repName, ...active })
    .onConflictDoUpdate({ target: [t.institutionMembership.institutionId, t.institutionMembership.userId], set: active })
    .returning({ id: t.institutionMembership.id });
  await s.tx.insert(t.institutionRoleGrant).values({ workspaceId: ws, institutionId: inst.id, membershipId: m!.id, role: "OWNER", grantedById: s.ctx.actor.id }).onConflictDoNothing();
  await event(s.tx, s.ctx, { applicationId: id, institutionId: inst.id, action: "approved", note: input.note, internal: true });
  await record(s.tx, s.ctx, {
    institutionId: inst.id,
    action: a!.kind === "NEW" ? "institution.verify" : "institution.transfer_ownership",
    target: ["institution", inst.id],
    summary: a!.kind === "NEW" ? `iSchoolie verified ${inst.name}` : `iSchoolie approved an ownership claim for ${inst.name}`,
    notify: [{ userId: a!.applicantId, text: `${before.name} is verified. Your institution workspace is ready.`, href: `/workspace/institution/${inst.id}` }],
  });
  return getApplication(s, id);
}

export async function platformInstitutions(s: Scope, status?: "VERIFIED" | "SUSPENDED" | "REVOKED") {
  await needPlatform(s);
  const rows = await s.tx.query.institution.findMany({
    where: and(eq(t.institution.workspaceId, s.ctx.workspace.id), status ? eq(t.institution.status, status) : undefined),
    orderBy: [asc(t.institution.nameLower)],
    limit: 200,
    with: { verificationEvents: { orderBy: [desc(t.verificationEvent.createdAt)], limit: 1 } },
  });
  return rows.map((i) => ({ id: i.id, slug: i.slug, name: i.name, type: i.type, city: i.city, status: i.status, verifiedAt: i.verifiedAt.toISOString(), lastNote: i.verificationEvents[0]?.note ?? "" }));
}

/** Suspend, reinstate or revoke. Badges, search and access follow at once: they read this status. */
export async function setInstitutionStatus(s: Scope, id: string, action: "suspend" | "reinstate" | "revoke", note: string) {
  await needPlatform(s, action === "revoke");
  const [inst] = await s.tx.select().from(t.institution).where(and(eq(t.institution.workspaceId, s.ctx.workspace.id), eq(t.institution.id, id))).limit(1);
  if (!inst) throw notFound("That institution");
  const [own] = await s.tx
    .select({ id: t.institutionMembership.id })
    .from(t.institutionMembership)
    .where(and(eq(t.institutionMembership.institutionId, id), eq(t.institutionMembership.userId, s.ctx.actor.id), eq(t.institutionMembership.status, "ACTIVE")))
    .limit(1);
  if (own) throw forbidden("You can’t decide on an institution you belong to.");
  const [from, to, done] = {
    suspend: [["VERIFIED"], "SUSPENDED", "suspended"],
    reinstate: [["SUSPENDED"], "VERIFIED", "reinstated"],
    revoke: [["VERIFIED", "SUSPENDED"], "REVOKED", "revoked"],
  }[action] as [("VERIFIED" | "SUSPENDED")[], "VERIFIED" | "SUSPENDED" | "REVOKED", string];
  // Who to tell, read before the change.
  const staff = await s.tx.select({ userId: t.institutionMembership.userId }).from(t.institutionMembership).where(and(eq(t.institutionMembership.institutionId, id), eq(t.institutionMembership.status, "ACTIVE")));
  changed(
    await s.tx.update(t.institution).set({ status: to, updatedAt: new Date() }).where(and(eq(t.institution.id, id), inArray(t.institution.status, from))),
    "That isn’t possible from the institution’s current status.",
  );
  await event(s.tx, s.ctx, { institutionId: id, action: done, note });
  await record(s.tx, s.ctx, {
    institutionId: id,
    action: `institution.${action}`,
    target: ["institution", id],
    summary: `iSchoolie ${done} ${inst.name}: ${note}`,
    notify: staff.map((m) => ({ userId: m.userId, text: `iSchoolie ${done} the verification of ${inst.name}.`, href: to === "REVOKED" ? "/workspace" : `/workspace/institution/${id}` })),
  });
  return { status: to };
}
