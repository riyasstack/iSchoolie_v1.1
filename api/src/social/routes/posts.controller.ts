/** Posts and bookmarks: the old API's /posts routes, same inputs and answers. */
import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Post, Put, Query, Req } from "@nestjs/common";
import type { Request } from "express";
import { z } from "zod";
import { createPostSchema, idSchema } from "@ischoolie/shared/schemas";
import { Allow, CurrentCtx, type Ctx } from "../../auth/access";
import { ApiError } from "../../common/api-error";
import { ZodPipe } from "../../common/zod.pipe";
import { Runner } from "../scope";
import * as P from "../posts";
import { cursorQ, id } from "./core.controller";

/** PUT turns a toggle on, DELETE turns it off (as the old API). */
const on = (req: Request) => req.method === "PUT";
const detailQ = cursorQ.extend({ hidden: z.enum(["1", "0"]).optional() });

type Toggle = "like" | "repost" | "bookmark" | "pin" | "hide" | "mute-conversation";
const TOGGLES: Record<Toggle, (s: Parameters<typeof P.setLike>[0], id: string, on: boolean) => Promise<unknown>> = {
  like: P.setLike,
  repost: P.setRepost,
  bookmark: P.setBookmark,
  pin: P.setPinned,
  hide: P.setHiddenReply,
  "mute-conversation": P.setConversationMute,
};

@Controller()
export class PostRoutes {
  constructor(@Inject(Runner) private readonly r: Runner) {}

  @Post("posts")
  create(@CurrentCtx() ctx: Ctx, @Body(new ZodPipe(createPostSchema)) body: z.output<typeof createPostSchema>) {
    return this.r.run(ctx, (s) => P.createPost(s, body));
  }

  @Get("posts/:id")
  @Allow("guest")
  get(@CurrentCtx() ctx: Ctx, @Param("id", id) postId: string) {
    return this.r.run(ctx, (s) => P.getPost(s, postId));
  }

  @Get("posts/:id/detail")
  @Allow("guest")
  detail(@CurrentCtx() ctx: Ctx, @Param("id", id) postId: string, @Query(new ZodPipe(detailQ)) q: z.output<typeof detailQ>) {
    return this.r.run(ctx, (s) => P.postDetail(s, postId, { cursor: q.cursor, hidden: q.hidden === "1" }));
  }

  @Delete("posts/:id")
  remove(@CurrentCtx() ctx: Ctx, @Param("id", id) postId: string) {
    return this.r.run(ctx, (s) => P.deletePost(s, postId));
  }

  @Put("posts/:id/:toggle")
  @HttpCode(200)
  toggleOn(@CurrentCtx() ctx: Ctx, @Req() req: Request, @Param("id", id) postId: string, @Param("toggle") toggle: string) {
    return this.toggle(ctx, req, postId, toggle);
  }

  @Delete("posts/:id/:toggle")
  toggleOff(@CurrentCtx() ctx: Ctx, @Req() req: Request, @Param("id", id) postId: string, @Param("toggle") toggle: string) {
    return this.toggle(ctx, req, postId, toggle);
  }

  private toggle(ctx: Ctx, req: Request, postId: string, toggle: string) {
    const fn = TOGGLES[toggle as Toggle];
    if (!fn) throw new ApiError("NOT_FOUND", "Unknown API route.");
    return this.r.run(ctx, (s) => fn(s, postId, on(req)));
  }

  @Post("posts/:id/vote")
  vote(@CurrentCtx() ctx: Ctx, @Param("id", id) postId: string, @Body(new ZodPipe(z.object({ optionId: idSchema }))) body: { optionId: string }) {
    return this.r.run(ctx, (s) => P.vote(s, postId, body.optionId));
  }

  @Get("posts/:id/likes")
  @Allow("guest")
  likes(@CurrentCtx() ctx: Ctx, @Param("id", id) postId: string, @Query(new ZodPipe(cursorQ)) q: z.output<typeof cursorQ>) {
    return this.r.run(ctx, (s) => P.likedBy(s, postId, q.cursor));
  }

  @Get("posts/:id/reposts")
  @Allow("guest")
  reposts(@CurrentCtx() ctx: Ctx, @Param("id", id) postId: string, @Query(new ZodPipe(cursorQ)) q: z.output<typeof cursorQ>) {
    return this.r.run(ctx, (s) => P.repostedBy(s, postId, q.cursor));
  }

  @Get("posts/:id/quotes")
  @Allow("guest")
  quotes(@CurrentCtx() ctx: Ctx, @Param("id", id) postId: string, @Query(new ZodPipe(cursorQ)) q: z.output<typeof cursorQ>) {
    return this.r.run(ctx, (s) => P.quotesOf(s, postId, q.cursor));
  }

  @Get("posts/:id/activity")
  activity(@CurrentCtx() ctx: Ctx, @Param("id", id) postId: string) {
    return this.r.run(ctx, (s) => P.postActivity(s, postId));
  }

  @Delete("bookmarks")
  clearBookmarks(@CurrentCtx() ctx: Ctx) {
    return this.r.run(ctx, (s) => P.clearBookmarks(s));
  }
}
