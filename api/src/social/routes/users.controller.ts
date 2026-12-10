/** People: profiles, follows, requests, blocks, mutes, suggestions and account settings (old /users, /me routes). */
import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Patch, Post, Put, Query, Req } from "@nestjs/common";
import type { Request } from "express";
import { z } from "zod";
import { accountSchema, profileSchema } from "@ischoolie/shared/schemas";
import { Allow, CurrentCtx, type Ctx } from "../../auth/access";
import { ApiError } from "../../common/api-error";
import { ZodPipe } from "../../common/zod.pipe";
import { Runner, type Scope } from "../scope";
import * as T from "../timelines";
import * as U from "../users";
import { cursorQ } from "./core.controller";

const on = (req: Request) => req.method === "PUT";
const timelineQ = cursorQ.extend({ tab: z.enum(["posts", "with_replies", "media", "likes"]).default("posts") });
const connectionsQ = cursorQ.extend({ q: z.string().max(50).optional() });
const TOGGLES: Record<string, (s: Scope, handle: string, on: boolean) => Promise<unknown>> = {
  notify: U.setProfileNotify,
  block: U.setBlock,
  mute: U.setMute,
};

@Controller()
export class UserRoutes {
  constructor(@Inject(Runner) private readonly r: Runner) {}

  @Get("users/:handle")
  @Allow("guest")
  profile(@CurrentCtx() ctx: Ctx, @Param("handle") handle: string) {
    return this.r.run(ctx, (s) => U.getProfile(s, handle));
  }

  @Get("users/:handle/timeline")
  @Allow("guest")
  timeline(@CurrentCtx() ctx: Ctx, @Param("handle") handle: string, @Query(new ZodPipe(timelineQ)) q: z.output<typeof timelineQ>) {
    return this.r.run(ctx, (s) => T.profileTimeline(s, handle, q.tab, q.cursor));
  }

  @Get("users/:handle/followers")
  @Allow("guest")
  followers(@CurrentCtx() ctx: Ctx, @Param("handle") handle: string, @Query(new ZodPipe(connectionsQ)) q: z.output<typeof connectionsQ>) {
    return this.r.run(ctx, (s) => U.connections(s, handle, "followers", q));
  }

  @Get("users/:handle/following")
  @Allow("guest")
  following(@CurrentCtx() ctx: Ctx, @Param("handle") handle: string, @Query(new ZodPipe(connectionsQ)) q: z.output<typeof connectionsQ>) {
    return this.r.run(ctx, (s) => U.connections(s, handle, "following", q));
  }

  @Put("users/:handle/follow")
  follow(@CurrentCtx() ctx: Ctx, @Param("handle") handle: string) {
    return this.r.run(ctx, (s) => U.follow(s, handle));
  }

  @Delete("users/:handle/follow")
  unfollow(@CurrentCtx() ctx: Ctx, @Param("handle") handle: string) {
    return this.r.run(ctx, (s) => U.unfollow(s, handle));
  }

  @Put("users/:handle/:toggle")
  @HttpCode(200)
  toggleOn(@CurrentCtx() ctx: Ctx, @Req() req: Request, @Param("handle") handle: string, @Param("toggle") toggle: string) {
    return this.toggle(ctx, req, handle, toggle);
  }

  @Delete("users/:handle/:toggle")
  toggleOff(@CurrentCtx() ctx: Ctx, @Req() req: Request, @Param("handle") handle: string, @Param("toggle") toggle: string) {
    return this.toggle(ctx, req, handle, toggle);
  }

  private toggle(ctx: Ctx, req: Request, handle: string, toggle: string) {
    const fn = TOGGLES[toggle];
    if (!fn) throw new ApiError("NOT_FOUND", "Unknown API route.");
    return this.r.run(ctx, (s) => fn(s, handle, on(req)));
  }

  @Get("follow-requests")
  followRequests(@CurrentCtx() ctx: Ctx) {
    return this.r.run(ctx, (s) => U.listFollowRequests(s));
  }

  @Post("follow-requests/:handle/accept")
  accept(@CurrentCtx() ctx: Ctx, @Param("handle") handle: string) {
    return this.r.run(ctx, (s) => U.respondToFollowRequest(s, handle, true));
  }

  @Post("follow-requests/:handle/reject")
  reject(@CurrentCtx() ctx: Ctx, @Param("handle") handle: string) {
    return this.r.run(ctx, (s) => U.respondToFollowRequest(s, handle, false));
  }

  @Get("suggestions")
  @Allow("guest")
  suggestions(@CurrentCtx() ctx: Ctx, @Query(new ZodPipe(z.object({ limit: z.coerce.number().int().min(1).max(30).default(3) }))) q: { limit: number }) {
    return this.r.run(ctx, (s) => U.suggestions(s, q.limit));
  }

  @Get("mentions")
  mentions(@CurrentCtx() ctx: Ctx, @Query(new ZodPipe(z.object({ q: z.string().max(30).default("") }))) q: { q: string }) {
    return this.r.run(ctx, (s) => U.mentionSuggestions(s, q.q));
  }

  @Patch("me/profile")
  updateProfile(@CurrentCtx() ctx: Ctx, @Body(new ZodPipe(profileSchema)) body: z.output<typeof profileSchema>) {
    return this.r.run(ctx, (s) => U.updateProfile(s, body));
  }

  @Patch("me/account")
  updateAccount(@CurrentCtx() ctx: Ctx, @Body(new ZodPipe(accountSchema)) body: z.output<typeof accountSchema>) {
    return this.r.run(ctx, (s) => U.updateAccount(s, body));
  }

  @Get("me/blocked")
  blocked(@CurrentCtx() ctx: Ctx) {
    return this.r.run(ctx, (s) => U.blockedAccounts(s));
  }

  @Get("me/muted")
  muted(@CurrentCtx() ctx: Ctx) {
    return this.r.run(ctx, (s) => U.mutedAccounts(s));
  }
}
