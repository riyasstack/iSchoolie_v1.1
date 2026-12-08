/**
 * Documents that must never be public: verification evidence and class resources. Stored through
 * the normal storage adapter but served only here, after checking the thing each file belongs to.
 */
import sharp from "sharp";
import { prisma } from "../database/db";
import type { RequestContext } from "../auth/context";
import { AppError, invalid, notFound } from "../api/errors";
import { rateLimit } from "../api/ratelimit";
import { storage } from "../storage";
import { can, platformRole, staffAccess } from "./access";
import { canReadClass } from "./classroom";

/** Fits hosting request-size limits (Vercel: 4.5 MB). */
export const PRIVATE_FILE_MAX = 4 * 1024 * 1024;

type Owner = { applicationId: string } | { guardianLinkId: string } | { resourceId: string };

/** Callers check that the actor may attach a file to `owner` first. */
export async function savePrivateFile(ctx: RequestContext, file: File, owner: Owner, kind = "") {
  await rateLimit(`private-file:${ctx.actor.id}`, 40, 3600, "Too many uploads. Try again later.");
  if (file.size > PRIVATE_FILE_MAX) throw new AppError("PAYLOAD_TOO_LARGE", "Documents must be 4 MB or smaller.");
  let data: Buffer = Buffer.from(await file.arrayBuffer());
  let mime = "application/pdf";
  if (data.subarray(0, 5).toString("latin1") !== "%PDF-") {
    // Re-encoding drops location and device metadata, and rejects anything that isn't an image.
    try {
      const img = sharp(data, { failOn: "error", limitInputPixels: 50_000_000 });
      const { format } = await img.metadata();
      if (!["jpeg", "png", "webp"].includes(format ?? "")) throw new Error("format");
      data = await img.rotate().resize({ width: 3000, height: 3000, fit: "inside", withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer();
      mime = "image/jpeg";
    } catch {
      throw new AppError("UNSUPPORTED_MEDIA", "Upload a PDF, JPEG, PNG or WebP file.");
    }
  }
  const id = crypto.randomUUID();
  const storageKey = `ws/${ctx.workspace.id}/private/${id}`;
  const name = (file.name.replace(/[^\p{L}\p{N} ._()-]/gu, "").trim() || "document").slice(-120);
  await storage().put(storageKey, data);
  return prisma.privateFile.create({ data: { id, workspaceId: ctx.workspace.id, uploadedById: ctx.actor.id, name, mime, bytes: data.length, storageKey, kind, ...owner } });
}

export async function deletePrivateFile(f: { id: string; storageKey: string }) {
  await prisma.privateFile.delete({ where: { id: f.id } });
  await storage().delete(f.storageKey);
}

/** A multipart body, refused before it's read when it can't fit. */
export async function boundedForm(req: Request) {
  if (Number(req.headers.get("content-length") ?? 0) > PRIVATE_FILE_MAX + 64 * 1024) throw new AppError("PAYLOAD_TOO_LARGE", "Documents must be 4 MB or smaller.");
  return req.formData();
}

export async function fileFromForm(req: Request) {
  const form = await boundedForm(req);
  const file = form.get("file");
  if (!(file instanceof File)) throw invalid("Choose a file to upload.");
  return { file, kind: String(form.get("kind") ?? "") };
}

export async function servePrivateFile(ctx: RequestContext, id: string): Promise<Response> {
  const f = await prisma.privateFile.findFirst({
    where: { workspaceId: ctx.workspace.id, id },
    include: { application: { select: { applicantId: true } }, guardianLink: { select: { guardianId: true, institutionId: true } }, resource: { select: { institutionId: true, classId: true } } },
  });
  if (!f) throw notFound("That file");
  let ok = false;
  if (f.application) ok = f.application.applicantId === ctx.actor.id || !!(await platformRole(ctx));
  else if (f.guardianLink)
    ok = f.guardianLink.guardianId === ctx.actor.id || (await staffAccess(ctx, f.guardianLink.institutionId).then((a) => can(a, "institution.guardians.review"), () => false));
  else if (f.resource) ok = await canReadClass(ctx, f.resource.institutionId, f.resource.classId, "RESOURCES");
  if (!ok) throw notFound("That file");
  const obj = await storage().get(f.storageKey);
  if (!obj) throw new AppError("GONE", "This file is no longer available.");
  return new Response(obj.stream(), {
    headers: {
      "content-type": f.mime,
      "content-length": String(obj.size),
      "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(f.name)}`,
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
    },
  });
}
