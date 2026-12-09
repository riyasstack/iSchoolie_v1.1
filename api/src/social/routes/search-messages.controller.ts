/** Search, explore and direct messages: the old API's /search, /explore, /conversations, /messages, /dm routes. */
import { Body, Controller, Delete, Get, Inject, Param, Patch, Post, Put, Query } from "@nestjs/common";
import { z } from "zod";
import { messageSchema } from "@ischoolie/shared/schemas";
import { Allow, CurrentCtx, type Ctx } from "../../auth/access";
import { ZodPipe } from "../../common/zod.pipe";
import { Runner } from "../scope";
import * as M from "../messages";
import * as Q from "../search";
import { cursorQ, id } from "./core.controller";

const searchQ = cursorQ.extend({ q: z.string().max(500).default(""), f: z.enum(["top", "live", "user", "image", "video"]).default("top") });
const savedBody = z.object({ query: z.string().max(200) });
const handleList = z.object({ handles: z.array(z.string().min(1).max(30)).min(1).max(50), name: z.string().max(50).nullable().optional() });
const conversationPatch = z.object({ name: z.string().max(200).nullable().optional(), muted: z.boolean().optional(), draft: z.string().max(20000).optional() });
const messagesQ = z.object({ before: z.string().datetime().optional(), after: z.string().datetime().optional() });

@Controller()
export class SearchRoutes {
  constructor(@Inject(Runner) private readonly r: Runner) {}

  @Get("search")
  @Allow("guest")
  search(@CurrentCtx() ctx: Ctx, @Query(new ZodPipe(searchQ)) q: z.output<typeof searchQ>) {
    return this.r.run(ctx, async (s) => {
      if (!q.cursor && q.q.trim() && ctx.member) await Q.recordRecentSearch(s, q.q);
      if (q.f === "user") return Q.searchPeople(s, q.q, q.cursor);
      return Q.searchPosts(s, q.q, q.f, q.cursor);
    });
  }

  @Get("search/typeahead")
  @Allow("guest")
  typeahead(@CurrentCtx() ctx: Ctx, @Query(new ZodPipe(z.object({ q: z.string().max(100).default("") }))) q: { q: string }) {
    return this.r.run(ctx, (s) => Q.typeahead(s, q.q));
  }

  @Get("search/history")
  history(@CurrentCtx() ctx: Ctx) {
    return this.r.run(ctx, (s) => Q.searchHistory(s));
  }

  @Delete("search/history")
  clearHistory(@CurrentCtx() ctx: Ctx) {
    return this.r.run(ctx, (s) => Q.clearRecentSearches(s));
  }

  @Delete("search/history/:id")
  clearOne(@CurrentCtx() ctx: Ctx, @Param("id", id) searchId: string) {
    return this.r.run(ctx, (s) => Q.clearRecentSearches(s, searchId));
  }

  @Put("search/saved")
  save(@CurrentCtx() ctx: Ctx, @Body(new ZodPipe(savedBody)) body: { query: string }) {
    return this.r.run(ctx, (s) => Q.saveSearch(s, body.query, true));
  }

  @Delete("search/saved")
  unsave(@CurrentCtx() ctx: Ctx, @Body(new ZodPipe(savedBody)) body: { query: string }) {
    return this.r.run(ctx, (s) => Q.saveSearch(s, body.query, false));
  }

  @Get("explore/trends")
  @Allow("guest")
  trends(@CurrentCtx() ctx: Ctx, @Query(new ZodPipe(z.object({ category: z.string().max(40).optional() }))) q: { category?: string }) {
    return this.r.run(ctx, (s) => Q.trends(s, q.category));
  }
}

@Controller()
export class MessageRoutes {
  constructor(@Inject(Runner) private readonly r: Runner) {}

  @Get("conversations")
  list(@CurrentCtx() ctx: Ctx, @Query(new ZodPipe(z.object({ box: z.enum(["inbox", "requests"]).default("inbox") }))) q: { box: "inbox" | "requests" }) {
    return this.r.run(ctx, (s) => M.listConversations(s, q.box));
  }

