/**
 * After the rehearsed move off Supabase (npm run migrate:rehearse), people sign in to the
 * migrated database through the app (project "rehearsal" on :3002, MIGRATION_REHEARSAL=1).
 * Their accounts were imported into the local WorkOS stand-in on :4456 — with the Supabase
 * bcrypt hashes — and their profile links relabelled to the new WorkOS user ids.
 * Re-run the rehearsal before running this again (Uma's onboarding can only happen once).
 */
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { PNG, rand } from "./fixtures";
import { REHEARSAL_WORKOS as WORKOS, authkitOAuth, authkitPassword, confirmCode, expectAuthKit, logOut, onboard, session } from "./workos";

type Person = { key: string; email: string | null; password: string | null; handle: string | null; id: string };
const R = JSON.parse(readFileSync(".data/rehearsal/accounts.json", "utf8")) as { conversationId: string; people: Person[] };
const who = (key: string) => R.people.find((p) => p.key === key)!;

test.describe.configure({ mode: "serial" });

test("Ana signs in with her Supabase-era password and still owns her posts, photos, video and messages", async ({ page }) => {
  const ana = who("ana");
  await page.goto("/signin");
  await expectAuthKit(page, WORKOS);
  await authkitPassword(page, ana.email!, ana.password!);
  await expect(page).toHaveURL(/\/home/);
  expect(await session(page)).toMatchObject({ viewer: "member", actor: { handle: "ana_member" }, account: { email: ana.email, emailVerified: true } });

  const timeline = (await (await page.request.get("/api/users/ana_member/timeline")).json()).data as { posts: { text: string; media: { id: string; kind: string }[] }[] };
  const texts = timeline.posts.map((p) => p.text);
  for (const t of ["Field notes from the old platform: titration day.", "Six megabytes of lab footage.", "This photo was stored in Supabase Storage."]) expect(texts).toContain(t);
  for (const p of timeline.posts.filter((x) => x.media.length)) {
    const m = p.media[0];
    const res = await page.request.get(`/api/media/${m.id}`, { headers: m.kind === "VIDEO" ? { range: "bytes=0-" } : {} });
    expect([200, 206]).toContain(res.status());
    expect((await res.body()).length).toBeGreaterThan(1000);
  }
  await page.goto("/ana_member");
  await expect(page.getByText("This photo was stored in Supabase Storage.")).toBeVisible();

  const msgs = (await (await page.request.get(`/api/conversations/${R.conversationId}/messages`)).json()).data as { items: { text: string }[] };
  expect(msgs.items.map((m) => m.text)).toContain("Hi Gia — this message should survive the move.");

  // Business as usual afterwards: a new post with a new photo.
  await page.goto("/compose/post");
  await page.locator('input[type="file"]').first().setInputFiles({ name: "new.png", mimeType: "image/png", buffer: PNG });
  const text = `After the move ${rand()}`;
  await page.getByLabel("Share something with your campus…").fill(text);
  await page.getByRole("button", { name: "Publish", exact: true }).click();
  await expect(page.getByText("Your post was sent.")).toBeVisible();
});

test("Gus (GitHub only, no password) continues with GitHub and finds his profile", async ({ page }) => {
  const gus = who("gus");
  await page.goto("/signin");
  await authkitPassword(page, gus.email!, "not-his-password-123");
  await expect(page.getByRole("alert")).toContainText("Incorrect email or password");
  await authkitOAuth(page, "GitHub", gus.email!);
  await expect(page).toHaveURL(/\/home/);
  expect((await session(page)).actor.handle).toBe("gus_github");
  const posts = (await (await page.request.get("/api/users/gus_github/timeline")).json()).data.posts as { text: string }[];
  expect(posts.map((p) => p.text)).toContain("Gus here — I only ever signed in with GitHub.");
});

test("Gia's password and her Google login lead to the same profile", async ({ page }) => {
  const gia = who("gia");
  await page.goto("/signin");
  await authkitPassword(page, gia.email!, gia.password!);
  await expect(page).toHaveURL(/\/home/);
  expect((await session(page)).actor.handle).toBe("gia_google");
  await logOut(page, "gia_google");
  await page.goto("/signin");
  await authkitOAuth(page, "Google", gia.email!);
  await expect(page).toHaveURL(/\/home/);
  expect((await session(page)).actor.handle).toBe("gia_google");
});

test("Uma (unverified in Supabase) confirms her email at first sign-in, then picks a username", async ({ page }) => {
  const uma = who("uma");
  await page.goto("/signin");
  const t = Date.now();
  await authkitPassword(page, uma.email!, uma.password!);
  await confirmCode(page, WORKOS, uma.email!, t);
  const handle = `uma${rand()}`.slice(0, 15);
  await onboard(page, handle);
  await expect(page).toHaveURL(/\/home/);
  expect(await session(page)).toMatchObject({ viewer: "member", actor: { handle }, account: { emailVerified: true } });
});

test("people Supabase had deleted or banned, and duplicate addresses, can't sign in", async ({ page }) => {
  for (const key of ["del", "ban", "dup"]) {
    const p = who(key);
    await page.goto("/signin");
    await authkitPassword(page, p.email!, p.password!);
    await expect(page.getByRole("alert")).toContainText("Incorrect email or password");
  }
  await page.goto("http://localhost:3002/home");
  expect((await session(page)).viewer).toBe("guest");
});

test("a leftover Supabase session cookie is cleared and the visitor is a guest", async ({ page, context }) => {
  await context.addCookies([{ name: "sb-elwhfprrylzzrmabbsus-auth-token", value: "base64-eyJhY2Nlc3NfdG9rZW4iOiJvbGQifQ", url: "http://localhost:3002" }]);
  const res = await page.goto("/home");
  expect((await res?.allHeaders())?.["set-cookie"] ?? "").toContain("sb-elwhfprrylzzrmabbsus-auth-token=;");
  expect((await context.cookies()).some((c) => c.name.startsWith("sb-"))).toBe(false);
  expect((await session(page)).viewer).toBe("guest");
});
