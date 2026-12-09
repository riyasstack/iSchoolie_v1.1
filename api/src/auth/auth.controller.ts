/**
 * Signing in and out.
 *
 * Web:  GET /v1/auth/login → WorkOS → GET /v1/auth/callback → session cookie → back to the web app.
 * App:  the app makes a PKCE verifier and opens GET /v1/auth/app with its challenge → WorkOS →
 *       GET /v1/auth/callback → the app's own address with a one-time code → the app sends
 *       POST /v1/auth/app/token { code, verifier } and gets its session token.
 *
 * Every sign-in also runs PKCE between us and WorkOS, and a short-lived cookie ties it to the
 * browser that started it, so nobody can finish a sign-in in someone else's browser.
 */
import { Body, Controller, Get, HttpCode, Inject, Post, Query, Req, Res } from "@nestjs/common";
import type { Request, Response } from "express";
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { AUTH_CONFIG } from "../app.tokens";
import { ADULT_AGE } from "../accounts/age";
import { ApiError, invalid } from "../common/api-error";
import { ZodPipe } from "../common/zod.pipe";
import type { AuthConfig } from "../config/env";
import { clientIp } from "./client-ip";
import { clearSessionCookie, clearSignInCookie, readCookie, setSessionCookie, setSignInCookie, SIGN_IN_COOKIE } from "./cookies";
import { RateLimiter } from "./rate-limit";
import { SessionService } from "./sessions.service";
import { STORE, type KeyValueStore } from "./store";
import { hashToken, isPkceChallenge, isPkceVerifier, newToken, pkceChallenge } from "./tokens";
import { presentedToken, ViewerService } from "./viewer";
import { WORKOS, type WorkosPort } from "./workos";

const SIGN_IN_SECONDS = 600;

type Pending =
  | { kind: "web"; verifier: string; next: string }
  | { kind: "app"; verifier: string; challenge: string; appState: string; redirect: string };

/** A path inside the web app to return to: same site only ("/x", never "//x" or "/\x"). */
const nextPath = z
  .string()
  .max(500)
  .regex(/^\/(?![/\\])[^\s\\]*$/, "must be a path in the web app")
  .default("/");
const screen = z.enum(["sign-in", "sign-up"]).optional();

const loginQuery = z.strictObject({ next: nextPath, screen });
const appQuery = z.strictObject({
  challenge: z.string().refine(isPkceChallenge, "must be an S256 PKCE challenge"),
  state: z.string().regex(/^[A-Za-z0-9_-]{16,200}$/, "must be 16-200 URL-safe characters"),
  redirect: z.string().max(500),
  screen,
});
const callbackQuery = z.object({
  code: z.string().max(500).optional(),
  state: z.string().max(200).optional(),
  error: z.string().max(200).optional(),
});
const tokenBody = z.strictObject({
  code: z.string().regex(/^[A-Za-z0-9_-]{43}$/, "invalid code"),
  verifier: z.string().refine(isPkceVerifier, "must be a PKCE verifier"),
});

