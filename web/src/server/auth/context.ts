/**
 * Request context resolution — the single seam between "who is asking" and the
 * feature services. Services receive a RequestContext and never read user ids,
 * workspace ids, roles, or ownership from client input.
 *
 * Demo mode: an opaque, HMAC-signed, HttpOnly session cookie maps to a DemoSession
 * row (stored as a SHA-256 hash), which names the workspace and current actor.
 *
 * Live mode: WorkOS AuthKit verifies (and refreshes) the session in src/proxy.ts before the
 * request reaches any page or route; the WorkOS user is mapped to a profile in the LIVE
 * workspace (src/server/auth/auth.ts). Without a session the viewer is a read-only guest.
 * See AUTH_INTEGRATION.md.
 */
import { cookies, headers } from "next/headers";
import { prisma } from "../database/db";
import { env } from "../env";
import { AppError } from "../api/errors";
import { SESSION_COOKIE, hashToken, verifyCookie } from "@/lib/session-token";
import { signedInAccount, workosConfigured } from "./workos";
import { contextFromAccount } from "./auth";
import { bearerToken, contextFromAppToken } from "./app-session";

export interface Capabilities {
  /** Demo-only: switch between seeded identities inside this workspace. */
  switchActor: boolean;
  /** Demo-only: reset this workspace's data. */
  resetWorkspace: boolean;
}

export interface RequestContext {
  mode: "demo" | "live";
  actor: { id: string; handle: string };
  workspace: { id: string; kind: "DEMO" | "LIVE"; createdAt: Date; expiresAt: Date | null };
  capabilities: Capabilities;
  /** Demo session hash; present only in demo mode. */
  sessionHash?: string;
  /** Live mode: member (default when absent), signed-in-but-not-onboarded, or read-only guest. */
  viewer?: "member" | "onboarding" | "guest";
  /** Live mode: the signed-in account (WorkOS user id and email). */
  auth?: { subject: string; email: string | null; emailVerified: boolean; suggestion?: { displayName: string; handle: string } };
}

export { isMember } from "./viewer";

export const SESSION_TTL_DAYS = 7;
const TOUCH_INTERVAL_MS = 5 * 60 * 1000;

export async function resolveRequestContext(): Promise<RequestContext> {
  const mode = env.mode;
  // The mobile app identifies itself with a bearer token only; cookies are never a fallback.
  const bearer = bearerToken(await headers());
  if (mode === "live") return bearer ? contextFromAppToken(bearer) : resolveLiveContext();
  return resolveDemoContext(bearer);
}

/** Same as resolveRequestContext, but returns null instead of throwing for a missing/expired session. */
export async function tryResolveRequestContext(): Promise<RequestContext | null> {
  try {
    return await resolveRequestContext();
  } catch (e) {
    if (e instanceof AppError && (e.code === "SESSION_REQUIRED" || e.code === "SESSION_EXPIRED")) return null;
    throw e;
  }
}

async function resolveDemoContext(bearer: string | null): Promise<RequestContext> {
  const raw = bearer ?? (await cookies()).get(SESSION_COOKIE)?.value;
  const token = await verifyCookie(raw, env.sessionSecret);
  if (!token) throw new AppError("SESSION_REQUIRED", "Start a demo session to continue.");
  const tokenHash = await hashToken(token);
  const session = await prisma.demoSession.findUnique({
    where: { tokenHash },
    include: { workspace: true, actor: { select: { id: true, handle: true, suspended: true } } },
  });
  const now = new Date();
  if (!session || session.expiresAt < now || (session.workspace.expiresAt && session.workspace.expiresAt < now)) {
    throw new AppError("SESSION_EXPIRED", "Your demo session has expired.");
  }
  if (session.workspace.kind !== "DEMO") throw new AppError("FORBIDDEN", "Invalid session.");
  if (now.getTime() - session.lastSeenAt.getTime() > TOUCH_INTERVAL_MS) {
    const expiresAt = new Date(now.getTime() + SESSION_TTL_DAYS * 86400_000);
    const wsExpires = new Date(now.getTime() + env.retentionDays * 86400_000);
    await prisma.$transaction([
      prisma.demoSession.update({ where: { tokenHash }, data: { lastSeenAt: now, expiresAt } }),
      prisma.demoWorkspace.update({ where: { id: session.workspaceId }, data: { lastActiveAt: now, expiresAt: wsExpires } }),
    ]);
  }
  return {
    mode: "demo",
    actor: { id: session.actor.id, handle: session.actor.handle },
    workspace: {
      id: session.workspace.id,
      kind: "DEMO",
      createdAt: session.workspace.createdAt,
      expiresAt: session.workspace.expiresAt,
    },
    capabilities: { switchActor: true, resetWorkspace: true },
    sessionHash: tokenHash,
  };
}

/**
 * Live mode: verify the session and map it to a profile. Never falls back to demo mode; if
 * sign-in isn't configured, private access is refused.
 */
async function resolveLiveContext(): Promise<RequestContext> {
  // Without the WorkOS settings nobody can sign in, but the network stays readable: everyone is
  // a read-only guest (startup logs name what's missing; /signin explains it).
  if (!workosConfigured()) return contextFromAccount(null);
  return contextFromAccount(await signedInAccount());
}
