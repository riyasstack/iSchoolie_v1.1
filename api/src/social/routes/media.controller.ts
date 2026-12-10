/**
 * Media and GIFs: the old API's /media and /gifs routes. Uploads are multipart forms ("file",
 * optional "poster", and the fields scope, alt, width, height, durationMs); large files can come
 * in 4 MB raw parts. Every read is authorized (see ../media.ts) and streamed.
 */
import { Body, Controller, Delete, Get, Headers, Inject, Param, Patch, Post, Put, Query, Req, Res, UploadedFiles, UseInterceptors } from "@nestjs/common";
import { FileFieldsInterceptor } from "@nestjs/platform-express";
import type { Request, Response } from "express";
import { memoryStorage } from "multer";
import { z } from "zod";
import { altSchema } from "@ischoolie/shared/schemas";
import { Allow, CurrentCtx, type Ctx } from "../../auth/access";
import { ApiError, invalid } from "../../common/api-error";
import { Raw } from "../../common/envelope";
import { ZodPipe } from "../../common/zod.pipe";
import { Runner } from "../scope";
import * as Media from "../media";
import { STORAGE, type FileStorage } from "../storage";
import { id } from "./core.controller";

type Files = { file?: Express.Multer.File[]; poster?: Express.Multer.File[] };
const formFiles = FileFieldsInterceptor(
  [
    { name: "file", maxCount: 1 },
    { name: "poster", maxCount: 1 },
  ],
  { storage: memoryStorage(), limits: { fileSize: Media.LIMITS.VIDEO, files: 2, fields: 10, fieldSize: 8 * 1024 } },
);

/** Upload details sent alongside a file (purpose, alt text, dimensions, video poster). */
function uploadOptions(body: Record<string, string | undefined>, files: Files): Media.UploadOptions {
  const num = (k: string) => (body[k] ? Number(body[k]) : undefined);
  return { scope: String(body.scope ?? "POST"), alt: String(body.alt ?? ""), width: num("width"), height: num("height"), durationMs: num("durationMs"), poster: files.poster?.[0]?.buffer };
}

@Controller()
export class MediaRoutes {
  constructor(
    @Inject(Runner) private readonly r: Runner,
    @Inject(STORAGE) private readonly storage: FileStorage,
  ) {}

  @Post("media")
  @UseInterceptors(formFiles)
  upload(@CurrentCtx() ctx: Ctx, @UploadedFiles() files: Files = {}, @Body() body: Record<string, string> = {}) {
    const file = files.file?.[0];
    if (!file) throw invalid("Choose a file to upload.");
    return this.r.run(ctx, (s) => Media.upload(s, this.storage, file.buffer, uploadOptions(body, files)));
  }

  @Post("media/uploads")
  startUpload(@CurrentCtx() ctx: Ctx, @Body(new ZodPipe(z.object({ size: z.number().int().positive() }))) body: { size: number }) {
    return this.r.run(ctx, (s) => Media.startPartedUpload(s, body.size));
  }

  @Put("media/uploads/:id/parts/:n")
  putPart(@CurrentCtx() ctx: Ctx, @Param("id", id) uploadId: string, @Param("n") n: string, @Req() req: Request, @Headers("content-length") length?: string) {
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    return this.r.run(ctx, (s) => Media.putUploadPart(s, this.storage, uploadId, Number.parseInt(n, 10), body, length ? Number(length) : null));
  }

  @Post("media/uploads/:id/complete")
  @UseInterceptors(formFiles)
  complete(@CurrentCtx() ctx: Ctx, @Param("id", id) uploadId: string, @UploadedFiles() files: Files = {}, @Body() body: Record<string, string> = {}) {
    return this.r.run(ctx, (s) => Media.completePartedUpload(s, this.storage, uploadId, uploadOptions(body, files)));
  }

  @Get("media/:id")
  @Allow("guest")
  @Raw()
  async serve(@CurrentCtx() ctx: Ctx, @Param("id", id) mediaId: string, @Query("v") v: string | undefined, @Headers("range") range: string | undefined, @Res() res: Response) {
    const out = await this.r.run(ctx, (s) => Media.serveMedia(s, this.storage, mediaId, v ?? null, range ?? null));
    res.status(out.status).set(out.headers);
    if (!out.body) {
      res.end();
      return;
    }
    out.body.on("error", () => res.destroy());
    out.body.pipe(res);
  }

  @Patch("media/:id")
  alt(@CurrentCtx() ctx: Ctx, @Param("id", id) mediaId: string, @Body(new ZodPipe(altSchema)) body: z.output<typeof altSchema>) {
    return this.r.run(ctx, (s) => Media.setAlt(s, mediaId, body.alt));
  }

  @Delete("media/:id")
  remove(@CurrentCtx() ctx: Ctx, @Param("id", id) mediaId: string) {
    return this.r.run(ctx, (s) => Media.deleteUnattached(s, this.storage, mediaId));
  }

  @Get("gifs")
  gifs() {
    return Media.BUNDLED_GIFS.map((g) => ({ ...g, previewUrl: `/v1/gifs/${encodeURIComponent(g.file)}` }));
  }

  @Get("gifs/:file")
  @Allow("guest")
  @Raw()
  async gif(@Param("file") file: string, @Res() res: Response) {
    const g = Media.BUNDLED_GIFS.find((x) => x.file === file);
    if (!g) throw new ApiError("NOT_FOUND", "Unknown GIF.");
    const obj = await this.storage.get(`seed/gifs/${g.file}`);
    if (!obj) throw new ApiError("GONE", "Missing GIF.");
    res.status(200).set({ "content-type": "image/gif", "cache-control": "public, max-age=86400", "content-length": String(obj.size) });
    obj.stream().pipe(res);
  }

  @Post("gifs")
  pickGif(@CurrentCtx() ctx: Ctx, @Body(new ZodPipe(z.object({ file: z.string().max(60), scope: z.enum(["POST", "MESSAGE"]) }))) body: { file: string; scope: "POST" | "MESSAGE" }) {
    return this.r.run(ctx, (s) => Media.pickBundledGif(s, this.storage, body.file, body.scope));
  }
}
