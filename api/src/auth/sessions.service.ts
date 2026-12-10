/**
 * Our own sessions (brief §6): WorkOS proves who someone is once, at sign-in; after that the API
 * issues its own session. Only token hashes are stored.
 *
 *   web  HttpOnly cookie. Ends after 7 days unused, and 30 days after sign-in whatever happens.
 *   app  bearer token in the phone's keychain. Ends after 60 days unused.
 *
 * Sessions also end on sign-out, when WorkOS ends its session (sign-out elsewhere, password
 * reset; checked every 5 minutes) and while the profile is suspended (checked on every request).
 */
import { Inject, Injectable } from "@nestjs/common";
import { and, eq, sql } from "drizzle-orm";
import { DB, CLOCK, WORKSPACE_ID } from "../app.tokens";
import type { Db } from "../db/client";
import { apiSession, authIdentity, user } from "../db/schema";
import { withActor } from "../db/tx";
import { hashToken, newId, newToken, pkceChallenge } from "./tokens";
import { WORKOS, type WorkosAccount, type WorkosPort } from "./workos";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
export const LIFETIMES = {
  webIdle: 7 * DAY,
  webMax: 30 * DAY,
  appIdle: 60 * DAY,
  appCode: 5 * MINUTE,
  workosCheck: 5 * MINUTE,
  touch: 5 * MINUTE,
} as const;

export type SessionKind = "web" | "app";

export interface SessionInfo {
  id: string;
  kind: SessionKind;
  subject: string;
  email: string;
  emailVerified: boolean;
  name: string;
  userId: string | null;
  workosSessionId: string | null;
  /** When this session was created, i.e. when the person signed in (ms). */
  signedInAt: number;
}

/** Timestamps are stored as UTC without a time zone ("2026-12-09 10:00:00.000"). */
export const toDb = (ms: number) => new Date(ms).toISOString().replace("T", " ").replace("Z", "");
export const fromDb = (s: string) => Date.parse(`${s.replace(" ", "T")}Z`);

