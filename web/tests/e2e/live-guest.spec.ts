/**
 * Live mode (APP_MODE=live, WorkOS AuthKit sign-in — here the local stand-in on :4455) as a
 * signed-out guest: read-only browsing, sign-up prompts on every action, private pages behind
 * sign-in, the way into AuthKit, and failed or forged sign-ins. Accounts are created in
 * live-auth.spec.ts.
 */
import { expect, test } from "@playwright/test";
import { LIVE_WORKOS as WORKOS, expectAuthKit } from "./workos";

test.describe("live mode — guest", () => {
  test("home shows the public feed with sign-up prompts instead of actions", async ({ page }) => {
    await page.goto("/home");
    await expect(page.getByRole("article").first()).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("guest-bar")).toBeVisible();
    await expect(page.getByTestId("guest-composer")).toBeVisible();
    // No account-only navigation for guests.
    await expect(page.getByRole("link", { name: "Alerts" })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Inbox" })).toHaveCount(0);

    const firstPost = page.getByRole("article").first();
    for (const name of [/^Cheer/, /^Reply/, /^Share/]) {
      await firstPost.getByRole("button", { name }).first().click();
      const prompt = page.getByTestId("signup-prompt");
      await expect(prompt).toBeVisible();
      await expect(prompt.getByRole("link", { name: "Sign up" })).toHaveAttribute("href", /^\/signup/);
      await page.keyboard.press("Escape");
      await expect(prompt).toHaveCount(0);
    }
    // Nothing navigated away and the like wasn't applied.
    await expect(page).toHaveURL(/\/home$/);
  });

  test("search works for guests", async ({ page }) => {
    await page.goto("/search?q=design");
    await expect(page.getByRole("article").first()).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("signup-prompt")).toHaveCount(0);
  });

  test("profiles and posts are readable; follow asks to sign up", async ({ page }) => {
    await page.goto("/maya_learns");
    await expect(page.getByRole("heading", { name: "Maya Okafor" }).first()).toBeVisible({ timeout: 30_000 });
    await page.getByRole("button", { name: /^Follow/ }).first().click();
    await expect(page.getByTestId("signup-prompt")).toContainText("follow @maya_learns");
  });

  test("private pages send guests to sign in, which starts at WorkOS AuthKit", async ({ page, request }) => {
    for (const path of ["/messages", "/notifications", "/i/bookmarks", "/settings/account", "/compose/post", "/onboarding"]) {
      const res = await request.get(path, { maxRedirects: 0 });
      expect(res.status()).toBe(307);
      expect(res.headers()["location"]).toMatch(new RegExp(`/signin\\?next=${encodeURIComponent(path).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`));
    }
    await page.goto("/messages");
    await expectAuthKit(page, WORKOS);
    // The PKCE verifier cookie is set for the browser that started sign-in.
    expect((await page.context().cookies()).some((c) => c.name.startsWith("wos-auth-verifier") && c.httpOnly)).toBe(true);
  });

  test("the API refuses guest writes and private reads", async ({ request }) => {
    const home = await request.get("/api/timeline/home");
    expect(home.ok()).toBe(true);
    const { data } = await home.json();
    const id = data.posts[0].id as string;
    const like = await request.put(`/api/posts/${id}/like`, { headers: { "x-ischoolie-csrf": "1", origin: process.env.E2E_LIVE_URL ?? "http://localhost:3001" } });
    expect(like.status()).toBe(401);
    expect((await like.json()).error.code).toBe("SIGN_UP_REQUIRED");
    expect((await request.get("/api/conversations")).status()).toBe(401);
    expect((await request.get("/api/notifications")).status()).toBe(401);
  });

  test("log in and sign up open AuthKit's sign-in and sign-up screens", async ({ page }) => {
    await page.goto("/signin");
    await expectAuthKit(page, WORKOS);
    expect(new URL(page.url()).searchParams.get("screen_hint")).toBe("sign-in");
    await expect(page.getByRole("button", { name: "Continue with Google (test)" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Continue with GitHub (test)" })).toBeVisible();
    await page.goto("/signup");
    await expectAuthKit(page, WORKOS, "sign-up");
    expect(new URL(page.url()).searchParams.get("screen_hint")).toBe("sign-up");
    // Old password-reset links now lead to AuthKit too (it has "Forgot password?").
    await page.goto("/auth/forgot");
    await expectAuthKit(page, WORKOS);
  });

  test("a forged or stale callback fails safely and says what to do", async ({ page }) => {
    await page.goto("/auth/callback?code=forged&state=forged");
    await expect(page).toHaveURL(/\/signin\?error=missing_pkce_cookie/);
    await expect(page.getByRole("main").getByRole("alert")).toContainText("Try again");
    await expect(page.getByRole("link", { name: "Try again" })).toHaveAttribute("href", "/signin?next=%2Fhome");
    expect((await (await page.request.get("/api/session")).json()).data.viewer).toBe("guest");
    // A cancelled sign-in at the provider.
    await page.goto("/auth/callback?error=access_denied&state=x");
    await expect(page.getByRole("main").getByRole("alert")).toContainText("cancelled");
    // The Better Auth and Supabase callbacks are gone.
    expect((await page.request.get("/api/auth/callback/github?code=x&state=y")).status()).toBe(404);
  });

  test("session headers sent by a client are ignored", async ({ request }) => {
    const res = await request.get("/api/session", { headers: { "x-workos-middleware": "true", "x-workos-session": "forged", cookie: "wos-session=forged" } });
    expect(res.ok()).toBe(true);
    expect((await res.json()).data.viewer).toBe("guest");
  });
});
