/** Lists (circles), topics (interests), moments (stories), drafts and scheduled posts: the old API's routes. */
import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Patch, Post, Put, Query, Req } from "@nestjs/common";
import type { Request } from "express";
import { z } from "zod";
import { composeSchema, draftSchema, listSchema, momentSchema, scheduleSchema } from "@ischoolie/shared/schemas";
import { Allow, CurrentCtx, type Ctx } from "../../auth/access";
import { ApiError } from "../../common/api-error";
import { ZodPipe } from "../../common/zod.pipe";
import { Runner, type Scope } from "../scope";
import * as C from "../collections";
import * as K from "../compose";
import * as T from "../timelines";
import { cursorQ, id } from "./core.controller";

const on = (req: Request) => req.method === "PUT";

@Controller()
export class CollectionRoutes {
  constructor(@Inject(Runner) private readonly r: Runner) {}

  // ------------------------------------------------------------------ lists
  @Get("lists")
  lists(@CurrentCtx() ctx: Ctx) {
    return this.r.run(ctx, (s) => C.myLists(s));
  }

  @Post("lists")
  createList(@CurrentCtx() ctx: Ctx, @Body(new ZodPipe(listSchema)) body: z.output<typeof listSchema>) {
    return this.r.run(ctx, (s) => C.createList(s, body));
  }

  @Get("lists/:id")
  @Allow("guest")
  getList(@CurrentCtx() ctx: Ctx, @Param("id", id) listId: string) {
    return this.r.run(ctx, (s) => C.getList(s, listId));
  }

  @Patch("lists/:id")
  updateList(@CurrentCtx() ctx: Ctx, @Param("id", id) listId: string, @Body(new ZodPipe(listSchema)) body: z.output<typeof listSchema>) {
    return this.r.run(ctx, (s) => C.updateList(s, listId, body));
  }

  @Delete("lists/:id")
  deleteList(@CurrentCtx() ctx: Ctx, @Param("id", id) listId: string) {
    return this.r.run(ctx, (s) => C.deleteList(s, listId));
  }

  @Get("lists/:id/timeline")
  @Allow("guest")
  listTimeline(@CurrentCtx() ctx: Ctx, @Param("id", id) listId: string, @Query(new ZodPipe(cursorQ)) q: z.output<typeof cursorQ>) {
    return this.r.run(ctx, (s) => T.listTimeline(s, listId, q.cursor));
  }

  @Get("lists/:id/members")
  @Allow("guest")
  members(@CurrentCtx() ctx: Ctx, @Param("id", id) listId: string) {
    return this.r.run(ctx, (s) => C.listPeople(s, listId, "members"));
  }

  @Get("lists/:id/followers")
  @Allow("guest")
  followers(@CurrentCtx() ctx: Ctx, @Param("id", id) listId: string) {
    return this.r.run(ctx, (s) => C.listPeople(s, listId, "followers"));
  }

  @Put("lists/:id/members/:handle")
  @HttpCode(200)
  addMember(@CurrentCtx() ctx: Ctx, @Req() req: Request, @Param("id", id) listId: string, @Param("handle") handle: string) {
    return this.r.run(ctx, (s) => C.setListMember(s, listId, handle, on(req)));
  }

  @Delete("lists/:id/members/:handle")
  removeMember(@CurrentCtx() ctx: Ctx, @Req() req: Request, @Param("id", id) listId: string, @Param("handle") handle: string) {
    return this.r.run(ctx, (s) => C.setListMember(s, listId, handle, on(req)));
  }

  @Put("lists/:id/:toggle")
  @HttpCode(200)
  listToggleOn(@CurrentCtx() ctx: Ctx, @Req() req: Request, @Param("id", id) listId: string, @Param("toggle") toggle: string) {
    return this.listToggle(ctx, req, listId, toggle);
  }

  @Delete("lists/:id/:toggle")
  listToggleOff(@CurrentCtx() ctx: Ctx, @Req() req: Request, @Param("id", id) listId: string, @Param("toggle") toggle: string) {
    return this.listToggle(ctx, req, listId, toggle);
  }

  private listToggle(ctx: Ctx, req: Request, listId: string, toggle: string) {
    const fns: Record<string, (s: Scope, id: string, on: boolean) => Promise<unknown>> = { subscription: C.setListSubscription, pin: C.setListPin };
    const fn = fns[toggle];
    if (!fn) throw new ApiError("NOT_FOUND", "Unknown API route.");
    return this.r.run(ctx, (s) => fn(s, listId, on(req)));
  }

  @Get("users/:handle/lists")
  @Allow("guest")
  ownedBy(@CurrentCtx() ctx: Ctx, @Param("handle") handle: string) {
    return this.r.run(ctx, (s) => C.listsOwnedBy(s, handle));
  }

  @Get("users/:handle/memberships")
  @Allow("guest")
  containing(@CurrentCtx() ctx: Ctx, @Param("handle") handle: string) {
    return this.r.run(ctx, (s) => C.listsContaining(s, handle));
  }

  @Get("users/:handle/list-membership")
  membership(@CurrentCtx() ctx: Ctx, @Param("handle") handle: string) {
    return this.r.run(ctx, (s) => C.membershipFor(s, handle));
  }

