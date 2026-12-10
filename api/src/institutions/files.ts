/**
 * Documents that must never be public: verification evidence, guardian documents and class
 * resources. Stored like any upload but served only here, after checking what each file belongs
 * to. Ported from web/src/server/institutions/files.ts.
 */
import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { and, eq } from "drizzle-orm";
import * as t from "../db/schema";
import { ApiError, notFound } from "../common/api-error";
import type { FileStorage, StoredFile } from "../social/storage";
import type { Scope } from "../social/scope";
import { can, platformRole, staffAccess } from "./access";
import { canReadClass } from "./classroom";

/** The old limit (Vercel's request size), kept so both APIs accept the same files. */
export const PRIVATE_FILE_MAX = 4 * 1024 * 1024;

export interface UploadedDoc {
  name: string;
  data: Buffer;
}

type Owner = { applicationId: string } | { guardianLinkId: string } | { resourceId: string };

/** Callers check that the actor may attach a file to `owner` first. */
export async function savePrivateFile(s: Scope, storage: FileStorage, file: UploadedDoc, owner: Owner, kind = "") {
  await s.limit(`private-file:${s.ctx.actor.id}`, 40, 3600, "Too many uploads. Try again later.");
  if (file.data.length > PRIVATE_FILE_MAX) throw new ApiError("PAYLOAD_TOO_LARGE", "Documents must be 4 MB or smaller.");
  let data = file.data;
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
      throw new ApiError("UNSUPPORTED_MEDIA", "Upload a PDF, JPEG, PNG or WebP file.");
    }
  }
  const id = randomUUID();
  const storageKey = `ws/${s.ctx.workspace.id}/private/${id}`;
  const name = (file.name.replace(/[^\p{L}\p{N} ._()-]/gu, "").trim() || "document").slice(-120);
  await storage.put(storageKey, data);
  const [row] = await s.tx
    .insert(t.privateFile)
    .values({ id, workspaceId: s.ctx.workspace.id, uploadedById: s.ctx.actor.id, name, mime, bytes: data.length, storageKey, kind, ...owner })
    .returning();
  return row!;
}

export async function deletePrivateFile(s: Scope, storage: FileStorage, f: { id: string; storageKey: string }) {
  await s.tx.delete(t.privateFile).where(eq(t.privateFile.id, f.id));
  await storage.delete(f.storageKey);
}

export async function servePrivateFile(s: Scope, storage: FileStorage, id: string): Promise<{ headers: Record<string, string>; file: StoredFile }> {
  const f = await s.tx.query.privateFile.findFirst({
    where: and(eq(t.privateFile.workspaceId, s.ctx.workspace.id), eq(t.privateFile.id, id)),
    with: {
      application: { columns: { applicantId: true } },
      guardianLink: { columns: { guardianId: true, institutionId: true } },
      resource: { columns: { institutionId: true, classId: true } },
    },
  });
  if (!f) throw notFound("That file");
  let ok = false;
  if (f.application) ok = f.application.applicantId === s.ctx.actor.id || !!(await platformRole(s));
  else if (f.guardianLink)
    ok =
      f.guardianLink.guardianId === s.ctx.actor.id ||
      (await staffAccess(s, f.guardianLink.institutionId).then(
        (a) => can(a, "institution.guardians.review"),
        () => false,
      ));
  else if (f.resource) ok = await canReadClass(s, f.resource.institutionId, f.resource.classId, "RESOURCES");
  if (!ok) throw notFound("That file");
  const obj = await storage.get(f.storageKey);
  if (!obj) throw new ApiError("GONE", "This file is no longer available.");
  return {
    file: obj,
    headers: {
      "content-type": f.mime,
      "content-length": String(obj.size),
      "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(f.name)}`,
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
    },
  };
}