@Injectable()
export class SessionService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(WORKOS) private readonly workos: WorkosPort,
    @Inject(WORKSPACE_ID) private readonly workspaceId: string,
    @Inject(CLOCK) private readonly now: () => number,
  ) {}

  /** The profile linked to a WorkOS account, if it has one. */
  async userIdFor(subject: string): Promise<string | null> {
    const rows = await withActor(
      this.db,
      { workspaceId: this.workspaceId, userId: null },
      (tx) => tx.select({ userId: authIdentity.userId }).from(authIdentity).where(and(eq(authIdentity.provider, "workos"), eq(authIdentity.subject, subject))).limit(1),
      { authSubject: subject },
    );
    return rows[0]?.userId ?? null;
  }

  /** Whether iSchoolie has suspended this profile (it can't sign in). */
  async isSuspended(userId: string): Promise<boolean> {
    const rows = await withActor(this.db, { workspaceId: this.workspaceId, userId }, (tx) =>
      tx.select({ suspended: user.suspended }).from(user).where(eq(user.id, userId)).limit(1),
    );
    return rows[0]?.suspended ?? false;
  }

  private async insert(account: WorkosAccount, userId: string | null, values: Partial<typeof apiSession.$inferInsert> & { kind: SessionKind; expiresAt: string }) {
    await withActor(
      this.db,
      { workspaceId: this.workspaceId, userId },
      (tx) =>
        tx.insert(apiSession).values({
          id: newId(),
          workspaceId: this.workspaceId,
          subject: account.id,
          workosSessionId: account.sessionId,
          email: account.email,
          emailVerified: account.emailVerified,
          name: account.name,
          userId,
          // One clock for every session time (the API's), so expiry maths never mixes two.
          createdAt: toDb(this.now()),
          lastSeenAt: toDb(this.now()),
          lastCheckedAt: toDb(this.now()),
          ...values,
        }),
      { authSubject: account.id },
    );
  }

  /** A web session; returns the token for the cookie and how long the cookie may live. */
  async createWebSession(account: WorkosAccount, userId: string | null): Promise<{ token: string; maxAgeMs: number }> {
    const token = newToken();
    await this.insert(account, userId, { kind: "web", tokenHash: hashToken(token), expiresAt: toDb(this.now() + LIFETIMES.webIdle) });
    return { token, maxAgeMs: LIFETIMES.webMax };
  }

  /** An app sign-in waiting for its one-time code to be swapped (bound to the app's PKCE challenge). */
  async createAppCode(account: WorkosAccount, userId: string | null, challenge: string): Promise<string> {
    const code = newToken();
    const expires = toDb(this.now() + LIFETIMES.appCode);
    await this.insert(account, userId, { kind: "app", codeHash: hashToken(code), challenge, codeExpiresAt: expires, expiresAt: expires });
    return code;
  }

  /** Swaps an app's one-time code + PKCE verifier for its session token, once. */
  async exchangeAppCode(code: string, verifier: string): Promise<string | null> {
    const codeHash = hashToken(code);
    const token = newToken();
    const tokenHash = hashToken(token);
    const now = this.now();
    const done = await withActor(
      this.db,
      { workspaceId: this.workspaceId, userId: null },
      (tx) =>
        tx
          .update(apiSession)
          .set({ tokenHash, codeHash: null, challenge: null, codeExpiresAt: null, expiresAt: toDb(now + LIFETIMES.appIdle), lastSeenAt: toDb(now) })
          .where(and(eq(apiSession.codeHash, codeHash), eq(apiSession.challenge, pkceChallenge(verifier)), sql`${apiSession.codeExpiresAt} > ${toDb(now)}`))
          .returning({ id: apiSession.id }),
      { sessionCodeHash: codeHash, sessionTokenHash: tokenHash },
    );
    return done.length === 1 ? token : null;
  }

  /**
   * The live session behind a token, or null. Slides the expiry while it's used, asks WorkOS
   * every few minutes whether it ended its session, and links a session started before onboarding.
   */
  async resolve(token: string, kind: SessionKind): Promise<SessionInfo | null> {
    const tokenHash = hashToken(token);
    const now = this.now();
    const rows = await withActor(
      this.db,
      { workspaceId: this.workspaceId, userId: null },
      (tx) => tx.select().from(apiSession).where(and(eq(apiSession.tokenHash, tokenHash), sql`${apiSession.expiresAt} > ${toDb(now)}`)).limit(1),
      { sessionTokenHash: tokenHash },
    );
    const s = rows[0];
    if (!s || s.kind !== kind) return null;

    let checked = false;
    if (s.workosSessionId && now - fromDb(s.lastCheckedAt) > LIFETIMES.workosCheck) {
      let revoked = false;
      try {
        revoked = await this.workos.sessionRevoked(s.subject, s.workosSessionId);
        checked = true;
      } catch {
        // WorkOS unreachable: keep the session and ask again next time.
      }
      if (revoked) {
        await this.revoke(token);
        return null;
      }
    }

    let userId = s.userId;
    if (!userId) userId = await this.userIdFor(s.subject);

    if (checked || userId !== s.userId || now - fromDb(s.lastSeenAt) > LIFETIMES.touch) {
      const expiresAt = kind === "web" ? Math.min(now + LIFETIMES.webIdle, fromDb(s.createdAt) + LIFETIMES.webMax) : now + LIFETIMES.appIdle;
      await withActor(
        this.db,
        { workspaceId: this.workspaceId, userId },
        (tx) =>
          tx
            .update(apiSession)
            .set({ lastSeenAt: toDb(now), expiresAt: toDb(expiresAt), ...(checked ? { lastCheckedAt: toDb(now) } : {}), ...(userId !== s.userId ? { userId } : {}) })
            .where(eq(apiSession.id, s.id)),
        { sessionTokenHash: tokenHash },
      );
    }
    return { id: s.id, kind: s.kind as SessionKind, subject: s.subject, email: s.email, emailVerified: s.emailVerified, name: s.name, userId, workosSessionId: s.workosSessionId, signedInAt: fromDb(s.createdAt) };
  }

  /** Ends the session behind this token (sign-out). Returns it, for the WorkOS sign-out link. */
  async revoke(token: string): Promise<{ workosSessionId: string | null } | null> {
    const tokenHash = hashToken(token);
    const rows = await withActor(
      this.db,
      { workspaceId: this.workspaceId, userId: null },
      (tx) => tx.delete(apiSession).where(eq(apiSession.tokenHash, tokenHash)).returning({ workosSessionId: apiSession.workosSessionId }),
      { sessionTokenHash: tokenHash },
    );
    return rows[0] ?? null;
  }
}
