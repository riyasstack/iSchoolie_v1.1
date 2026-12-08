import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { isRecentAuth, recentAuthCookieValue, sessionIdOf } from "@/server/auth/recent-auth";

const prev = process.env.WORKOS_COOKIE_PASSWORD;
beforeAll(() => {
  process.env.WORKOS_COOKIE_PASSWORD = "unit-test-cookie-password-0123456789abcdef";
});
afterAll(() => {
  process.env.WORKOS_COOKIE_PASSWORD = prev;
  vi.useRealTimers();
});

describe("recent sign-in proof (password changes)", () => {
  it("reads the WorkOS session id from an access token", () => {
    const token = ["e30", Buffer.from(JSON.stringify({ sid: "session_01ABC", sub: "user_1" })).toString("base64url"), "sig"].join(".");
    expect(sessionIdOf(token)).toBe("session_01ABC");
    expect(sessionIdOf("not-a-jwt")).toBeNull();
  });

  it("is bound to the session, signed, and expires after 10 minutes", async () => {
    const value = await recentAuthCookieValue("session_A");
    expect(await isRecentAuth(value, "session_A")).toBe(true);
    expect(await isRecentAuth(value, "session_B")).toBe(false);
    expect(await isRecentAuth(value, null)).toBe(false);
    expect(await isRecentAuth(value.replace(/.$/, (c) => (c === "A" ? "B" : "A")), "session_A")).toBe(false);
    expect(await isRecentAuth(undefined, "session_A")).toBe(false);
    vi.useFakeTimers({ now: Date.now() + 601_000 });
    expect(await isRecentAuth(value, "session_A")).toBe(false);
  });
});
