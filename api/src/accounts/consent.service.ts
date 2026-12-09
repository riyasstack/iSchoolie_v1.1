/**
 * Parent or guardian consent for members aged 13-17 (decision 1: locked until consent).
 *
 * The child makes a one-time code (valid 7 days) and gives it to their parent or guardian, who
 * signs in with their own adult account and enters it. Only the latest record counts; a guardian
 * who consented can withdraw, which locks the account again. The database itself enforces who
 * may record what (drizzle/0003_accounts_security.sql).
 *
 * The guardian's adulthood is their own declared date of birth: see docs/AUTH.md.
 */
import { Inject, Injectable } from "@nestjs/common";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { CLOCK, DB, WORKSPACE_ID } from "../app.tokens";
import { ApiError, conflict, invalid } from "../common/api-error";
import type { Db } from "../db/client";
import { accountConsent, guardianConsentRequest, user } from "../db/schema";
import { withActor } from "../db/tx";
import { RateLimiter } from "../auth/rate-limit";
import { fromDb, toDb } from "../auth/sessions.service";
import { hashHumanCode, newHumanCode, newId } from "../auth/tokens";
import type { WithProfile } from "../auth/viewer";
import { ADULT_AGE, CONSENT_VERSION } from "./age";

export const CONSENT_CODE_MS = 7 * 24 * 60 * 60 * 1000;
export const RELATIONSHIPS = ["parent", "guardian"] as const;

const badCode = () => new ApiError(400, "INVALID_CODE", "That code isn't valid. Check it, or ask for a new one.");

