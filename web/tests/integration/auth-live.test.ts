/**
 * Live mode: signed-in account → viewer mapping, onboarding, and read-only guest gating
 * through the real API dispatcher. Session verification itself is WorkOS AuthKit's job
 * (covered end to end, against a local WorkOS stand-in, in tests/e2e/live-auth.spec.ts);
 * here the verified account is injected exactly as resolveLiveContext passes it on.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { prisma } from "@/server/database/db";
import { seedWorkspace } from "@/server/seed/seeder";
import { AUTH_PROVIDER, contextFromAccount, createMemberProfile, handleAvailable, liveWorkspace, suggestionsFor, type SignedInAccount } from "@/server/auth/auth";
import { createDispatcher } from "@/server/api/http";
import { routes, GUEST_READ_ROUTES } from "@/server/api/routes";
import { expectCode, key } from "./helpers";
import type { RequestContext } from "@/server/auth/context";

let wsId: string;
let account: SignedInAccount | null = null;
const dispatch = createDispatcher(routes, { resolve: () => contextFromAccount(account) });
const ORIGIN = "http://localhost:3000";

function call(method: string, path: string, body?: unknown) {
  const req = new NextRequest(`${ORIGIN}/api${path}`, {
    method,
    headers: { host: "localhost:3000", ...(method !== "GET" ? { origin: ORIGIN, "x-ischoolie-csrf": "1", "content-type": "application/json" } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const [p, q] = path.split("?");
  void q;
  return dispatch(req, p.split("/").filter(Boolean).map(decodeURIComponent));
}

async function json(res: Response) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- loose JSON assertions in tests
  return (await res.json()) as { data?: any; error?: { code: string; message: string } };
}

const acct = (email = `${crypto.randomUUID().slice(0, 8)}@example.test`, name = "", emailVerified = true): SignedInAccount => ({ id: `user_${crypto.randomUUID()}`, email, emailVerified, name });

beforeAll(async () => {
  const ws = await liveWorkspace();
  wsId = ws.id;
  if ((await prisma.user.count({ where: { workspaceId: wsId, isSeedActor: true } })) === 0) {
    await prisma.$transaction((tx) => seedWorkspace(tx, wsId), { timeout: 60_000 });
  }
});
afterAll(async () => {
  await prisma.$disconnect();
});

describe("viewer resolution from the signed-in account", () => {
  it("no account → read-only guest in the LIVE workspace", async () => {
    const ctx = await contextFromAccount(null);
    expect(ctx.viewer).toBe("guest");
    expect(ctx.mode).toBe("live");
    expect(ctx.workspace.kind).toBe("LIVE");
    expect(ctx.capabilities).toEqual({ switchActor: false, resetWorkspace: false });
  });

  it("signed-in account without a profile → onboarding, with suggestions from the account", async () => {
    const c = acct("Ada.Lovelace@example.test", "Ada L.");
    const ctx = await contextFromAccount(c);
    expect(ctx.viewer).toBe("onboarding");
    expect(ctx.auth?.subject).toBe(c.id);
    expect(ctx.auth?.suggestion).toEqual({ displayName: "Ada L.", handle: "ada_lovelace" });
    expect(suggestionsFor({ email: "a@b.c" }).handle).toBe("");
    expect(suggestionsFor({ name: "", email: "sam.k@example.test" })).toEqual({ displayName: "sam.k", handle: "sam_k" });
  });

  it("a profile is linked to its WorkOS user: (provider \"workos\", subject = WorkOS user id)", async () => {
    const c = acct("migrated@example.test", "Migrated Person");
    const r = await createMemberProfile(c, { handle: `g${key().slice(0, 10)}`, displayName: "Migrated Person" });
    const link = await prisma.authIdentity.findFirstOrThrow({ where: { subject: c.id } });
    expect(link.provider).toBe(AUTH_PROVIDER);
    // A row still labelled "supabase" isn't honoured for an account WorkOS hasn't verified.
    await prisma.authIdentity.update({ where: { id: link.id }, data: { provider: "supabase" } });
    expect((await contextFromAccount({ ...c, emailVerified: false })).viewer).toBe("onboarding");
    await prisma.authIdentity.update({ where: { id: link.id }, data: { provider: AUTH_PROVIDER } });
    const ctx = await contextFromAccount(c);
    expect(ctx.viewer).toBe("member");
    expect(ctx.actor.handle).toBe(r.handle);
  });

  it("an account imported from Supabase claims its old profile at first sign-in, once", async () => {
    const supabaseId = crypto.randomUUID();
    const owner = acct("claim@example.test", "Claim Me");
    const r = await createMemberProfile(owner, { handle: `c${key().slice(0, 10)}`, displayName: "Claim Me" });
    // The profile as production has it today: linked to the Supabase account.
    await prisma.authIdentity.update({ where: { provider_subject: { provider: AUTH_PROVIDER, subject: owner.id } }, data: { provider: "supabase", subject: supabaseId } });
    // An unverified WorkOS sign-up with the same email doesn't reach it.
    expect((await contextFromAccount(acct("claim@example.test", "Claim Me", false))).viewer).toBe("onboarding");
    // The imported WorkOS user (external_id = the Supabase id) gets the profile; the link is relabelled.
    const imported: SignedInAccount = { ...acct("claim@example.test", "Claim Me"), externalId: supabaseId };
    const ctx = await contextFromAccount(imported);
    expect(ctx.viewer).toBe("member");
    expect(ctx.actor.handle).toBe(r.handle);
    expect(await prisma.authIdentity.findFirstOrThrow({ where: { userId: ctx.actor.id } })).toMatchObject({ provider: AUTH_PROVIDER, subject: imported.id });
    expect((await contextFromAccount(imported)).actor.handle).toBe(r.handle);
    // Claimed once: another account carrying the same external id gets nothing.
    expect((await contextFromAccount({ ...acct(), externalId: supabaseId })).viewer).toBe("onboarding");
  });

  it("without an import, a verified WorkOS email claims the one Supabase-era profile with that email", async () => {
    const email = `old-${key().slice(0, 8)}@example.test`;
    const owner = acct(email, "Old Member");
    const r = await createMemberProfile(owner, { handle: `o${key().slice(0, 10)}`, displayName: "Old Member" });
    await prisma.authIdentity.update({ where: { provider_subject: { provider: AUTH_PROVIDER, subject: owner.id } }, data: { provider: "supabase", subject: crypto.randomUUID() } });
    expect((await contextFromAccount(acct(email.toUpperCase(), "Old Member", false))).viewer).toBe("onboarding");
    const ctx = await contextFromAccount(acct(email.toUpperCase(), "Old Member"));
    expect(ctx.viewer).toBe("member");
    expect(ctx.actor.handle).toBe(r.handle);

    // Two Supabase-era profiles with one email: ambiguous, nobody gets either.
    const dupEmail = `dup-${key().slice(0, 8)}@example.test`;
    for (const n of [1, 2]) {
      const o = acct(dupEmail, `Dup ${n}`);
      await createMemberProfile(o, { handle: `d${n}${key().slice(0, 9)}`, displayName: `Dup ${n}` });
      await prisma.authIdentity.update({ where: { provider_subject: { provider: AUTH_PROVIDER, subject: o.id } }, data: { provider: "supabase", subject: crypto.randomUUID() } });
    }
    expect((await contextFromAccount(acct(dupEmail))).viewer).toBe("onboarding");
  });

  it("onboarding creates exactly one profile per identity; then the viewer is a member", async () => {
    const c = acct("new@example.test");
    const handle = `m${key().slice(0, 10)}`;
    const r = await createMemberProfile(c, { handle, displayName: "  New   Member " });
    expect(r.handle).toBe(handle);
    const ctx = await contextFromAccount(c);
    expect(ctx.viewer).toBe("member");
    expect(ctx.actor.handle).toBe(handle);
    const user = await prisma.user.findUniqueOrThrow({ where: { id: ctx.actor.id }, include: { authIdentity: true, preferences: true } });
    expect(user.displayName).toBe("New Member");
    expect(user.isSeedActor).toBe(false);
    expect(user.authIdentity?.email).toBe("new@example.test");
    expect(user.preferences).not.toBeNull();
    await expectCode(createMemberProfile(c, { handle: `x${key().slice(0, 10)}`, displayName: "Again" }), "CONFLICT");
  });

  it("rejects taken, reserved and malformed usernames", async () => {
    // An address WorkOS hasn't confirmed can't claim a username.
    await expectCode(createMemberProfile(acct(undefined, "Unconfirmed", false), { handle: `u${key().slice(0, 10)}`, displayName: "Unconfirmed" }), "FORBIDDEN");
    await expectCode(createMemberProfile(acct(), { handle: "maya_learns", displayName: "Copy" }), "CONFLICT");
    await expectCode(createMemberProfile(acct(), { handle: "signin", displayName: "R" }), "VALIDATION");
    await expectCode(createMemberProfile(acct(), { handle: "a b", displayName: "R" }), "VALIDATION");
    expect((await handleAvailable("MAYA_LEARNS")).available).toBe(false);
    expect((await handleAvailable(`free${key().slice(0, 8)}`)).available).toBe(true);
  });
});

describe("guest (signed out) access through the API", () => {
  it("can read the public timeline, posts, profiles, search and explore", async () => {
    account = null;
    const session = await json(await call("GET", "/session"));
    expect(session.data.viewer).toBe("guest");
    expect(session.data.badges).toEqual({ notifications: 0, messages: 0, followRequests: 0 });

    const home = await json(await call("GET", "/timeline/home"));
    expect(home.data.posts.length).toBeGreaterThan(0);
    // Public timeline: no protected authors.
    for (const p of home.data.posts) expect(p.author.isProtected).toBe(false);

    const postId = home.data.posts[0].id;
    const before = await prisma.postEvent.count({ where: { postId } });
    expect((await call("GET", `/posts/${postId}/detail`)).status).toBe(200);
    expect(await prisma.postEvent.count({ where: { postId } })).toBe(before);

    expect((await call("GET", "/users/maya_learns")).status).toBe(200);
    expect((await call("GET", "/users/maya_learns/timeline")).status).toBe(200);
    expect((await call("GET", "/explore/trends")).status).toBe(200);
    const searches = await prisma.recentSearch.count();
    const res = await call("GET", "/search?q=orbits");
    expect(res.status).toBe(200);
    expect(await prisma.recentSearch.count()).toBe(searches);
  });

  it("cannot see a protected account's posts", async () => {
    account = null;
    const protectedUser = await prisma.user.findFirstOrThrow({ where: { workspaceId: wsId, isProtected: true } });
    const res = await json(await call("GET", `/users/${protectedUser.handle}/timeline`));
    expect(res.error?.code).toBe("PROTECTED");
  });

  it.each([
    ["PUT", "/posts/:post/like"],
    ["PUT", "/posts/:post/repost"],
    ["PUT", "/posts/:post/bookmark"],
    ["POST", "/posts"],
    ["PUT", "/users/maya_learns/follow"],
    ["POST", "/conversations"],
    ["GET", "/conversations"],
    ["GET", "/notifications"],
    ["GET", "/bookmarks"],
    ["GET", "/drafts"],
    ["PATCH", "/me/profile"],
    ["POST", "/reports"],
    ["GET", "/stream"],
    ["GET", "/search/history"],
  ])("%s %s → SIGN_UP_REQUIRED (401) and nothing is written", async (method, pattern) => {
    account = null;
    const post = await prisma.post.findFirstOrThrow({ where: { workspaceId: wsId, deletedAt: null } });
    const counts = async () => Promise.all([prisma.like.count(), prisma.repost.count(), prisma.bookmark.count(), prisma.post.count(), prisma.follow.count(), prisma.conversation.count(), prisma.report.count()]);
    const before = await counts();
    const res = await call(method, pattern.replace(":post", post.id), method === "GET" ? undefined : { items: [{ text: "hi", mediaIds: [], poll: null }], replyAudience: "EVERYONE", replyToId: null, quotedPostId: null, clientKey: key(), handles: ["maya_learns"] });
    expect(res.status).toBe(401);
    expect((await json(res)).error?.code).toBe("SIGN_UP_REQUIRED");
    expect(await counts()).toEqual(before);
  });

  it("every guest-allowed route is a GET", () => {
    for (const r of routes) if (r.guest) expect(r.method).toBe("GET");
    expect([...GUEST_READ_ROUTES].every((k) => routes.some((r) => `${r.method} ${r.pattern}` === k))).toBe(true);
  });
});

describe("onboarding viewers and members", () => {
  it("onboarding viewers can only read and finish onboarding", async () => {
    account = acct("onb@example.test", "Onboarding Person");
    const info = await json(await call("GET", "/onboarding"));
    expect(info.data.suggestion.displayName).toBe("Onboarding Person");
    expect((await json(await call("POST", "/posts", { items: [{ text: "x", mediaIds: [], poll: null }], replyAudience: "EVERYONE", replyToId: null, quotedPostId: null, clientKey: key() }))).error?.code).toBe("ONBOARDING_REQUIRED");
    const handle = `o${key().slice(0, 10)}`;
    const created = await call("POST", "/onboarding", { handle, displayName: "Onboarding Person" });
    expect(created.status).toBe(200);
    // Now a member: can post, and the session reflects the profile.
    const session = await json(await call("GET", "/session"));
    expect(session.data.viewer).toBe("member");
    expect(session.data.actor.handle).toBe(handle);
    expect(session.data.account.email).toBe("onb@example.test");
    const posted = await call("POST", "/posts", { items: [{ text: "Hello from a real member", mediaIds: [], poll: null }], replyAudience: "EVERYONE", replyToId: null, quotedPostId: null, clientKey: key() });
    expect(posted.status).toBe(200);
    expect((await json(await call("GET", "/onboarding"))).error?.code).toBe("CONFLICT");
  });

  it("members get no demo controls", async () => {
    const c = acct();
    await createMemberProfile(c, { handle: `d${key().slice(0, 10)}`, displayName: "D" });
    account = c;
    const ctx: RequestContext = await contextFromAccount(c);
    expect(ctx.capabilities.switchActor).toBe(false);
    expect((await json(await call("POST", "/session/reset", { confirm: "RESET" }))).error?.code).toBe("FORBIDDEN");
    expect((await json(await call("POST", "/session/actor", { handle: "maya_learns" }))).error?.code).toBe("FORBIDDEN");
  });
});