  // ------------------------------------------------------------------ topics
  @Get("topics")
  @Allow("guest")
  topics(@CurrentCtx() ctx: Ctx) {
    return this.r.run(ctx, (s) => C.topics(s));
  }

  @Get("topics/:slug")
  @Allow("guest")
  topic(@CurrentCtx() ctx: Ctx, @Param("slug") slug: string) {
    return this.r.run(ctx, (s) => C.getTopic(s, slug));
  }

  @Get("topics/:slug/timeline")
  @Allow("guest")
  topicTimeline(@CurrentCtx() ctx: Ctx, @Param("slug") slug: string, @Query(new ZodPipe(cursorQ)) q: z.output<typeof cursorQ>) {
    return this.r.run(ctx, (s) => T.topicTimeline(s, slug, q.cursor));
  }

  @Put("topics/:slug/follow")
  @HttpCode(200)
  followTopic(@CurrentCtx() ctx: Ctx, @Param("slug") slug: string) {
    return this.r.run(ctx, (s) => C.setTopicFollow(s, slug, true));
  }

  @Delete("topics/:slug/follow")
  unfollowTopic(@CurrentCtx() ctx: Ctx, @Param("slug") slug: string) {
    return this.r.run(ctx, (s) => C.setTopicFollow(s, slug, false));
  }

  // ------------------------------------------------------------------ moments
  @Get("moments")
  @Allow("guest")
  moments(@CurrentCtx() ctx: Ctx) {
    return this.r.run(ctx, (s) => C.moments(s));
  }

  @Post("moments")
  createMoment(@CurrentCtx() ctx: Ctx, @Body(new ZodPipe(momentSchema)) body: z.output<typeof momentSchema>) {
    return this.r.run(ctx, (s) => C.createMoment(s, body));
  }

  @Get("moments/:id")
  @Allow("guest")
  moment(@CurrentCtx() ctx: Ctx, @Param("id", id) mid: string) {
    return this.r.run(ctx, (s) => C.getMoment(s, mid));
  }

  @Patch("moments/:id")
  updateMoment(@CurrentCtx() ctx: Ctx, @Param("id", id) mid: string, @Body(new ZodPipe(momentSchema)) body: z.output<typeof momentSchema>) {
    return this.r.run(ctx, (s) => C.updateMoment(s, mid, body));
  }

  @Delete("moments/:id")
  deleteMoment(@CurrentCtx() ctx: Ctx, @Param("id", id) mid: string) {
    return this.r.run(ctx, (s) => C.deleteMoment(s, mid));
  }

  @Post("moments/:id/publish")
  publish(@CurrentCtx() ctx: Ctx, @Param("id", id) mid: string, @Body(new ZodPipe(z.object({ publish: z.boolean() }))) body: { publish: boolean }) {
    return this.r.run(ctx, (s) => C.publishMoment(s, mid, body.publish));
  }

  // ------------------------------------------------------------------ drafts & scheduled
  @Get("drafts")
  drafts(@CurrentCtx() ctx: Ctx) {
    return this.r.run(ctx, (s) => K.listDrafts(s));
  }

  @Post("drafts")
  newDraft(@CurrentCtx() ctx: Ctx, @Body(new ZodPipe(draftSchema)) body: z.output<typeof draftSchema>) {
    return this.r.run(ctx, (s) => K.saveDraft(s, null, body.payload));
  }

  @Put("drafts/:id")
  @HttpCode(200)
  saveDraft(@CurrentCtx() ctx: Ctx, @Param("id", id) did: string, @Body(new ZodPipe(draftSchema)) body: z.output<typeof draftSchema>) {
    return this.r.run(ctx, (s) => K.saveDraft(s, did, body.payload));
  }

  @Delete("drafts/:id")
  deleteDraft(@CurrentCtx() ctx: Ctx, @Param("id", id) did: string) {
    return this.r.run(ctx, (s) => K.deleteDraft(s, did));
  }

  @Get("scheduled")
  scheduled(@CurrentCtx() ctx: Ctx) {
    return this.r.run(ctx, (s) => K.listScheduled(s));
  }

  @Post("scheduled")
  schedule(@CurrentCtx() ctx: Ctx, @Body(new ZodPipe(scheduleSchema)) body: z.output<typeof scheduleSchema>) {
    return this.r.run(ctx, (s) => K.schedulePost(s, body));
  }

  @Put("scheduled/:id")
  @HttpCode(200)
  reschedule(@CurrentCtx() ctx: Ctx, @Param("id", id) sid: string, @Body(new ZodPipe(scheduleSchema)) body: z.output<typeof scheduleSchema>) {
    return this.r.run(ctx, (s) => K.updateScheduled(s, sid, body));
  }

  @Delete("scheduled/:id")
  cancel(@CurrentCtx() ctx: Ctx, @Param("id", id) sid: string) {
    return this.r.run(ctx, (s) => K.cancelScheduled(s, sid));
  }

  @Post("compose/validate")
  validate(@Body(new ZodPipe(composeSchema)) _body: unknown) {
    return { ok: true };
  }
}
