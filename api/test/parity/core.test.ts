/**
 * Parity: session, badges, timelines, notifications, preferences, muted words and reports.
 * Every request goes to the old API and the new one (see harness.ts) and the answers must match.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Parity, parityEnabled } from "./harness";

const PEOPLE = ["maya_learns", "prof_lindqvist", "jordan_private", "omar_runs", "newbie_nia", "spam_bot_99"];

describe.skipIf(!parityEnabled)("parity: session, timelines, notifications, me", () => {
  const p = new Parity();
  beforeAll(() => p.start(), 300_000);
  afterAll(() => p.stop());

  const reads = ["/session", "/session/badges", "/timeline/latest", "/timeline/home", "/me/preferences", "/notifications", "/notifications?tab=mentions", "/bookmarks", "/me/muted-words", "/me/reports"];

  for (const who of [null, ...PEOPLE]) {
    for (const path of reads) {
      it(`GET ${path} as ${who ?? "a visitor"}`, async () => {
        const c = await p.as(who).same("GET", path);
        expect(c.new).toEqual(c.old);
      });
    }
  }

  it("pages through Latest and Home with their cursors", async () => {
    for (const path of ["/timeline/latest", "/timeline/home"]) {
      let cursor: string | null = null;
      for (let i = 0; i < 3; i++) {
        const r = await p.as("maya_learns").both("GET", cursor ? `${path}?cursor=${encodeURIComponent(cursor)}` : path);
        const c = p.compare(r);
        expect(c.new).toEqual(c.old);
        cursor = (r.old.body as { data: { nextCursor: string | null } }).data.nextCursor;
        if (!cursor) break;
      }
    }
  });

  it("GET /timeline/new", async () => {
    const c = await p.as("maya_learns").same("GET", `/timeline/new?since=${encodeURIComponent(new Date(Date.now() - 7 * 86400_000).toISOString())}`);
    expect(c.new).toEqual(c.old);
  });

  it("refuses bad input the same way", async () => {
    for (const path of ["/timeline/latest?cursor=%%%", "/timeline/new", "/notifications?tab=everything"]) {
      const c = await p.as("maya_learns").same("GET", path);
      expect(c.new).toEqual(c.old);
    }
  });

  it("members-only routes refuse visitors the same way", async () => {
    for (const path of ["/bookmarks", "/notifications", "/me/muted-words"]) {
      const c = await p.as(null).same("GET", path);
      expect(c.new).toEqual(c.old);
    }
  });

  it("preferences: update, then read back", async () => {
    p.as("omar_runs");
    for (const [m, path, body] of [
      ["PATCH", "/me/preferences", { theme: "DIM", notifyLikes: false, fontScale: 110 }],
      ["GET", "/me/preferences", undefined],
      ["PATCH", "/me/preferences", { theme: "NOPE" }],
    ] as const) {
      const c = await p.same(m, path, body);
      expect(c.new).toEqual(c.old);
    }
  });

  it("muted words: add, list, remove", async () => {
    p.as("newbie_nia");
    let c = await p.same("POST", "/me/muted-words", { phrase: "spoilers", inHome: true, inNotifications: false, durationHours: null });
    expect(c.new).toEqual(c.old);
    c = await p.same("POST", "/me/muted-words", { phrase: "x", inHome: false, inNotifications: false, durationHours: 24 });
    expect(c.new).toEqual(c.old);
    const id = (await p.callOld("GET", "/me/muted-words")).body as { data: { id: string }[] };
    c = await p.same("DELETE", `/me/muted-words/${id.data[0]!.id}`);
    expect(c.new).toEqual(c.old);
    c = await p.same("DELETE", `/me/muted-words/nope`);
    expect(c.new).toEqual(c.old);
  });

  it("reports: file one, list them", async () => {
    p.as("maya_learns");
    const spam = p.user("spam_bot_99").id;
    for (const [m, path, body] of [
      ["POST", "/reports", { targetType: "USER", targetId: spam, category: "spam", details: "prizes" }],
      ["POST", "/reports", { targetType: "POST", targetId: "missing", category: "spam", details: "" }],
      ["GET", "/me/reports", undefined],
    ] as const) {
      const c = await p.same(m, path, body);
      expect(c.new).toEqual(c.old);
    }
  });

  it("marking notifications read returns the new badge counts", async () => {
    const c = await p.as("prof_lindqvist").same("POST", "/notifications/read", {});
    expect(c.new).toEqual(c.old);
    const after = await p.same("GET", "/notifications");
    expect(after.new).toEqual(after.old);
  });
});
