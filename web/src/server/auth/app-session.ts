/**
 * Sign-in for the mobile app (mobile/), built on the website's own WorkOS sign-in so the app
 * never holds a WorkOS secret:
 *
 *  1. The app opens /auth/app in the phone's browser with a PKCE challenge.
 *  2. The person signs in there as usual and confirms which account the app should use.
 *  3. The site redirects to the app with a one-time code (5 minutes, bound to the challenge).
 *  4. The app swaps code + verifier for a session token, sent as `Authorization: Bearer …`.
 *
 * Only hashes are stored. A session ends on sign-out, when the profile is suspended, soon after
 * its WorkOS session is revoked (password reset, log out), or when unused for too long: 60 days
 * on a phone (token in the system keychain), 7 days in a browser (token in local storage, which
 * page scripts can read), where it also ends 30 days after sign-in whatever happens.
 */
import { prisma } from "../database/db";
import type { RequestContext } from "./context";
import { AppError, forbidden, invalid } from "../api/errors";
import { rateLimit } from "../api/ratelimit";
import { isAppWebOrigin } from "../api/cors";
import { workosSessionRevoked } from "./workos";
import { hashToken, newToken } from "@/lib/session-token";

const CODE_TTL_MS = 5 * 60_000;
const DAY_MS = 86400_000;
const IDLE_MS = 60 * DAY_MS;
const WEB_IDLE_MS = 7 * DAY_MS;
const WEB_MAX_MS = 30 * DAY_MS;

/** When a session ends if it stays unused from `now` on. */
export function sessionExpiry(s: { web: boolean; createdAt: Date }, now = Date.now()): Date {
  if (!s.web) return new Date(now + IDLE_MS);
  return new Date(Math.min(now + WEB_IDLE_MS, s.createdAt.getTime() + WEB_MAX_MS));
}

/** A browser sign-in (the Expo web app) rather than the phone app. */
export const isWebRedirect = (uri: string) => /^https?:\/\//.test(uri);
/** How often an active session is checked against WorkOS (and its last use recorded). */
const CHECK_MS = 15 * 60_000;

/**
 * Where a code may be sent: the phone app, or the /auth page of the Expo web app on an address
 * listed in APP_WEB_ORIGINS. Development also allows Expo Go.
 */
export function allowedAppRedirect(uri: string): boolean {
  if (uri === "ischoolie://auth") return true;
  if (URL.canParse(uri)) {
    const u = new URL(uri);
    if (isAppWebOrigin(u.origin) && uri === `${u.origin}/auth`) return true;
  }
  return process.env.NODE_ENV !== "production" && /^exp:\/\/[\w.:-]+\/--\/auth$/.test(uri);
}
export const isPkceChallenge = (s: string) => /^[A-Za-z0-9_-]{43}$/.test(s);

/** The bearer token of a request from the app, if it sent one. */
export function bearerToken(headers: Headers): string | null {
  return /^Bearer ([A-Za-z0-9_.-]{20,200})$/.exec(headers.get("authorization") ?? "")?.[1] ?? null;
}

export async function createAppCode(ctx: RequestContext, challenge: string, workosSessionId: string | null, redirect = "ischoolie://auth"): Promise<string> {
  if (ctx.mode !== "live" || ctx.viewer !== "member" || !ctx.auth) throw forbidden("Log in first.");
  if (!isPkceChallenge(challenge)) throw invalid("The app sent an invalid request. Try again from the app.");
  await rateLimit(`app-code:${ctx.actor.id}`, 20, 3600);
  const code = newToken();
  const now = Date.now();
  await prisma.appSession.create({
    data: {
      workspaceId: ctx.workspace.id, userId: ctx.actor.id, subject: ctx.auth.subject, workosSessionId,
      codeHash: await hashToken(code), challenge, expiresAt: new Date(now + CODE_TTL_MS), web: isWebRedirect(redirect),
    },
  });
  return code;
}

export async function exchangeAppCode(input: { code: string; verifier: string }, client: string) {
  await rateLimit(`app-token:${client}`, 30, 600);
  const token = newToken();
  const codeHash = await hashToken(input.code);
  const s = await prisma.appSession.findUnique({ where: { codeHash }, select: { id: true, web: true, createdAt: true } });
  // One statement: a code works once, before it expires, for the app that started the sign-in.
  const r = s
    ? await prisma.appSession.updateMany({
        where: { id: s.id, codeHash, challenge: await hashToken(input.verifier), expiresAt: { gt: new Date() } },
        data: { codeHash: null, challenge: null, tokenHash: await hashToken(token), expiresAt: sessionExpiry(s) },
      })
    : { count: 0 };
  if (r.count !== 1) throw invalid("That sign-in expired. Try again.");
  return { token };
}

export async function contextFromAppToken(token: string): Promise<RequestContext> {
  const ended = new AppError("SESSION_EXPIRED", "You’ve been signed out. Log in again.");
  const s = await prisma.appSession.findUnique({ where: { tokenHash: await hashToken(token) }, include: { workspace: true, user: { select: { id: true, handle: true, suspended: true } } } });
  if (!s || s.expiresAt <= new Date() || s.workspace.kind !== "LIVE") throw ended;
  if (s.user.suspended) throw new AppError("FORBIDDEN", "This account is suspended.");
  if (Date.now() - s.lastCheckedAt.getTime() > CHECK_MS) {
    if (s.workosSessionId && (await workosSessionRevoked(s.subject, s.workosSessionId))) {
      await prisma.appSession.deleteMany({ where: { id: s.id } });
      throw ended;
    }
    await prisma.appSession.updateMany({ where: { id: s.id }, data: { lastCheckedAt: new Date(), expiresAt: sessionExpiry(s) } });
  }
  return {
    mode: "live",
    viewer: "member",
    actor: { id: s.user.id, handle: s.user.handle },
    workspace: { id: s.workspace.id, kind: "LIVE", createdAt: s.workspace.createdAt, expiresAt: null },
    capabilities: { switchActor: false, resetWorkspace: false },
  };
}

export async function endAppSession(token: string | null) {
  if (token) await prisma.appSession.deleteMany({ where: { tokenHash: await hashToken(token) } });
  return { ok: true };
}

export async function purgeExpiredAppSessions() {
  await prisma.appSession.deleteMany({ where: { expiresAt: { lt: new Date() } } });
}