  @Post("conversations")
  start(@CurrentCtx() ctx: Ctx, @Body(new ZodPipe(handleList)) body: z.output<typeof handleList>) {
    return this.r.run(ctx, (s) => M.startConversation(s, body.handles, body.name));
  }

  @Get("conversations/:id")
  get(@CurrentCtx() ctx: Ctx, @Param("id", id) cid: string) {
    return this.r.run(ctx, (s) => M.conversationDTO(s, cid));
  }

  @Patch("conversations/:id")
  update(@CurrentCtx() ctx: Ctx, @Param("id", id) cid: string, @Body(new ZodPipe(conversationPatch)) body: z.output<typeof conversationPatch>) {
    return this.r.run(ctx, (s) => M.updateConversation(s, cid, body));
  }

  @Delete("conversations/:id")
  leave(@CurrentCtx() ctx: Ctx, @Param("id", id) cid: string) {
    return this.r.run(ctx, (s) => M.leaveConversation(s, cid));
  }

  @Get("conversations/:id/messages")
  messages(@CurrentCtx() ctx: Ctx, @Param("id", id) cid: string, @Query(new ZodPipe(messagesQ)) q: z.output<typeof messagesQ>) {
    return this.r.run(ctx, (s) => M.listMessages(s, cid, q));
  }

  @Post("conversations/:id/messages")
  send(@CurrentCtx() ctx: Ctx, @Param("id", id) cid: string, @Body(new ZodPipe(messageSchema)) body: z.output<typeof messageSchema>) {
    return this.r.run(ctx, (s) => M.sendMessage(s, cid, body));
  }

  @Post("conversations/:id/read")
  read(@CurrentCtx() ctx: Ctx, @Param("id", id) cid: string) {
    return this.r.run(ctx, (s) => M.markRead(s, cid));
  }

  @Post("conversations/:id/typing")
  typing(@CurrentCtx() ctx: Ctx, @Param("id", id) cid: string) {
    return this.r.run(ctx, (s) => M.typing(s, cid));
  }

  @Post("conversations/:id/request")
  respond(@CurrentCtx() ctx: Ctx, @Param("id", id) cid: string, @Body(new ZodPipe(z.object({ action: z.enum(["accept", "delete"]) }))) body: { action: "accept" | "delete" }) {
    return this.r.run(ctx, (s) => M.respondToRequest(s, cid, body.action));
  }

  @Post("conversations/:id/members")
  addMembers(@CurrentCtx() ctx: Ctx, @Param("id", id) cid: string, @Body(new ZodPipe(handleList)) body: z.output<typeof handleList>) {
    return this.r.run(ctx, (s) => M.addMembers(s, cid, body.handles));
  }

  @Delete("conversations/:id/members/:handle")
  removeMember(@CurrentCtx() ctx: Ctx, @Param("id", id) cid: string, @Param("handle") handle: string) {
    return this.r.run(ctx, (s) => M.removeMember(s, cid, handle));
  }

  @Get("conversations/:id/media")
  media(@CurrentCtx() ctx: Ctx, @Param("id", id) cid: string) {
    return this.r.run(ctx, (s) => M.sharedMedia(s, cid));
  }

  @Delete("messages/:id")
  hide(@CurrentCtx() ctx: Ctx, @Param("id", id) mid: string) {
    return this.r.run(ctx, (s) => M.hideMessageForMe(s, mid));
  }

  @Put("messages/:id/reaction")
  react(@CurrentCtx() ctx: Ctx, @Param("id", id) mid: string, @Body(new ZodPipe(z.object({ emoji: z.string().max(16).nullable() }))) body: { emoji: string | null }) {
    return this.r.run(ctx, (s) => M.setReaction(s, mid, body.emoji));
  }

  @Get("dm/recipients")
  recipients(@CurrentCtx() ctx: Ctx, @Query(new ZodPipe(z.object({ q: z.string().max(50).default("") }))) q: { q: string }) {
    return this.r.run(ctx, (s) => M.searchRecipients(s, q.q));
  }
}
