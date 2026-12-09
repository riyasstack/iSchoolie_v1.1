/**
 * Parity: posts (publishing, the post page, engagement lists, likes, reposts, bookmarks, pins,
 * hidden replies, muted conversations, polls, activity) and bookmarks.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { Parity, parityEnabled } from "./harness";

const key = () => randomUUID().replace(/-/g, "");
const compose = (text: string, extra: Record<string, unknown> = {}) => ({
  items: [{ text, mediaIds: [], poll: null }],
  replyAudience: "EVERYONE",
  replyToId: null,
  quotedPostId: null,
  clientKey: key(),
  ...extra,
});

describe.skipIf(!parityEnabled)("parity: posts", () => {
  const p = new Parity();
  const ids: Record<string, string> = {};
  beforeAll(async () => {
    await p.start();
    for (const [k, text] of Object.entries({
      orbits: "Friday demo: orbits",
      sketch: "Sketchbook page 14",
      poll: "How do you structure study sessions?",
      closedPoll: "Genre for the winter reading list?",
      thread4: "4/ Sleep is a study technique",
      replyToDeleted: "@theo_math Wait, I think",
      quoteOfDeleted: "Saving this one for the next puzzle night.",
      profReply: "@maya_learns The stapler-pendulum",
    })) ids[k] = await p.postId(text);
  }, 300_000);
  afterAll(() => p.stop());

  const same = async (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, body?: unknown) => {
    const c = await p.same(method, path, body);
    expect(c.new, `${method} ${path}`).toEqual(c.old);
    return c;
  };

  it("reads posts, the post page and engagement lists as different people", async () => {
    for (const who of [null, "maya_learns", "omar_runs", "jordan_private", "riley_locked"]) {
      p.as(who);
      for (const k of Object.keys(ids)) {
        await same("GET", `/posts/${ids[k]}`);
        await same("GET", `/posts/${ids[k]}/detail`);
        await same("GET", `/posts/${ids[k]}/detail?hidden=1`);
        await same("GET", `/posts/${ids[k]}/likes`);
        await same("GET", `/posts/${ids[k]}/reposts`);
        await same("GET", `/posts/${ids[k]}/quotes`);
      }
      await same("GET", `/posts/does-not-exist`);
      await same("GET", `/posts/bad id!`);
    }
  });

  it("activity is for the author only", async () => {
    await p.as("prof_lindqvist").same("GET", `/posts/${ids.orbits}/detail`);
    p.as("maya_learns");
    await same("GET", `/posts/${ids.orbits}/detail`); // records a detail open
    p.as("prof_lindqvist");
    await same("GET", `/posts/${ids.orbits}/activity`);
    p.as("maya_learns");
    await same("GET", `/posts/${ids.orbits}/activity`);
  });

  it("likes, reposts, bookmarks and muted conversations, on and off", async () => {
    p.as("omar_runs");
    for (const toggle of ["like", "repost", "bookmark", "mute-conversation"]) {
      await same("PUT", `/posts/${ids.orbits}/${toggle}`);
      await same("PUT", `/posts/${ids.orbits}/${toggle}`);
      await same("DELETE", `/posts/${ids.orbits}/${toggle}`);
    }
    // Protected posts can't be reposted; the visitor can't do any of it.
    await same("PUT", `/posts/${ids.sketch}/repost`);
    await same("PUT", `/posts/${ids.sketch}/like`);
    p.as(null);
    await same("PUT", `/posts/${ids.orbits}/like`);
    // The author sees the notifications those caused.
    p.as("prof_lindqvist");
    await same("GET", "/notifications");
  });

  it("bookmarks list and clearing them", async () => {
    p.as("maya_learns");
    await same("PUT", `/posts/${ids.orbits}/bookmark`);
    await same("GET", "/bookmarks");
    await same("DELETE", "/bookmarks");
    await same("GET", "/bookmarks");
  });

  it("pins, hidden replies and deleting", async () => {
    p.as("maya_learns");
    await same("PUT", `/posts/${ids.thread4}/pin`);
    await same("DELETE", `/posts/${ids.thread4}/pin`);
    await same("PUT", `/posts/${ids.orbits}/pin`);
    p.as("maya_learns");
    await same("PUT", `/posts/${ids.profReply}/hide`);
    await same("GET", `/posts/${ids.profReply}`);
    await same("DELETE", `/posts/${ids.profReply}/hide`);
    p.as("omar_runs");
    await same("PUT", `/posts/${ids.profReply}/hide`);
    await same("DELETE", `/posts/${ids.orbits}`);
    p.as("maya_learns");
    await same("DELETE", `/posts/${ids.replyToDeleted}`);
    await same("DELETE", `/posts/${ids.replyToDeleted}`);
    await same("GET", `/posts/${ids.replyToDeleted}/detail`);
  });

  it("polls: vote once, not in your own, not after it closes", async () => {
    const pollPost = (await p.rows<{ id: string }>(`SELECT o.id FROM "PollOption" o JOIN "Poll" pl ON pl.id = o."pollId" WHERE pl."postId" = $1 ORDER BY o.position`, [ids.poll])).map((r) => r.id);
    const closed = (await p.rows<{ id: string }>(`SELECT o.id FROM "PollOption" o JOIN "Poll" pl ON pl.id = o."pollId" WHERE pl."postId" = $1 ORDER BY o.position`, [ids.closedPoll])).map((r) => r.id);
    p.as("newbie_nia");
    await same("POST", `/posts/${ids.poll}/vote`, { optionId: pollPost[1] });
    await same("POST", `/posts/${ids.poll}/vote`, { optionId: pollPost[2] });
    await same("POST", `/posts/${ids.poll}/vote`, { optionId: "nope" });
    await same("POST", `/posts/${ids.closedPoll}/vote`, { optionId: closed[0] });
    p.as("maya_learns");
    await same("POST", `/posts/${ids.poll}/vote`, { optionId: pollPost[0] });
  });

  it("publishes posts, threads, replies, quotes and polls; retries return the same posts", async () => {
    p.as("amir_codes");
    const first = compose("Hello from the parity test #physics @maya_learns https://example.org/x");
    await same("POST", "/posts", first);
    await same("POST", "/posts", first); // same clientKey: same answer
    await same("POST", "/posts", compose("A thread", { items: [{ text: "1/ one", mediaIds: [], poll: null }, { text: "2/ two", mediaIds: [], poll: null }] }));
    await same("POST", "/posts", compose("@prof_lindqvist replying", { replyToId: ids.orbits }));
    await same("POST", "/posts", compose("quoting this", { quotedPostId: ids.orbits }));
    await same("POST", "/posts", compose("which one?", { items: [{ text: "which one?", mediaIds: [], poll: { choices: ["a", "b"], durationMinutes: 60 } }] }));
    await same("POST", "/posts", compose("only mentioned", { replyAudience: "MENTIONED" }));
    // Refusals.
    await same("POST", "/posts", compose("reply to a deleted post", { replyToId: ids.replyToDeleted }));
    await same("POST", "/posts", compose("quote a missing post", { quotedPostId: "missing" }));
    await same("POST", "/posts", compose("", {}));
    await same("POST", "/posts", compose("x".repeat(400)));
    await same("POST", "/posts", compose("bad media", { items: [{ text: "x", mediaIds: ["nope"], poll: null }] }));
    // Mentioned people see it in their notifications; the timeline shows the new posts.
    p.as("maya_learns");
    await same("GET", "/notifications?tab=mentions");
    p.as("amir_codes");
    await same("GET", "/timeline/latest");
  });
});
