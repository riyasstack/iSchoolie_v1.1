/**
 * Large uploads in parts (each request under serverless body limits): start → parts →
 * complete, owner-only access, exact part sizes, cleanup, and capped range responses.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { prisma } from "@/server/database/db";
import * as Media from "@/server/services/media";
import { storage } from "@/server/storage";
import { ctxFor, expectCode, newWorkspace } from "./helpers";

let ws: string;
beforeAll(async () => {
  ws = await newWorkspace();
});
afterAll(async () => {
  await prisma.$disconnect();
});

/** A stand-in MP4 (stored as uploaded, so any bytes after the "ftyp" box will do). */
function fakeVideo(size: number) {
  const b = Buffer.alloc(size);
  for (let i = 0; i < size; i++) b[i] = (i * 13 + 5) & 0xff;
  b.writeUInt32BE(24, 0);
  b.write("ftypisom", 4, "ascii");
  return b;
}

const part = (buf: Buffer) => new Request("http://localhost/api/media/uploads/x/parts/0", { method: "PUT", body: new Uint8Array(buf), headers: { "content-length": String(buf.length) } });
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

describe("uploads in parts", () => {
  it("reassembles a 9 MB video from 4 MB parts sent in any order and serves it intact", async () => {
    const maya = await ctxFor(ws, "maya_learns");
    const data = fakeVideo(9 * 1024 * 1024 + 321);
    const up = await Media.startPartedUpload(maya, data.length);
    expect(up.partSize).toBe(Media.UPLOAD_PART_SIZE);
    expect(up.parts).toBe(3);
    const slice = (i: number) => data.subarray(i * up.partSize, Math.min(data.length, (i + 1) * up.partSize));
    for (const i of [2, 0, 1]) await Media.putUploadPart(maya, up.id, i, part(slice(i)));
    await Media.putUploadPart(maya, up.id, 1, part(slice(1))); // retried part: fine
    const media = await Media.completePartedUpload(maya, up.id, { scope: "POST", alt: "clip" });
    expect(media.kind).toBe("VIDEO");
    // Parts and the upload record are gone once it completes.
    expect(await prisma.mediaUpload.count({ where: { id: up.id } })).toBe(0);
    expect(await storage().get(`ws/${ws}/uploads/${up.id}/0`)).toBeNull();

    const whole = await Media.serveMedia(maya, media.id, null, null);
    expect(whole.status).toBe(200);
    expect(sha(Buffer.from(await whole.arrayBuffer()))).toBe(sha(data));
    // Players ask for "bytes=0-": each answer is capped at 4 MB.
    const first = await Media.serveMedia(maya, media.id, null, "bytes=0-");
    expect(first.status).toBe(206);
    expect(first.headers.get("content-range")).toBe(`bytes 0-${4 * 1024 * 1024 - 1}/${data.length}`);
    const tail = await Media.serveMedia(maya, media.id, null, `bytes=${8 * 1024 * 1024}-`);
    expect(Buffer.from(await tail.arrayBuffer()).equals(data.subarray(8 * 1024 * 1024))).toBe(true);
  });

  it("keeps each upload private to its owner and checks every part's size", async () => {
    const maya = await ctxFor(ws, "maya_learns");
    const amir = await ctxFor(ws, "amir_codes");
    const data = fakeVideo(5 * 1024 * 1024);
    const up = await Media.startPartedUpload(maya, data.length);
    await expectCode(Media.putUploadPart(amir, up.id, 0, part(data.subarray(0, up.partSize))), "NOT_FOUND");
    await expectCode(Media.completePartedUpload(amir, up.id, { scope: "POST" }), "NOT_FOUND");
    await expectCode(Media.putUploadPart(maya, up.id, 0, part(data.subarray(0, 1000))), "VALIDATION");
    await expectCode(Media.putUploadPart(maya, up.id, 7, part(data.subarray(0, 10))), "VALIDATION");
    // Completing with a missing part fails and throws the partial upload away.
    await Media.putUploadPart(maya, up.id, 0, part(data.subarray(0, up.partSize)));
    await expectCode(Media.completePartedUpload(maya, up.id, { scope: "POST" }), "VALIDATION");
    expect(await prisma.mediaUpload.count({ where: { id: up.id } })).toBe(0);
    expect(await storage().get(`ws/${ws}/uploads/${up.id}/0`)).toBeNull();
  });

  it("enforces the same limits as single uploads and purges abandoned ones", async () => {
    const maya = await ctxFor(ws, "maya_learns");
    await expectCode(Media.startPartedUpload(maya, Media.LIMITS.VIDEO + 1), "PAYLOAD_TOO_LARGE");
    await expectCode(Media.startPartedUpload(maya, 0), "VALIDATION");
    const up = await Media.startPartedUpload(maya, 4 * 1024 * 1024 + 1);
    await Media.putUploadPart(maya, up.id, 1, part(Buffer.alloc(1)));
    await prisma.mediaUpload.update({ where: { id: up.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await expectCode(Media.putUploadPart(maya, up.id, 0, part(Buffer.alloc(up.partSize))), "NOT_FOUND");
    expect(await Media.purgeExpiredUploads()).toBeGreaterThanOrEqual(1);
    expect(await prisma.mediaUpload.count({ where: { id: up.id } })).toBe(0);
    expect(await storage().get(`ws/${ws}/uploads/${up.id}/1`)).toBeNull();
  });
});
