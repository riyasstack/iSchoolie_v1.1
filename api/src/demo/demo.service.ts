/**
 * Demo mode (APP_MODE=demo): every visitor gets a private copy of a fictional network, kept for
 * a week, which they can reset and in which they can act as any of its people. Ported from
 * web/src/server/services/workspace.ts and the demo half of web/src/server/auth/context.ts.
 *
 * Demo workspaces live in their own database (ischoolie_demo), never in the real one. Requests
 * still run as the app role with row-level security, like live ones. Only this service uses the
 * seed role (ischoolie_demo_seed, which bypasses row-level security, and can connect to the demo
 * database only): to fill, reset and delete workspaces, and to look up demo sessions.
 */
import { Inject, Injectable, Logger } from "@nestjs/common";
import { and, eq, inArray, lt, sql } from "drizzle-orm";
import { CLOCK } from "../app.tokens";
import { ApiError } from "../common/api-error";
import { RateLimiter } from "../auth/rate-limit";
import { hashToken, newToken } from "../auth/tokens";
import type { Db } from "../db/client";
import * as t from "../db/schema";
import { SEED_VERSION } from "./fixtures";
import { seedWorkspace } from "./seeder";

export const SEED_DB = Symbol("SEED_DB");
export const DEMO_CONFIG = Symbol("DEMO_CONFIG");
export const DEMO_WEB = Symbol("DEMO_WEB");

export interface DemoConfig {
  /** Days a demo workspace is kept after its last use (DEMO_RETENTION_DAYS, default 7). */
  retentionDays: number;
  /** New demo sessions per visitor address per hour (DEMO_PROVISION_LIMIT_PER_HOUR, default 20). */
  provisionLimitPerHour: number;
}

/** A demo session lasts a week after its last use. */
export const DEMO_SESSION_TTL_DAYS = 7;
/** Last-use times are written at most every 5 minutes. */
const TOUCH_INTERVAL_MS = 5 * 60 * 1000;
const DAY_MS = 86_400_000;
/** At most this many demo workspaces are being created at once, whatever the traffic. */
const GLOBAL_PROVISION_LIMIT_PER_HOUR = 2000;

export interface DemoSessionInfo {
  sessionHash: string;
  workspace: { id: string; createdAt: Date; expiresAt: Date | null };
  actor: { id: string; handle: string };
  /** Days the workspace is kept after its last use. */
  retentionDays: number;
}

const id = () => crypto.randomUUID().replace(/-/g, "");

@Injectable()
export class DemoService {
  private readonly log = new Logger("demo");

  constructor(
    @Inject(SEED_DB) private readonly db: Db,
    @Inject(DEMO_CONFIG) private readonly config: DemoConfig,
    @Inject(RateLimiter) private readonly limiter: RateLimiter,
    @Inject(CLOCK) private readonly clock: () => number,
  ) {}

  /** Creates a seeded workspace and a session in it. Returns the session token (cookie or bearer). */
  async provision(clientKey: string): Promise<{ token: string; expiresAt: Date }> {
    await this.limiter.hit(`provision:${clientKey}`, this.config.provisionLimitPerHour, 3600, "Too many new demo sessions from this network. Try again later.");
    await this.limiter.hit("provision:global", GLOBAL_PROVISION_LIMIT_PER_HOUR, 3600, "The demo is busy. Try again in a few minutes.");
    const started = this.clock();
    const now = new Date(started);
    const token = newToken();
    const expiresAt = new Date(started + DEMO_SESSION_TTL_DAYS * DAY_MS);
    await this.db.transaction(async (tx) => {
      const ws = await this.createWorkspace(tx, now);
      await tx.insert(t.demoSession).values({ tokenHash: hashToken(token), workspaceId: ws.id, actorId: ws.defaultActorId, createdAt: now, lastSeenAt: now, expiresAt });
    });
    this.log.log(`demo workspace provisioned in ${Date.now() - started} ms`);
    return { token, expiresAt };
  }

  private async createWorkspace(tx: Parameters<Parameters<Db["transaction"]>[0]>[0], now: Date) {
    const wsId = id();
    await tx.insert(t.demoWorkspace).values({
      id: wsId,
      kind: "DEMO",
      seedVersion: SEED_VERSION,
      createdAt: now,
      lastActiveAt: now,
      expiresAt: new Date(now.getTime() + this.config.retentionDays * DAY_MS),
    });
    const { defaultActorId } = await seedWorkspace(tx, wsId, now);
    return { id: wsId, defaultActorId };
  }

