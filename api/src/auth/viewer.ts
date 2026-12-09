/**
 * Who is making this request, decided on the server for every request (rule 2):
 *
 *   guest              no session
 *   onboarding         signed in with WorkOS, no profile yet
 *   needs_age          a profile from before age checks: must enter a date of birth first
 *   under_minimum_age  under 13: can only sign out
 *   locked             13-17 without a parent's or guardian's consent: can only ask for it
 *   member             full access
 *
 * An app sends its token as "Authorization: Bearer"; the web app has the session cookie. A token
 * only works for its own kind. A suspended profile's sessions all end, and the request is refused.
 */
import { Inject, Injectable } from "@nestjs/common";
import type { Request } from "express";
import { desc, eq } from "drizzle-orm";
import { CLOCK, DB, WORKSPACE_ID } from "../app.tokens";
import { ADULT_AGE, MINIMUM_AGE, ageOn } from "../accounts/age";
import { ApiError, forbidden, sessionEnded, signInRequired } from "../common/api-error";
import type { Db } from "../db/client";
import { accountConsent, accountPrivate, apiSession, user } from "../db/schema";
import { withActor } from "../db/tx";
import { bearerToken, readCookie, SESSION_COOKIE } from "./cookies";
import { SessionService, type SessionInfo, type SessionKind } from "./sessions.service";

export type ViewerKind = "guest" | "onboarding" | "needs_age" | "under_minimum_age" | "locked" | "member";

export interface Profile {
  id: string;
  handle: string;
  displayName: string;
  age: number | null;
}

/** The viewer at one stage (distributes over a union of stages). */
export type ViewerAt<K extends ViewerKind> = K extends "guest"
  ? { kind: "guest" }
  : K extends "onboarding"
    ? { kind: "onboarding"; session: SessionInfo; token: string }
    : { kind: K; session: SessionInfo; token: string; profile: Profile };

export type Viewer = ViewerAt<ViewerKind>;

export type SignedIn = Exclude<Viewer, { kind: "guest" }>;
export type WithProfile = Extract<Viewer, { profile: Profile }>;

/** The session token a request carries, and its kind. */
export function presentedToken(req: Request): { token: string; kind: SessionKind } | null {
  const bearer = bearerToken(req);
  if (bearer) return { token: bearer, kind: "app" };
  const cookie = readCookie(req, SESSION_COOKIE);
  return cookie ? { token: cookie, kind: "web" } : null;
}

export const suspendedError = () => forbidden("ACCOUNT_SUSPENDED", "This account is suspended.");

@Injectable()
export class ViewerService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(WORKSPACE_ID) private readonly workspaceId: string,
    @Inject(CLOCK) private readonly now: () => number,
    @Inject(SessionService) private readonly sessions: SessionService,
  ) {}

  async resolve(req: Request): Promise<Viewer> {
    const presented = presentedToken(req);
    if (!presented) return { kind: "guest" };
    const session = await this.sessions.resolve(presented.token, presented.kind);
    if (!session) throw sessionEnded();
    const { token } = presented;
    if (!session.userId) return { kind: "onboarding", session, token };

    const userId = session.userId;
    const facts = await withActor(this.db, { workspaceId: this.workspaceId, userId }, async (tx) => {
      const [u] = await tx.select({ handle: user.handle, displayName: user.displayName, suspended: user.suspended }).from(user).where(eq(user.id, userId)).limit(1);
      const [p] = await tx.select({ birthDate: accountPrivate.birthDate }).from(accountPrivate).where(eq(accountPrivate.userId, userId)).limit(1);
      const [c] = await tx
        .select({ granted: accountConsent.granted })
        .from(accountConsent)
        .where(eq(accountConsent.childId, userId))
        .orderBy(desc(accountConsent.createdAt), desc(accountConsent.id))
        .limit(1);
      if (u?.suspended) await tx.delete(apiSession).where(eq(apiSession.userId, userId));
      return { u, p, c };
    });
    if (!facts.u) throw sessionEnded();
    if (facts.u.suspended) throw suspendedError();

    const age = facts.p ? ageOn(facts.p.birthDate, this.now()) : null;
    const profile: Profile = { id: userId, handle: facts.u.handle, displayName: facts.u.displayName, age };
    const kind: ViewerKind =
      age === null ? "needs_age" : age < MINIMUM_AGE ? "under_minimum_age" : age < ADULT_AGE && !facts.c?.granted ? "locked" : "member";
    return { kind, session, token, profile };
  }

  /** Anyone signed in (any stage). */
  async signedIn(req: Request): Promise<SignedIn> {
    const v = await this.resolve(req);
    if (v.kind === "guest") throw signInRequired();
    return v;
  }

  /** Signed in at exactly one of these stages. */
  async require<K extends ViewerKind>(req: Request, ...kinds: K[]): Promise<ViewerAt<K>> {
    const v = await this.resolve(req);
    if (v.kind === "guest") throw signInRequired();
    if (!(kinds as ViewerKind[]).includes(v.kind)) throw stageError(v.kind);
    return v as ViewerAt<K>;
  }

  /** Full access. */
  member(req: Request): Promise<ViewerAt<"member">> {
    return this.require(req, "member");
  }
}

/** Why someone at this stage can't do something yet (the app uses the code to show the right screen). */
function stageError(kind: ViewerKind): ApiError {
  switch (kind) {
    case "onboarding":
      return forbidden("ONBOARDING_REQUIRED", "Finish setting up your profile to do that.");
    case "needs_age":
      return forbidden("AGE_REQUIRED", "Enter your date of birth first.");
    case "under_minimum_age":
      return forbidden("UNDER_MINIMUM_AGE", `You need to be at least ${MINIMUM_AGE} to use iSchoolie.`);
    case "locked":
      return forbidden("GUARDIAN_CONSENT_REQUIRED", "A parent or guardian needs to give consent first.");
    default:
      return forbidden("NOT_ALLOWED", "You can't do that.");
  }
}
