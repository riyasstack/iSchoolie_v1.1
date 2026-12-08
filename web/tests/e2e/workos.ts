/**
 * Helpers for the hosted sign-in pages of the local WorkOS stand-in (scripts/fake-workos.mjs),
 * which the live (:3001 → :4455) and rehearsal (:3002 → :4456) servers use instead of WorkOS.
 */
import { expect, type APIRequestContext, type Page } from "@playwright/test";

export const LIVE_WORKOS = "http://127.0.0.1:4455";
export const REHEARSAL_WORKOS = "http://127.0.0.1:4456";

/** The latest email-verification code the stand-in "sent" to `email` after `since`. */
export async function emailCode(request: APIRequestContext, workos: string, email: string, since: number): Promise<string> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const { data } = (await (await request.get(`${workos}/__fake/emails?to=${encodeURIComponent(email)}`)).json()) as { data: { code: string; createdAt: string }[] };
    const fresh = data.filter((e) => Date.parse(e.createdAt) >= since - 1000);
    if (fresh.length) return fresh[fresh.length - 1].code;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`no verification code for ${email}`);
}

export async function expectAuthKit(page: Page, workos: string, screen: "sign-in" | "sign-up" = "sign-in") {
  await expect(page).toHaveURL(new RegExp(`^${workos.replace(/[.]/g, "\\.")}/`));
  await expect(page.getByRole("heading", { name: screen === "sign-up" ? "Create your iSchoolie account" : "Sign in to iSchoolie" })).toBeVisible();
}

/** On AuthKit's sign-in screen: email + password. */
export async function authkitPassword(page: Page, email: string, password: string) {
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Continue", exact: true }).click();
}

/** On AuthKit's sign-up screen: create the account and confirm the emailed code. */
export async function authkitSignUp(page: Page, workos: string, a: { firstName: string; lastName?: string; email: string; password: string }) {
  await page.getByLabel("First name").fill(a.firstName);
  if (a.lastName) await page.getByLabel("Last name").fill(a.lastName);
  await page.getByLabel("Email").fill(a.email);
  await page.getByLabel("Password").fill(a.password);
  const t = Date.now();
  await page.getByRole("button", { name: "Create account" }).click();
  await confirmCode(page, workos, a.email, t);
}

export async function confirmCode(page: Page, workos: string, email: string, since: number) {
  await expect(page.getByRole("heading", { name: "Verify your email" })).toBeVisible();
  await page.getByLabel("Code").fill(await emailCode(page.request, workos, email, since));
  await page.getByRole("button", { name: "Verify" }).click();
}

/** "Continue with Google/GitHub (test)": the provider vouches for `email` (verified). */
export async function authkitOAuth(page: Page, provider: "Google" | "GitHub", email: string) {
  await page.getByRole("button", { name: `Continue with ${provider} (test)` }).click();
  await page.getByLabel(`${provider} email`).fill(email);
  await page.getByRole("button", { name: "Continue", exact: true }).click();
}

/** Picks a username on /onboarding and waits for the app to continue. */
export async function onboard(page: Page, handle: string) {
  await expect(page).toHaveURL(/\/onboarding/);
  await page.getByLabel("Username").fill(handle);
  await expect(page.getByText(`@${handle} is available.`)).toBeVisible();
  await page.getByRole("button", { name: "Next" }).click();
  await expect(page).not.toHaveURL(/\/onboarding/);
}

export async function session(page: Page) {
  return (await (await page.request.get("/api/session")).json()).data as {
    viewer: string;
    actor: { id: string; handle: string };
    account: { email: string; emailVerified: boolean } | null;
  };
}

/** Logs out from the account menu and waits for the signed-out page. */
export async function logOut(page: Page, handle: string) {
  await page.goto("/home");
  await page.getByRole("button", { name: "Account menu" }).click();
  await page.getByRole("menuitem", { name: `Log out @${handle}` }).click();
  await expect(page.getByTestId("guest-nav-card")).toBeVisible();
  expect((await session(page)).viewer).toBe("guest");
}
