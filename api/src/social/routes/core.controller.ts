/**
 * Session, badges, timelines, notifications, preferences, muted words and reports: the old API's
 * routes (web/src/server/api/routes.ts) at the same paths under /v1, same inputs and answers.
 */
import { Body, Controller, Delete, Get, Inject, Param, Patch, Post, Query } from "@nestjs/common";
import { z } from "zod";
import { idSchema, mutedWordSchema, preferencesSchema, reportSchema } from "@ischoolie/shared/schemas";
import { Allow, CurrentCtx, type Ctx } from "../../auth/access";
import { ZodPipe } from "../../common/zod.pipe";
import { Runner } from "../scope";
import * as A from "../account";
import * as N from "../notifications";
import * as T from "../timelines";

export const cursorQ = z.object({ cursor: z.string().max(500).optional() });
export const id = new ZodPipe(idSchema);

@Controller()
export class CoreRoutes {
  constructor(@Inject(Runner) private readonly r: Runner) {}

  // ------------------------------------------------------------------ session
  @Get("session")
  @Allow("any")
  session(@CurrentCtx() ctx: Ctx) {
    return this.r.run(ctx, (s) => A.getSession(s));
  }

  @Get("session/badges")
  @Allow("guest")
  badges(@CurrentCtx() ctx: Ctx) {
    return this.r.run(ctx, (s) => A.badges(s));
  }

  // ------------------------------------------------------------------ timelines
  @Get("timeline/home")
  @Allow("guest")
  home(@CurrentCtx() ctx: Ctx, @Query(new ZodPipe(cursorQ)) q: z.output<typeof cursorQ>) {
    return this.r.run(ctx, (s) => T.homeTimeline(s, q.cursor));
  }

  @Get("timeline/latest")
  @Allow("guest")
  latest(@CurrentCtx() ctx: Ctx, @Query(new ZodPipe(cursorQ)) q: z.output<typeof cursorQ>) {
    return this.r.run(ctx, (s) => T.latestTimeline(s, q.cursor));
  }

  @Get("timeline/new")
  @Allow("guest")
  newPosts(@CurrentCtx() ctx: Ctx, @Query(new ZodPipe(z.object({ since: z.string().max(40) }))) q: { since: string }) {
    return this.r.run(ctx, (s) => T.newPostsSince(s, q.since));
  }

  @Get("bookmarks")
  bookmarks(@CurrentCtx() ctx: Ctx, @Query(new ZodPipe(cursorQ)) q: z.output<typeof cursorQ>) {
    return this.r.run(ctx, (s) => T.bookmarksTimeline(s, q.cursor));
  }

  // ------------------------------------------------------------------ me
  @Get("me/preferences")
  @Allow("guest")
  preferences(@CurrentCtx() ctx: Ctx) {
    return this.r.run(ctx, (s) => A.getPreferences(s));
  }

  @Patch("me/preferences")
  updatePreferences(@CurrentCtx() ctx: Ctx, @Body(new ZodPipe(preferencesSchema)) body: z.output<typeof preferencesSchema>) {
    return this.r.run(ctx, (s) => A.updatePreferences(s, body));
  }

  @Get("me/muted-words")
  mutedWords(@CurrentCtx() ctx: Ctx) {
    return this.r.run(ctx, (s) => A.listMutedWords(s));
  }

  @Post("me/muted-words")
  addMutedWord(@CurrentCtx() ctx: Ctx, @Body(new ZodPipe(mutedWordSchema)) body: z.output<typeof mutedWordSchema>) {
    return this.r.run(ctx, (s) => A.addMutedWord(s, body));
  }

  @Delete("me/muted-words/:id")
  removeMutedWord(@CurrentCtx() ctx: Ctx, @Param("id", id) wordId: string) {
    return this.r.run(ctx, (s) => A.removeMutedWord(s, wordId));
  }

  @Get("me/reports")
  reports(@CurrentCtx() ctx: Ctx) {
    return this.r.run(ctx, (s) => A.myReports(s));
  }

  @Post("reports")
  report(@CurrentCtx() ctx: Ctx, @Body(new ZodPipe(reportSchema)) body: z.output<typeof reportSchema>) {
    return this.r.run(ctx, (s) => A.createReport(s, body));
  }

  // ------------------------------------------------------------------ notifications
  @Get("notifications")
  notifications(@CurrentCtx() ctx: Ctx, @Query(new ZodPipe(cursorQ.extend({ tab: z.enum(["all", "mentions"]).default("all") }))) q: { cursor?: string; tab: "all" | "mentions" }) {
    return this.r.run(ctx, (s) => N.listNotifications(s, { tab: q.tab, cursor: q.cursor }));
  }

  @Post("notifications/read")
  read(@CurrentCtx() ctx: Ctx, @Body(new ZodPipe(z.object({ upTo: z.string().datetime().optional() }))) body: { upTo?: string }) {
    return this.r.run(ctx, async (s) => {
      await N.markNotificationsRead(s, body.upTo);
      return A.badges(s);
    });
  }
}