function sameText(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

@Controller("auth")
export class AuthController {
  constructor(
    @Inject(AUTH_CONFIG) private readonly config: AuthConfig,
    @Inject(WORKOS) private readonly workos: WorkosPort,
    @Inject(STORE) private readonly store: KeyValueStore,
    @Inject(RateLimiter) private readonly limits: RateLimiter,
    @Inject(SessionService) private readonly sessions: SessionService,
  ) {}

  private ip(req: Request) {
    return clientIp(req, this.config.trustCloudflare);
  }

  private async start(res: Response, pending: Pending, screenHint: "sign-in" | "sign-up" | undefined) {
    const state = newToken();
    await this.store.put(`signin:${hashToken(state)}`, JSON.stringify(pending), SIGN_IN_SECONDS);
    setSignInCookie(res, state, SIGN_IN_SECONDS * 1000);
    res.setHeader("Cache-Control", "no-store");
    res.redirect(302, this.workos.authorizationUrl({ state, codeChallenge: pkceChallenge(pending.verifier), ...(screenHint ? { screenHint } : {}) }));
  }

  /** Web sign-in: off to WorkOS, then back to `next` in the web app. */
  @Get("login")
  async login(@Req() req: Request, @Res() res: Response, @Query(new ZodPipe(loginQuery)) q: z.output<typeof loginQuery>) {
    await this.limits.check("signInStart", this.ip(req));
    await this.start(res, { kind: "web", verifier: newToken(), next: q.next }, q.screen);
  }

  /** App sign-in: the app's PKCE challenge, its own state, and one of the allowed return addresses. */
  @Get("app")
  async app(@Req() req: Request, @Res() res: Response, @Query(new ZodPipe(appQuery)) q: z.output<typeof appQuery>) {
    await this.limits.check("signInStart", this.ip(req));
    if (!this.config.appRedirectUris.includes(q.redirect)) throw invalid("That return address isn't allowed.");
    await this.start(res, { kind: "app", verifier: newToken(), challenge: q.challenge, appState: q.state, redirect: q.redirect }, q.screen);
  }

  /** WorkOS sends the browser back here. */
  @Get("callback")
  async callback(@Req() req: Request, @Res() res: Response, @Query(new ZodPipe(callbackQuery)) q: z.output<typeof callbackQuery>) {
    res.setHeader("Cache-Control", "no-store");
    clearSignInCookie(res);
    const toWeb = (error: string) => res.redirect(303, `${this.config.webAppUrl}/login?error=${error}`);
    await this.limits.check("signInCallback", this.ip(req));

    // The sign-in must have started in this same browser, and each one finishes once.
    const cookie = readCookie(req, SIGN_IN_COOKIE);
    if (!q.state || !cookie || !sameText(cookie, q.state)) return toWeb("expired");
    const raw = await this.store.take(`signin:${hashToken(q.state)}`);
    if (!raw) return toWeb("expired");
    const pending = JSON.parse(raw) as Pending;

    const fail = (error: string) => {
      if (pending.kind === "web") return toWeb(error);
      const to = new URL(pending.redirect);
      to.searchParams.set("error", error);
      to.searchParams.set("state", pending.appState);
      return res.redirect(303, to.toString());
    };
    if (q.error || !q.code) return fail("cancelled");

    let account;
    try {
      account = await this.workos.authenticate(q.code, pending.verifier);
    } catch {
      return fail("failed");
    }
    const userId = await this.sessions.userIdFor(account.id);
    if (userId && (await this.sessions.isSuspended(userId))) return fail("suspended");

    if (pending.kind === "web") {
      const { token, maxAgeMs } = await this.sessions.createWebSession(account, userId);
      setSessionCookie(res, token, maxAgeMs);
      return res.redirect(303, `${this.config.webAppUrl}${pending.next}`);
    }
    const code = await this.sessions.createAppCode(account, userId, pending.challenge);
    const to = new URL(pending.redirect);
    to.searchParams.set("code", code);
    to.searchParams.set("state", pending.appState);
    return res.redirect(303, to.toString());
  }

  /** The app swaps its one-time code (with the PKCE verifier only it knows) for its session token. */
  @Post("app/token")
  @HttpCode(200)
  async appToken(@Req() req: Request, @Res({ passthrough: true }) res: Response, @Body(new ZodPipe(tokenBody)) body: z.output<typeof tokenBody>) {
    await this.limits.check("appToken", this.ip(req));
    res.setHeader("Cache-Control", "no-store");
    const token = await this.sessions.exchangeAppCode(body.code, body.verifier);
    if (!token) throw new ApiError(400, "INVALID_CODE", "That sign-in has expired. Sign in again.");
    return { token };
  }

  /** Signs out this session. Returns WorkOS's sign-out page, which ends the WorkOS session too. */
  @Post("logout")
  @HttpCode(200)
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    clearSessionCookie(res);
    const presented = presentedToken(req);
    const ended = presented ? await this.sessions.revoke(presented.token) : null;
    const logoutUrl = ended?.workosSessionId ? this.workos.logoutUrl(ended.workosSessionId, this.config.webAppUrl) : null;
    return { logoutUrl };
  }
}

/** GET /v1/session: who you are and what stage you're at (the apps pick their screen from it). */
@Controller("session")
export class SessionController {
  constructor(@Inject(ViewerService) private readonly viewers: ViewerService) {}

  @Get()
  async get(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    res.setHeader("Cache-Control", "no-store");
    const v = await this.viewers.resolve(req);
    if (v.kind === "guest") return { viewer: "guest" as const };
    const account = { email: v.session.email, emailVerified: v.session.emailVerified };
    if (v.kind === "onboarding") return { viewer: v.kind, account, profile: null };
    const { id, handle, displayName, age } = v.profile;
    return { viewer: v.kind, account, profile: { id, handle, displayName, minor: age !== null && age < ADULT_AGE } };
  }
}
