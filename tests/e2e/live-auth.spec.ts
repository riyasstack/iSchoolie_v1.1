/**
 * Live mode sign-in through WorkOS AuthKit (project "live" on :3001). The server talks to a
 * local WorkOS stand-in (scripts/fake-workos.mjs on :4455) through the real WorkOS SDKs, so
 * the app's side is exercised for real: PKCE + state checks, the sealed session cookie, token
 * verification against the signing key, refresh, logout, onboarding and password changes.
 */
import { test, expect } from "@playwright/test";
import { createHash, randomBytes } from "node:crypto";
import { GIFEncoder } from "gifenc";
import { rand } from "./fixtures";
import { LIVE_WORKOS as WORKOS, authkitOAuth, authkitPassword, authkitSignUp, expectAuthKit, logOut, onboard, session } from "./workos";

const HEADERS = { "x-ischoolie-csrf": "1", origin: process.env.E2E_LIVE_URL ?? "http://localhost:3001", "content-type": "application/json" };

/** An animated GIF over 4 MB (random pixels don't compress), so it uploads in parts. */
function bigGif(): Buffer {
  const enc = GIFEncoder();
  const w = 400;
  const h = 400;
  const palette = Array.from({ length: 256 }, (_, i) => [i, (i * 7) & 255, (i * 13) & 255] as [number, number, number]);
  let seed = 7;
  for (let f = 0; f < 30; f++) {
    const index = new Uint8Array(w * h);
    for (let i = 0; i < index.length; i++) index[i] = (seed = (seed * 1103515245 + 12345) & 0x7fffffff) >> 16 & 255;
    enc.writeFrame(index, w, h, { palette, delay: 80 });
  }
  enc.finish();
  return Buffer.from(enc.bytes());
}

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const newEmail = () => `e2e-${rand()}${rand()}@example.test`;
const newHandle = (p: string) => `${p}${rand()}${rand()}`.slice(0, 15);

test("a new member: sign up at WorkOS, confirm the code, onboard, post a 5 MB GIF, message, log out and in, change the password", async ({ page }) => {
  test.setTimeout(240_000);
  const email = newEmail();
  const password = `First-${rand()}-${rand()}`;

  // A private page sends a visitor to sign in; they pick "Sign up" on AuthKit instead.
  await page.goto("/messages");
  await expectAuthKit(page, WORKOS);
  await page.getByRole("link", { name: "Sign up" }).click();
  await expectAuthKit(page, WORKOS, "sign-up");
  await authkitSignUp(page, WORKOS, { firstName: "Eve", lastName: "Tester", email, password });

  // Back through the callback: with no profile yet the app asks for a username, then
  // continues to the page they first asked for. The name comes from the WorkOS account.
  await expect(page).toHaveURL(/\/onboarding/);
  await expect(page.getByLabel("Name", { exact: true })).toHaveValue("Eve Tester");
  const handle = newHandle("e");
  await onboard(page, handle);
  await expect(page).toHaveURL(/\/messages/);
  expect(await session(page)).toMatchObject({ viewer: "member", actor: { handle }, account: { email, emailVerified: true } });
  const cookies = await page.context().cookies();
  const wos = cookies.find((c) => c.name === "wos-session");
  expect(wos).toMatchObject({ httpOnly: true, sameSite: "Lax" });
  expect(cookies.some((c) => c.name.startsWith("wos-auth-verifier"))).toBe(false);

  // Post a GIF over 4 MB: the composer sends it in parts, and it comes back byte-for-byte.
  const gif = bigGif();
  expect(gif.length).toBeGreaterThan(4 * 1024 * 1024);
  await page.goto("/compose/post");
  await page.locator('input[type="file"]').first().setInputFiles({ name: "big.gif", mimeType: "image/gif", buffer: gif });
  const text = `Big GIF ${rand()}`;
  await page.getByLabel("Share something with your campus…").fill(text);
  await page.getByRole("button", { name: "Publish", exact: true }).click();
  await expect(page.getByText("Your post was sent.")).toBeVisible({ timeout: 60_000 });
  const timeline = (await (await page.request.get(`/api/users/${handle}/timeline`)).json()).data as { posts: { text: string; media: { id: string; kind: string }[] }[] };
  const mine = timeline.posts.find((p) => p.text === text)!;
  expect(mine.media[0].kind).toBe("GIF");
  const whole = await page.request.get(`/api/media/${mine.media[0].id}`);
  expect(whole.status()).toBe(200);
  expect(sha(Buffer.from(await whole.body()))).toBe(sha(gif));
  const ranged = await page.request.get(`/api/media/${mine.media[0].id}`, { headers: { range: "bytes=0-" } });
  expect(ranged.status()).toBe(206);
  expect(ranged.headers()["content-range"]).toBe(`bytes 0-${4 * 1024 * 1024 - 1}/${gif.length}`);

  // Message a classmate and see it in the Inbox.
  const conv = (await (await page.request.post("/api/conversations", { headers: HEADERS, data: { handles: ["maya_learns"] } })).json()).data as { id: string };
  const note = `Hello Maya ${rand()}`;
  const sent = await page.request.post(`/api/conversations/${conv.id}/messages`, { headers: HEADERS, data: { text: note, mediaIds: [], sharedPostId: null, clientKey: `${rand()}${rand()}${rand()}` } });
  expect(sent.status()).toBe(200);
  await page.goto(`/messages/${conv.id}`);
  await expect(page.getByText(note, { exact: true })).toBeVisible();

  // Log out (ends the WorkOS session too), then back in with the password.
  await logOut(page, handle);
  await page.goto("/signin");
  await expectAuthKit(page, WORKOS);
  await authkitPassword(page, email, password);
  await expect(page).toHaveURL(/\/home/);
  expect((await session(page)).actor.handle).toBe(handle);

  // Change the password from Settings. They signed in moments ago, so no re-authentication:
  // straight to WorkOS's reset page for their own account.
  await page.goto("/settings/account");
  await expect(page.getByTestId("account-email")).toHaveText(email);
  await page.getByRole("button", { name: "Change password" }).click();
  await expect(page.getByRole("heading", { name: "Reset your password" })).toBeVisible();
  await expect(page.getByText(`for ${email}`)).toBeVisible();
  const next = `Second-${rand()}-${rand()}`;
  await page.getByLabel("New password").fill(next);
  await page.getByRole("button", { name: "Reset password" }).click();
  await expect(page.getByRole("heading", { name: "Your password has been reset" })).toBeVisible();

  // The old password stops working; the new one works.
  await logOut(page, handle);
  await page.goto("/signin");
  await authkitPassword(page, email, password);
  await expect(page.getByRole("alert")).toContainText("Incorrect email or password");
  await authkitPassword(page, email, next);
  await expect(page).toHaveURL(/\/home/);
  expect((await session(page)).actor.handle).toBe(handle);
});

