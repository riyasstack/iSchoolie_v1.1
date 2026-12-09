/** Parity: profiles, profile timelines, connections, follows, requests, blocks, mutes, suggestions, account settings. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Parity, parityEnabled } from "./harness";

type M = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

describe.skipIf(!parityEnabled)("parity: people", () => {
  const p = new Parity();
  beforeAll(() => p.start(), 300_000);
  afterAll(() => p.stop());
  const same = async (method: M, path: string, body?: unknown) => {
    const c = await p.same(method, path, body);
    expect(c.new, `${method} ${path}`).toEqual(c.old);
  };

  const HANDLES = ["maya_learns", "jordan_private", "riley_locked", "suspended_acct", "spam_bot_99", "nobody_here", "MAYA_LEARNS"];

  it("profiles, their timelines and connection lists, as different people", async () => {
    for (const who of [null, "maya_learns", "omar_runs", "jordan_private"]) {
      p.as(who);
      for (const h of HANDLES) {
        await same("GET", `/users/${h}`);
        for (const tab of ["posts", "with_replies", "media", "likes"]) await same("GET", `/users/${h}/timeline?tab=${tab}`);
        await same("GET", `/users/${h}/followers`);
        await same("GET", `/users/${h}/following`);
        await same("GET", `/users/${h}/followers?q=a`);
      }
      await same("GET", "/suggestions");
      await same("GET", "/suggestions?limit=10");
    }
  });

  it("follow requests, mentions, blocked and muted lists", async () => {
    for (const who of ["maya_learns", "jordan_private", "riley_locked", "loud_larry"]) {
      p.as(who);
      await same("GET", "/follow-requests");
      await same("GET", "/mentions?q=maya");
      // Not compared: queries matching more than 20 people (the old API returned an arbitrary 20).
      await same("GET", "/me/blocked");
      await same("GET", "/me/muted");
    }
  });

  it("following, alerts, unfollowing; requests to protected accounts", async () => {
    p.as("newbie_nia");
    await same("PUT", "/users/maya_learns/follow");
    await same("PUT", "/users/maya_learns/notify");
    await same("DELETE", "/users/maya_learns/notify");
    await same("DELETE", "/users/maya_learns/follow");
    await same("PUT", "/users/maya_learns/notify");
    await same("PUT", "/users/newbie_nia/follow");
    await same("PUT", "/users/suspended_acct/follow");
    await same("PUT", "/users/jordan_private/follow");
    await same("GET", "/follow-requests");
    p.as("jordan_private");
    await same("GET", "/notifications");
    await same("POST", "/follow-requests/newbie_nia/accept");
    await same("POST", "/follow-requests/newbie_nia/accept");
    p.as("newbie_nia");
    await same("GET", "/notifications");
    await same("GET", "/users/jordan_private/timeline");
    await same("PUT", "/users/riley_locked/follow");
    await same("DELETE", "/users/riley_locked/follow");
    p.as("riley_locked");
    await same("GET", "/follow-requests");
    await same("GET", "/notifications");
  });

  it("blocking removes follows both ways and list memberships; muting; undo", async () => {
    p.as("maya_learns");
    await same("PUT", "/users/amir_codes/block");
    await same("GET", "/users/amir_codes");
    await same("GET", "/me/blocked");
    p.as("amir_codes");
    await same("GET", "/users/maya_learns");
    await same("PUT", "/users/maya_learns/follow");
    p.as("maya_learns");
    await same("DELETE", "/users/amir_codes/block");
    await same("PUT", "/users/loud_larry/mute");
    await same("GET", "/me/muted");
    await same("GET", "/timeline/latest");
    await same("DELETE", "/users/loud_larry/mute");
    await same("PUT", "/users/maya_learns/block");
    await same("PUT", "/users/maya_learns/mute");
    await same("PUT", "/users/maya_learns/nonsense");
  });

  it("profile and account settings", async () => {
    p.as("omar_runs");
    await same("PATCH", "/me/profile", { displayName: "Omar F.", bio: "Runs. Coffee.", location: "Cairo", website: "https://example.org/omar", avatarMediaId: null, bannerMediaId: null });
    await same("PATCH", "/me/profile", { displayName: "", bio: "", location: "", website: "", avatarMediaId: null, bannerMediaId: null });
    await same("PATCH", "/me/profile", { displayName: "x", bio: "", location: "", website: "", avatarMediaId: "missing", bannerMediaId: null });
    await same("PATCH", "/me/account", { dmPolicy: "FOLLOWING" });
    await same("PATCH", "/me/account", { handle: "maya_learns" });
    await same("PATCH", "/me/account", { handle: "settings" });
    await same("PATCH", "/me/account", { isProtected: true });
    p.as("zara_designs");
    await same("PUT", "/users/omar_runs/follow");
    p.as("omar_runs");
    await same("GET", "/follow-requests");
    await same("PATCH", "/me/account", { isProtected: false });
    await same("GET", "/users/omar_runs/followers");
    p.as(null);
    await same("PATCH", "/me/account", { isProtected: false });
  });
});
