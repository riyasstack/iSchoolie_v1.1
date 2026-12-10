/**
 * Demo mode's own routes (APP_MODE=demo), at the old API's paths under /v1:
 *
 *   GET  /v1/session/start?next=/path  a link the web app opens: new demo, cookie, back to the web app
 *   POST /v1/session/start             the same from a script (answers {ok: true} and sets the cookie)
 *   POST /v1/app/demo                  the mobile app's demo: answers {token} for "Authorization: Bearer"
 *   DELETE /v1/app/session             the mobile app leaves its demo
 *   GET  /v1/session/identities        the people you can act as
 *   POST /v1/session/actor {handle}    act as one of them
 *   POST /v1/session/reset {confirm: "RESET"}  start this demo over
 *
 * In live mode none of these exist (unknown route): sign-in is /v1/auth/*.
 */
import { Body, Controller, Delete, Get, HttpCode, Inject, Post, Query, Req, Res } from "@nestjs/common";
import type { Request, Response } from "express";
import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";
import { Allow, CurrentCtx, type Ctx } from "../auth/access";
import { clientIp } from "../auth/client-ip";
import { bearerToken, setDemoCookie } from "../auth/cookies";
import { ApiError } from "../common/api-error";
import { Raw } from "../common/envelope";
import { ZodPipe } from "../common/zod.pipe";
import * as t from "../db/schema";
import { toUserDTO, userColumns, userWith } from "../social/graph";
import { Runner } from "../social/scope";
import { DEMO_SESSION_TTL_DAYS, DEMO_WEB, DemoService } from "./demo.service";

/** The cookie lasts as long as an unused session (each use extends the session itself). */
const COOKIE_MS = DEMO_SESSION_TTL_DAYS * 86_400_000;

export interface DemoWebConfig {
  /** The web app, where GET /v1/session/start sends people back to. */
  webAppUrl: string;
  /** Behind Cloudflare: the visitor's address comes from CF-Connecting-IP. */
  trustCloudflare: boolean;
}

/** Where to go after starting a demo: a path on the web app, never another site or the API. */
function safeNext(next: unknown): string {
  if (typeof next !== "string" || !next.startsWith("/") || next.startsWith("//") || next.startsWith("/\\") || next.startsWith("/api/") || next.startsWith("/v1/")) return "/home";
  return next.slice(0, 1000);
}

@Controller()
export class DemoRoutes {
  constructor(
    @Inject(DemoService) private readonly demo: DemoService,
    @Inject(Runner) private readonly r: Runner,
    @Inject(DEMO_WEB) private readonly web: DemoWebConfig,
  ) {}

  private ip(req: Request) {
    return clientIp(req, this.web.trustCloudflare);
  }

  @Get("session/start")
  @Allow("public")
  @Raw()
  async startLink(@Req() req: Request, @Res() res: Response, @Query("next") next: unknown) {
    // Only a link the person opened may start a demo this way (not an image or script on another site).
    const dest = req.headers["sec-fetch-dest"];
    if (dest && dest !== "document") throw new ApiError("FORBIDDEN", "Invalid request.");
    res.setHeader("cache-control", "no-store");
    try {
      const { token } = await this.demo.provision(this.ip(req));
      setDemoCookie(res, token, COOKIE_MS);
      res.redirect(303, `${this.web.webAppUrl}${safeNext(next)}`);
    } catch (e) {
      if (e instanceof ApiError && e.code === "RATE_LIMITED") return res.redirect(303, `${this.web.webAppUrl}/offline?reason=rate_limited`);
      throw e;
    }
  }

  @Post("session/start")
  @Allow("public")
  @HttpCode(200)
  async start(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const { token } = await this.demo.provision(this.ip(req));
    setDemoCookie(res, token, COOKIE_MS);
    return { ok: true };
  }

  @Post("app/demo")
  @Allow("public")
  @HttpCode(200)
  async appDemo(@Req() req: Request) {
    return { token: (await this.demo.provision(this.ip(req))).token };
  }

  @Delete("app/session")
  @Allow("public")
  async appEnd(@Req() req: Request) {
    await this.demo.end(bearerToken(req));
    return { ok: true };
  }

  @Get("session/identities")
  identities(@CurrentCtx() ctx: Ctx) {
    return this.r.run(ctx, async (s) => {
      const users = await s.tx.query.user.findMany({
        where: and(eq(t.user.workspaceId, ctx.workspace.id), eq(t.user.isSeedActor, true), eq(t.user.suspended, false)),
        columns: { ...userColumns, bio: true },
        with: userWith,
        orderBy: asc(t.user.handleLower),
      });
      return users.map((u) => ({ ...toUserDTO(u), current: u.id === ctx.actor.id }));
    });
  }

  @Post("session/actor")
  @HttpCode(200)
  actor(@CurrentCtx() ctx: Ctx, @Body(new ZodPipe(z.object({ handle: z.string().min(1).max(30) }))) b: { handle: string }) {
    if (!ctx.demo) throw new ApiError("FORBIDDEN", "Actor switching is a demo-only control.");
    return this.demo.switchActor(ctx.demo.sessionHash, ctx.workspace.id, b.handle);
  }

  @Post("session/reset")
  @HttpCode(200)
  async reset(@CurrentCtx() ctx: Ctx, @Body(new ZodPipe(z.object({ confirm: z.literal("RESET") }))) _b: unknown) {
    if (!ctx.demo) throw new ApiError("FORBIDDEN", "Reset is a demo-only control.");
    await this.demo.reset(ctx.demo.sessionHash, ctx.workspace.id);
    return { ok: true };
  }
}
