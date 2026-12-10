/**
 * Who may call a route, checked on the server before every handler (rule 2). Same rules as the
 * old API's dispatcher (assertViewerAllowed), extended with the Phase 3 stages:
 *
 *   @Allow("member")   the default: a member with full access
 *   @Allow("guest")    readable without signing in (the old GUEST_READ_ROUTES). Anyone who isn't
 *                      a full member reads it as a guest: no personal view, no writes.
 *   @Allow("any")      like guest, and also open to under-13 accounts (GET /session: what stage am I at)
 *   @Allow("public")   no session needed or looked at (health, sign-in)
 *
 * Demo mode (APP_MODE=demo) has no sign-in: every route but the public ones needs a demo session
 * (cookie, or bearer token from the app), whose fictional person is a full member.
 *
 * The handler receives the request's context with @Ctx(): the workspace, the person (or the
 * guest actor) and their stage. Services derive everything from it, never from input.
 */
import {
  type CanActivate,
  type ExecutionContext,
  Inject,
  Injectable,
  Optional,
  SetMetadata,
  createParamDecorator,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import type { Request } from "express";
import { ApiError } from "../common/api-error";
import { WORKSPACE_ID } from "../app.tokens";
import { DemoService, type DemoSessionInfo } from "../demo/demo.service";
import { bearerToken, DEMO_COOKIE, readCookie } from "./cookies";
import type { SessionInfo } from "./sessions.service";
import { ViewerService, type Profile, type ViewerKind } from "./viewer";

export type AccessLevel = "member" | "guest" | "any" | "public";
export const ACCESS = "isc:access";
export const Allow = (level: AccessLevel) => SetMetadata(ACCESS, level);

/** The old API's id for "nobody signed in" (GUEST_ACTOR_ID). Matches no row. */
export const GUEST_ACTOR_ID = "guest";

export interface Ctx {
  mode: "live" | "demo";
  workspace: { id: string };
  /** The person acting, or the guest actor for anyone without full access. */
  actor: { id: string; handle: string };
  /** For row-level security: the person, or null for guests. */
  userId: string | null;
  viewer: ViewerKind;
  member: boolean;
  session: SessionInfo | null;
  profile: Profile | null;
  /** Demo mode: the demo session (workspace, its expiry). Null in live mode. */
  demo: DemoSessionInfo | null;
}

export type RequestWithCtx = Request & { ctx?: Ctx };

/** Why someone can't use a members-only route yet. Codes as the old API, plus the new stages. */
function refusal(kind: ViewerKind): ApiError {
  switch (kind) {
    case "guest":
      return new ApiError("SIGN_UP_REQUIRED", "Sign up or log in to do that.");
    case "onboarding":
      return new ApiError("ONBOARDING_REQUIRED", "Finish setting up your profile to do that.");
    case "needs_age":
      return new ApiError("AGE_REQUIRED", "Enter your date of birth first.");
    case "under_minimum_age":
      return new ApiError("UNDER_MINIMUM_AGE", "You need to be at least 13 to use iSchoolie.");
    case "locked":
      return new ApiError("GUARDIAN_CONSENT_REQUIRED", "A parent or guardian needs to give consent first.");
    default:
      return new ApiError("FORBIDDEN", "You can’t do that.");
  }
}

@Injectable()
export class AccessGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Optional() @Inject(ViewerService) private readonly viewers?: ViewerService,
    @Optional() @Inject(WORKSPACE_ID) private readonly workspaceId?: string,
    @Optional() @Inject(DemoService) private readonly demo?: DemoService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const level = this.reflector.getAllAndOverride<AccessLevel>(ACCESS, [context.getHandler(), context.getClass()]) ?? "member";
    if (level === "public") return true;
    const req = context.switchToHttp().getRequest<RequestWithCtx>();
    if (this.demo) {
      const d = await this.demo.resolve(bearerToken(req) ?? readCookie(req, DEMO_COOKIE));
      req.ctx = { mode: "demo", workspace: { id: d.workspace.id }, actor: d.actor, userId: d.actor.id, viewer: "member", member: true, session: null, profile: null, demo: d };
      return true;
    }
    if (!this.viewers || !this.workspaceId) throw new ApiError("AUTH_NOT_CONFIGURED", "Sign-in isn't set up on this server.");

    const v = await this.viewers.resolve(req);
    const isMember = v.kind === "member";
    if (!isMember && (level === "member" || (level === "guest" && v.kind === "under_minimum_age"))) throw refusal(v.kind);

    const profile = "profile" in v ? v.profile : null;
    req.ctx = {
      mode: "live",
      workspace: { id: this.workspaceId },
      actor: isMember && profile ? { id: profile.id, handle: profile.handle } : { id: GUEST_ACTOR_ID, handle: "" },
      userId: isMember && profile ? profile.id : null,
      viewer: v.kind,
      member: isMember,
      session: v.kind === "guest" ? null : v.session,
      profile,
      demo: null,
    };
    return true;
  }
}

/** The request's context (set by AccessGuard). */
export const CurrentCtx = createParamDecorator((_: unknown, context: ExecutionContext): Ctx => {
  const ctx = context.switchToHttp().getRequest<RequestWithCtx>().ctx;
  if (!ctx) throw new Error("No request context: the route is public.");
  return ctx;
});