  /** The session a token belongs to. SESSION_REQUIRED without one, SESSION_EXPIRED once it has ended. */
  async resolve(token: string | null): Promise<DemoSessionInfo> {
    if (!token) throw new ApiError("SESSION_REQUIRED", "Start a demo session to continue.");
    const tokenHash = hashToken(token);
    const [row] = await this.db
      .select({
        expiresAt: t.demoSession.expiresAt,
        lastSeenAt: t.demoSession.lastSeenAt,
        workspaceId: t.demoWorkspace.id,
        kind: t.demoWorkspace.kind,
        createdAt: t.demoWorkspace.createdAt,
        workspaceExpiresAt: t.demoWorkspace.expiresAt,
        actorId: t.user.id,
        handle: t.user.handle,
      })
      .from(t.demoSession)
      .innerJoin(t.demoWorkspace, eq(t.demoWorkspace.id, t.demoSession.workspaceId))
      .innerJoin(t.user, eq(t.user.id, t.demoSession.actorId))
      .where(eq(t.demoSession.tokenHash, tokenHash))
      .limit(1);
    const now = this.clock();
    if (!row || row.expiresAt.getTime() < now || (row.workspaceExpiresAt && row.workspaceExpiresAt.getTime() < now)) {
      throw new ApiError("SESSION_EXPIRED", "Your demo session has expired.");
    }
    // Never true in the demo database (it has no live workspace; startup checks), kept as in the old app.
    if (row.kind !== "DEMO") throw new ApiError("FORBIDDEN", "Invalid session.");
    let workspaceExpiresAt = row.workspaceExpiresAt;
    if (now - row.lastSeenAt.getTime() > TOUCH_INTERVAL_MS) {
      const at = new Date(now);
      workspaceExpiresAt = new Date(now + this.config.retentionDays * DAY_MS);
      await this.db.transaction(async (tx) => {
        await tx.update(t.demoSession).set({ lastSeenAt: at, expiresAt: new Date(now + DEMO_SESSION_TTL_DAYS * DAY_MS) }).where(eq(t.demoSession.tokenHash, tokenHash));
        await tx.update(t.demoWorkspace).set({ lastActiveAt: at, expiresAt: workspaceExpiresAt }).where(eq(t.demoWorkspace.id, row.workspaceId));
      });
    }
    return {
      sessionHash: tokenHash,
      workspace: { id: row.workspaceId, createdAt: row.createdAt, expiresAt: workspaceExpiresAt },
      actor: { id: row.actorId, handle: row.handle },
      retentionDays: this.config.retentionDays,
    };
  }

  /** Act as another of the workspace's fictional people. */
  async switchActor(sessionHash: string, workspaceId: string, handle: string) {
    const [user] = await this.db
      .select({ id: t.user.id, handle: t.user.handle, isSeedActor: t.user.isSeedActor, suspended: t.user.suspended })
      .from(t.user)
      .where(and(eq(t.user.workspaceId, workspaceId), eq(t.user.handleLower, handle.toLowerCase())))
      .limit(1);
    if (!user || !user.isSeedActor) throw new ApiError("NOT_FOUND", "That demo identity doesn’t exist in this workspace.");
    if (user.suspended) throw new ApiError("FORBIDDEN", "Suspended fixtures can’t be used as the current actor.");
    await this.db.update(t.demoSession).set({ actorId: user.id }).where(eq(t.demoSession.tokenHash, sessionHash));
    return { handle: user.handle };
  }

  /** Replaces the session's workspace with a freshly seeded one; the old one is deleted. */
  async reset(sessionHash: string, workspaceId: string) {
    const now = new Date(this.clock());
    await this.db.transaction(async (tx) => {
      const ws = await this.createWorkspace(tx, now);
      await tx.update(t.demoSession).set({ workspaceId: ws.id, actorId: ws.defaultActorId }).where(eq(t.demoSession.tokenHash, sessionHash));
    });
    await this.deleteWorkspace(workspaceId);
  }

  /** Ends a demo session (the app's sign-out). */
  async end(token: string | null) {
    if (token) await this.db.delete(t.demoSession).where(eq(t.demoSession.tokenHash, hashToken(token)));
  }

  /** Deletes a demo workspace with everything in it: its rows, its scheduled-post jobs and its files. */
  async deleteWorkspace(workspaceId: string) {
    const [ws] = await this.db.select({ kind: t.demoWorkspace.kind }).from(t.demoWorkspace).where(eq(t.demoWorkspace.id, workspaceId)).limit(1);
    if (!ws || ws.kind !== "DEMO") return; // never deletes live data
    await this.db.transaction(async (tx) => {
      const scheduled = await tx.select({ id: t.scheduledPost.id }).from(t.scheduledPost).where(eq(t.scheduledPost.workspaceId, workspaceId));
      for (const s of scheduled) await tx.delete(t.job).where(sql`starts_with(${t.job.uniqueKey}, ${`publish:${s.id}:`})`);
      await tx.delete(t.demoWorkspace).where(eq(t.demoWorkspace.id, workspaceId));
      // Files (the StoredObject table until Phase 5 moves them to R2).
      await tx.execute(sql`DELETE FROM "StoredObject" WHERE starts_with("key", ${`ws/${workspaceId}/`})`);
    });
  }

  /** Deletes expired demo workspaces (at most `limit` per run) and expired sessions. */
  async cleanupExpired(limit = 20): Promise<number> {
    const now = new Date(this.clock());
    const expired = await this.db
      .select({ id: t.demoWorkspace.id })
      .from(t.demoWorkspace)
      .where(and(eq(t.demoWorkspace.kind, "DEMO"), lt(t.demoWorkspace.expiresAt, now)))
      .limit(limit);
    for (const w of expired) await this.deleteWorkspace(w.id);
    await this.db.delete(t.demoSession).where(lt(t.demoSession.expiresAt, now));
    return expired.length;
  }

  /** True when this database holds the real network: demo mode then refuses to start. */
  async hasLiveWorkspace(): Promise<boolean> {
    const rows = await this.db.select({ id: t.demoWorkspace.id }).from(t.demoWorkspace).where(inArray(t.demoWorkspace.kind, ["LIVE"])).limit(1);
    return rows.length > 0;
  }
}
