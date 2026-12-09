/**
 * Creating a profile (onboarding) and recording a date of birth.
 *
 * Onboarding needs a confirmed email address, a username that follows the shared rules (the app
 * checks the same ones), a name, and a date of birth. Under 13 is refused and nothing is stored.
 */
import { Inject, Injectable } from "@nestjs/common";
import { eq } from "drizzle-orm";
import { NAME_MAX, graphemeLength, validateHandle } from "@ischoolie/shared/text";
import { CLOCK, DB, WORKSPACE_ID } from "../app.tokens";
import { ApiError, conflict, forbidden, invalid } from "../common/api-error";
import type { Db } from "../db/client";
import { accountPrivate, apiSession, authIdentity, preferences, user } from "../db/schema";
import { withActor } from "../db/tx";
import { RateLimiter } from "../auth/rate-limit";
import { hashToken, newId } from "../auth/tokens";
import { toDb } from "../auth/sessions.service";
import type { ViewerAt } from "../auth/viewer";
import { MINIMUM_AGE, ageOn, birthDateProblem } from "./age";

export const PROVIDER = "workos";

const tooYoung = () => forbidden("UNDER_MINIMUM_AGE", `You need to be at least ${MINIMUM_AGE} to use iSchoolie.`);
const handleTaken = () => conflict("That username has been taken. Please choose another.");

/** Postgres unique-constraint violation, possibly wrapped by Drizzle. */
function isUniqueViolation(e: unknown): boolean {
  for (let x = e as { code?: string; cause?: unknown } | undefined, i = 0; x && i < 5; x = x.cause as typeof x, i++) {
    if (x.code === "23505") return true;
  }
  return false;
}

@Injectable()
export class AccountsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(WORKSPACE_ID) private readonly workspaceId: string,
    @Inject(CLOCK) private readonly now: () => number,
    @Inject(RateLimiter) private readonly limits: RateLimiter,
  ) {}

  async handleAvailable(handle: string): Promise<{ available: boolean; reason: string | null }> {
    const problem = validateHandle(handle);
    if (problem) return { available: false, reason: problem };
    const rows = await withActor(this.db, { workspaceId: this.workspaceId, userId: null }, (tx) =>
      tx.select({ id: user.id }).from(user).where(eq(user.handleLower, handle.toLowerCase())).limit(1),
    );
    return rows.length ? { available: false, reason: "That username has been taken." } : { available: true, reason: null };
  }

  async onboard(v: ViewerAt<"onboarding">, input: { handle: string; displayName: string; birthDate: string }) {
    await this.limits.check("onboarding", v.session.subject);
    // WorkOS normally won't finish a sign-in before the address is confirmed; enforce it here too.
    if (!v.session.emailVerified) {
      throw forbidden("EMAIL_NOT_VERIFIED", "Confirm your email address first: sign out, sign in again and enter the code we email you.");
    }
    const handle = input.handle.trim();
    const handleProblem = validateHandle(handle);
    if (handleProblem) throw invalid(handleProblem);
    const displayName = input.displayName.replace(/\s+/g, " ").trim();
    if (graphemeLength(displayName) < 1 || graphemeLength(displayName) > NAME_MAX) throw invalid(`Name must be 1–${NAME_MAX} characters.`);
    const now = this.now();
    const dateProblem = birthDateProblem(input.birthDate, now);
    if (dateProblem) throw invalid(dateProblem);
    if (ageOn(input.birthDate, now) < MINIMUM_AGE) throw tooYoung();

    const userId = newId();
    try {
      await withActor(
        this.db,
        { workspaceId: this.workspaceId, userId },
        async (tx) => {
          const existing = await tx.select({ id: authIdentity.id }).from(authIdentity).where(eq(authIdentity.subject, v.session.subject)).limit(1);
          if (existing.length) throw conflict("This account already has a profile.");
          await tx.insert(user).values({ id: userId, workspaceId: this.workspaceId, handle, handleLower: handle.toLowerCase(), displayName, isSeedActor: false });
          await tx.insert(preferences).values({ userId, workspaceId: this.workspaceId, updatedAt: new Date(now) });
          await tx.insert(authIdentity).values({ id: newId(), provider: PROVIDER, subject: v.session.subject, userId, email: v.session.email || null });
          await tx.insert(accountPrivate).values({ userId, workspaceId: this.workspaceId, birthDate: input.birthDate });
          await tx.update(apiSession).set({ userId }).where(eq(apiSession.id, v.session.id));
        },
        { authSubject: v.session.subject, sessionTokenHash: hashToken(v.token) },
      );
    } catch (e) {
      if (e instanceof ApiError) throw e;
      if (isUniqueViolation(e)) throw handleTaken();
      throw e;
    }
    return { handle };
  }

  /** A profile from before age checks records its date of birth, once. */
  async recordAge(userId: string, birthDate: string) {
    const now = this.now();
    const problem = birthDateProblem(birthDate, now);
    if (problem) throw invalid(problem);
    try {
      await withActor(this.db, { workspaceId: this.workspaceId, userId }, (tx) =>
        tx.insert(accountPrivate).values({ userId, workspaceId: this.workspaceId, birthDate }),
      );
    } catch (e) {
      if (isUniqueViolation(e)) throw conflict("Your date of birth is already recorded.");
      throw e;
    }
    // Kept, so the account stays closed instead of the date being tried again.
    if (ageOn(birthDate, now) < MINIMUM_AGE) throw tooYoung();
    return { recorded: true };
  }
}