test("an existing email can't sign up twice, and Google with that email opens the same profile", async ({ page }) => {
  const email = newEmail();
  await page.goto("/signup");
  await authkitSignUp(page, WORKOS, { firstName: "First", email, password: `Pw-${rand()}-${rand()}` });
  const handle = newHandle("o");
  await onboard(page, handle);
  await logOut(page, handle);

  await page.goto("/signup");
  await expectAuthKit(page, WORKOS, "sign-up");
  await page.getByLabel("First name").fill("Someone Else");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(`Pw-${rand()}-${rand()}`);
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByRole("alert")).toContainText("already exists");

  // WorkOS joins a Google sign-in to the user with the same verified email: same profile.
  await authkitOAuth(page, "Google", email);
  await expect(page).toHaveURL(/\/home/);
  expect((await session(page)).actor.handle).toBe(handle);
});

test("the session outlives its access token: parallel requests after expiry share one refresh", async ({ page, context }) => {
  test.setTimeout(150_000);
  await page.goto("/signin");
  const email = newEmail();
  await authkitOAuth(page, "GitHub", email);
  const handle = newHandle("r");
  await onboard(page, handle);
  const before = (await context.cookies()).find((c) => c.name === "wos-session")!.value;

  // The live test server's access tokens last 60 s. Leave the app so nothing refreshes early.
  await page.goto("about:blank");
  await page.waitForTimeout(62_000);
  const answers = await Promise.all(Array.from({ length: 6 }, () => page.request.get("/api/session")));
  for (const a of answers) expect((await a.json()).data).toMatchObject({ viewer: "member", actor: { handle } });

  const after = (await context.cookies()).find((c) => c.name === "wos-session")?.value;
  expect(after).toBeTruthy();
  expect(after).not.toBe(before);
  await page.goto("/home");
  expect((await session(page)).actor.handle).toBe(handle);
});

test("the mobile app signs in through the website and gets its own session", async ({ page, playwright, baseURL }) => {
  test.setTimeout(120_000);
  const b64 = (b: Buffer) => b.toString("base64url");
  const verifier = b64(randomBytes(32));
  const state = b64(randomBytes(16));
  const challenge = b64(createHash("sha256").update(verifier).digest());
  const start = (redirect: string) => `/auth/app?${new URLSearchParams({ challenge, state, redirect })}`;

  // Only the app can receive a sign-in.
  await page.goto(start("https://evil.example/auth"));
  await expect(page.getByRole("heading", { name: "Open this from the app" })).toBeVisible();

  // Signed out: WorkOS first, then a username, then back to the confirmation.
  await page.goto(start("ischoolie://auth"));
  await expectAuthKit(page, WORKOS);
  await page.getByRole("link", { name: "Sign up" }).click();
  await authkitSignUp(page, WORKOS, { firstName: "App", email: newEmail(), password: `First-${rand()}-${rand()}` });
  const handle = newHandle("a");
  await onboard(page, handle);
  await expect(page.getByText(`@${handle}`)).toBeVisible();

  // The browser can't follow ischoolie:// here, so read where the app would be opened.
  const approved = page.waitForResponse((r) => r.url().endsWith("/auth/app/approve"));
  await page.getByRole("button", { name: "Continue" }).click();
  const to = new URL((await (await approved).headerValue("location"))!);
  expect([to.protocol, to.host, to.searchParams.get("state")]).toEqual(["ischoolie:", "auth", state]);

  // The app, with no browser cookies and no Origin header.
  const app = await playwright.request.newContext({ baseURL });
  const code = to.searchParams.get("code");
  expect((await app.post("/api/app/token", { data: { code, verifier: b64(randomBytes(32)) } })).status()).toBe(400);
  const { token } = (await (await app.post("/api/app/token", { data: { code, verifier } })).json()).data as { token: string };
  const headers = { authorization: `Bearer ${token}` };
  const me = (await (await app.get("/api/session", { headers })).json()).data;
  expect([me.viewer, me.actor.handle]).toEqual(["member", handle]);
  const text = `From the app ${rand()}`;
  const posted = await app.post("/api/posts", { headers, data: { items: [{ text, mediaIds: [], poll: null }], clientKey: rand() + rand() } });
  expect(posted.status()).toBe(200);
  // Signing out of the app ends only the app's session.
  await app.delete("/api/app/session", { headers });
  expect((await app.get("/api/session", { headers })).status()).toBe(401);
  expect((await session(page)).viewer).toBe("member");
  await app.dispose();
});