@Injectable()
export class ConsentService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(WORKSPACE_ID) private readonly workspaceId: string,
    @Inject(CLOCK) private readonly now: () => number,
    @Inject(RateLimiter) private readonly limits: RateLimiter,
  ) {}

  /** A locked child makes a code for their guardian. Their older unused codes stop working. */
  async createCode(childId: string) {
    await this.limits.check("consentCode", childId, "Too many codes. Wait an hour and try again.");
    const code = newHumanCode();
    const expiresAt = toDb(this.now() + CONSENT_CODE_MS);
    await withActor(this.db, { workspaceId: this.workspaceId, userId: childId }, async (tx) => {
      await tx.delete(guardianConsentRequest).where(and(eq(guardianConsentRequest.childId, childId), isNull(guardianConsentRequest.usedAt)));
      await tx.insert(guardianConsentRequest).values({ id: newId(), workspaceId: this.workspaceId, childId, codeHash: hashHumanCode(code), expiresAt });
    });
    return { code, expiresAt: new Date(fromDb(expiresAt)).toISOString() };
  }

  /** An adult member enters a child's code and consents. */
  async accept(guardian: WithProfile, code: string, relationship: (typeof RELATIONSHIPS)[number]) {
    await this.limits.check("consentAccept", guardian.profile.id);
    if (guardian.profile.age === null || guardian.profile.age < ADULT_AGE) {
      throw new ApiError(403, "ADULT_REQUIRED", `Only someone ${ADULT_AGE} or older can give consent.`);
    }
    const codeHash = hashHumanCode(code);
    const now = toDb(this.now());
    return withActor(
      this.db,
      { workspaceId: this.workspaceId, userId: guardian.profile.id },
      async (tx) => {
        const [request] = await tx.select().from(guardianConsentRequest).where(eq(guardianConsentRequest.codeHash, codeHash)).limit(1);
        if (!request || request.usedAt || fromDb(request.expiresAt) <= this.now()) throw badCode();
        if (request.childId === guardian.profile.id) throw invalid("You can't give consent for yourself.");
        await tx.insert(accountConsent).values({
          id: newId(),
          workspaceId: this.workspaceId,
          childId: request.childId,
          guardianId: guardian.profile.id,
          granted: true,
          relationship,
          version: CONSENT_VERSION,
          createdAt: now,
        });
        await tx.update(guardianConsentRequest).set({ usedAt: now }).where(eq(guardianConsentRequest.id, request.id));
        const [child] = await tx.select({ handle: user.handle, displayName: user.displayName }).from(user).where(eq(user.id, request.childId)).limit(1);
        return { child: { id: request.childId, handle: child?.handle ?? "", displayName: child?.displayName ?? "" } };
      },
      { consentCodeHash: codeHash },
    );
  }

  /** A guardian who consented withdraws it; the child's account locks again. */
  async withdraw(guardianId: string, childId: string) {
    await withActor(this.db, { workspaceId: this.workspaceId, userId: guardianId }, async (tx) => {
      const [latest] = await tx
        .select({ granted: accountConsent.granted, createdAt: accountConsent.createdAt })
        .from(accountConsent)
        .where(eq(accountConsent.childId, childId))
        .orderBy(desc(accountConsent.createdAt), desc(accountConsent.id))
        .limit(1);
      const [mine] = await tx
        .select({ id: accountConsent.id })
        .from(accountConsent)
        .where(and(eq(accountConsent.childId, childId), eq(accountConsent.guardianId, guardianId), eq(accountConsent.granted, true)))
        .limit(1);
      // Rows of children you never consented for aren't visible: same answer as "nothing to withdraw".
      if (!mine) throw new ApiError(404, "NOT_FOUND", "There's no consent of yours to withdraw.");
      if (!latest?.granted) throw conflict("Consent is already withdrawn.");
      await tx.insert(accountConsent).values({
        id: newId(),
        workspaceId: this.workspaceId,
        childId,
        guardianId,
        granted: false,
        version: CONSENT_VERSION,
        // Always after the consent it withdraws (the latest record decides), even within one millisecond.
        createdAt: toDb(Math.max(this.now(), fromDb(latest.createdAt) + 1)),
      });
    });
    return { withdrawn: true };
  }

  /** Your consent status as a child, and the children you've consented for. */
  async overview(userId: string, isMinor: boolean) {
    return withActor(this.db, { workspaceId: this.workspaceId, userId }, async (tx) => {
      let asChild: { status: "granted" | "withdrawn" | "none"; pendingCodeExpiresAt: string | null } | null = null;
      if (isMinor) {
        const [latest] = await tx
          .select({ granted: accountConsent.granted })
          .from(accountConsent)
          .where(eq(accountConsent.childId, userId))
          .orderBy(desc(accountConsent.createdAt), desc(accountConsent.id))
          .limit(1);
        const [pending] = await tx
          .select({ expiresAt: guardianConsentRequest.expiresAt })
          .from(guardianConsentRequest)
          .where(and(eq(guardianConsentRequest.childId, userId), isNull(guardianConsentRequest.usedAt)))
          .orderBy(desc(guardianConsentRequest.createdAt))
          .limit(1);
        const live = pending && fromDb(pending.expiresAt) > this.now() ? new Date(fromDb(pending.expiresAt)).toISOString() : null;
        asChild = { status: latest ? (latest.granted ? "granted" : "withdrawn") : "none", pendingCodeExpiresAt: live };
      }

      const given = await tx
        .select({ childId: accountConsent.childId })
        .from(accountConsent)
        .where(and(eq(accountConsent.guardianId, userId), eq(accountConsent.granted, true)));
      const childIds = [...new Set(given.map((g) => g.childId))];
      const asGuardian: Array<{ id: string; handle: string; displayName: string; consentActive: boolean }> = [];
      if (childIds.length) {
        const kids = await tx.select({ id: user.id, handle: user.handle, displayName: user.displayName }).from(user).where(inArray(user.id, childIds));
        const history = await tx
          .select({ childId: accountConsent.childId, granted: accountConsent.granted, createdAt: accountConsent.createdAt, id: accountConsent.id })
          .from(accountConsent)
          .where(inArray(accountConsent.childId, childIds))
          .orderBy(desc(accountConsent.createdAt), desc(accountConsent.id));
        for (const k of kids) {
          const latest = history.find((h) => h.childId === k.id);
          asGuardian.push({ ...k, consentActive: !!latest?.granted });
        }
      }
      return { asChild, asGuardian };
    });
  }
}
