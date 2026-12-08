/** Mobile app sign-in: one-time codes, bearer sessions and when they end (src/server/auth/app-session.ts). */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { prisma } from "@/server/database/db";
import { contextFromAccount, createMemberProfile, type SignedInAccount } from "@/server/auth/auth";
import { allowedAppRedirect, bearerToken, contextFromAppToken, createAppCode, endAppSession, exchangeAppCode, sessionExpiry } from "@/server/auth/app-session";
import { createDispatcher } from "@/server/api/http";
import { hashToken, newToken } from "@/lib/session-token";
import { expectCode, key } from "./helpers";
import type { RequestContext } from "@/server/auth/context";

const revoked = vi.hoisted(() => ({ value: false }));
vi.mock("@/server/auth/workos", async (original) => ({ ...(await original<typeof import("@/server/auth/workos")>()), workosSessionRevoked: async () => revoked.value }));

const account: SignedInAccount = { id: `user_${crypto.randomUUID()}`, email: `${key()}@example.test`, emailVerified: true, name: "" };
let ctx: RequestContext;
const signIn = async (redirect?: string) => {
  const verifier = newToken();
  const code = await createAppCode(ctx, await hashToken(verifier), "session_1", redirect);
  return { code, verifier };
};

beforeAll(async () => {
  await createMemberProfile(account, { handle: `app_${key().slice(0, 8)}`, displayName: "App Person" });
  ctx = await contextFromAccount(account);
});
afterAll(async () => {
  await prisma.user.deleteMany({ where: { id: ctx.actor.id } });
  await prisma.$disconnect();
});

describe("mobile app sign-in", () => {
  it("gives browser sign-ins a shorter life than phone sign-ins", async () => {
    const DAY = 86400_000;
    const days = (d: Date | undefined) => Math.round(((d?.getTime() ?? 0) - Date.now()) / DAY);
    const phone = await exchangeAppCode(await signIn(), "t");
    const web = await exchangeAppCode(await signIn("https://ischoolie.expo.app/auth"), "t");
    const row = async (t: string) => prisma.appSession.findUnique({ where: { tokenHash: await hashToken(t) } });
    expect([(await row(phone.token))?.web, days((await row(web.token))?.expiresAt)]).toEqual([false, 7]);
    expect([(await row(web.token))?.web, days((await row(phone.token))?.expiresAt)]).toEqual([true, 60]);
    // A browser session also ends 30 days after sign-in, however often it is used.
    const createdAt = new Date(Date.now() - 27 * DAY);
    expect(Math.round((sessionExpiry({ web: true, createdAt }).getTime() - Date.now()) / DAY)).toBe(3);
    expect(Math.round((sessionExpiry({ web: false, createdAt }).getTime() - Date.now()) / DAY)).toBe(60);
    await endAppSession(phone.token);
    await endAppSession(web.token);
  });

  it("swaps a code for a session once, and only for the app that started the sign-in", async () => {
    const { code, verifier } = await signIn();
    await expectCode(exchangeAppCode({ code, verifier: newToken() }, "t"), "VALIDATION");
    const { token } = await exchangeAppCode({ code, verifier }, "t");
    await expectCode(exchangeAppCode({ code, verifier }, "t"), "VALIDATION");
    const app = await contextFromAppToken(token);
    expect([app.actor.id, app.viewer]).toEqual([ctx.actor.id, "member"]);
    expect(JSON.stringify(await prisma.appSession.findMany({ where: { userId: ctx.actor.id } }))).not.toContain(token);
    // An app session can't mint more sign-ins.
    await expectCode(createAppCode(app, await hashToken(newToken()), null), "FORBIDDEN");
    await endAppSession(token);
    await expectCode(contextFromAppToken(token), "SESSION_EXPIRED");
  });

  it("refuses expired codes, guests and other apps", async () => {
    const { code, verifier } = await signIn();
    await prisma.appSession.updateMany({ where: { codeHash: await hashToken(code) }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await expectCode(exchangeAppCode({ code, verifier }, "t"), "VALIDATION");
    await expectCode(createAppCode(await contextFromAccount(null), await hashToken(verifier), null), "FORBIDDEN");
    expect(allowedAppRedirect("ischoolie://auth")).toBe(true);
    for (const bad of ["https://evil.example/auth", "ischoolie://auth.evil", "ischoolie://auth?x", "exp://a/b", "javascript:alert(1)"]) expect(allowedAppRedirect(bad), bad).toBe(false);
    vi.stubEnv("NODE_ENV", "production");
    expect(allowedAppRedirect("exp://192.168.1.2:8081/--/auth")).toBe(false);
    // The Expo web app: only the /auth page of a listed address.
    vi.stubEnv("APP_WEB_ORIGINS", "https://ischoolie.expo.app");
    expect(allowedAppRedirect("https://ischoolie.expo.app/auth")).toBe(true);
    for (const bad of ["https://ischoolie.expo.app/", "https://ischoolie.expo.app/auth?x=1", "https://ischoolie.expo.app/auth/x", "https://evil.expo.app/auth", "http://ischoolie.expo.app/auth", "http://localhost:8081/auth"]) {
      expect(allowedAppRedirect(bad), bad).toBe(false);
    }
    vi.unstubAllEnvs();
  });

  it("ends when the WorkOS session is revoked or the profile is suspended", async () => {
    const a = await exchangeAppCode(await signIn(), "t");
    await prisma.user.update({ where: { id: ctx.actor.id }, data: { suspended: true } });
    await expectCode(contextFromAppToken(a.token), "FORBIDDEN");
    await prisma.user.update({ where: { id: ctx.actor.id }, data: { suspended: false } });
    await contextFromAppToken(a.token);
    await prisma.appSession.updateMany({ where: { userId: ctx.actor.id }, data: { lastCheckedAt: new Date(Date.now() - 3600_000) } });
    revoked.value = true;
    await expectCode(contextFromAppToken(a.token), "SESSION_EXPIRED");
    revoked.value = false;
    await expectCode(contextFromAppToken(a.token), "SESSION_EXPIRED");
  });

  it("only a bearer request skips the same-origin check", async () => {
    const dispatch = createDispatcher([{ method: "POST", pattern: "/x", handler: async () => "ok" }], { resolve: async () => ctx });
    const send = (headers: Record<string, string>) => dispatch(new NextRequest("http://localhost/api/x", { method: "POST", headers }), ["x"]).then((r) => r.status);
    expect(await send({ origin: "https://evil.example", host: "localhost" })).toBe(403);
    expect(await send({ authorization: "Bearer short", origin: "https://evil.example", host: "localhost" })).toBe(403);
    expect(await send({ authorization: `Bearer ${newToken()}` })).toBe(200);
    expect(bearerToken(new Headers({ authorization: "Basic abc" }))).toBeNull();
  });
});
