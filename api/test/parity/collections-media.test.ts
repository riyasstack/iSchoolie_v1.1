/** Parity: lists, topics, moments, drafts, scheduled posts, uploads and media delivery. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import sharp from "sharp";
import { Parity, parityEnabled } from "./harness";

type M = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

describe.skipIf(!parityEnabled)("parity: lists, topics, moments, drafts, media", () => {
  const p = new Parity();
  beforeAll(() => p.start(), 300_000);
  afterAll(() => p.stop());
  const same = async (method: M, path: string, body?: unknown) => {
    const r = await p.both(method, path, body);
    const c = p.compare(r);
    expect(c.new, `${method} ${path}`).toEqual(c.old);
    return r.old.body as { data: any };
  };

  /** Lists the old API returned in no defined order: compare as sets. */
  const sameSet = async (path: string) => {
    const r = await p.both("GET", path);
    const sort = (b: any) => {
      if (!b?.data) return b;
      const byId = (a: { id: string }[]) => [...a].sort((x, y) => x.id.localeCompare(y.id));
      if (Array.isArray(b.data)) return { ...b, data: byId(b.data) };
      return { ...b, data: { ...b.data, yours: b.data.yours && byId(b.data.yours), discover: b.data.discover && byId(b.data.discover) } };
    };
    const c = p.compare({ old: { ...r.old, body: sort(r.old.body) }, new: { ...r.new, body: sort(r.new.body) } });
    expect(c.new, path).toEqual(c.old);
  };

  it("lists: reading, as different people", async () => {
    const lists = await p.rows<{ id: string }>(`SELECT id FROM "List" ORDER BY name`);
    for (const who of [null, "maya_learns", "robotics_club", "amir_codes", "stargazer_sam"]) {
      p.as(who);
      if (who) await sameSet("/lists");
      for (const l of lists) {
        await same("GET", `/lists/${l.id}`);
        await same("GET", `/lists/${l.id}/timeline`);
        await same("GET", `/lists/${l.id}/members`);
        await same("GET", `/lists/${l.id}/followers`);
      }
      for (const h of ["maya_learns", "amir_codes", "priya_reads"]) {
        await sameSet(`/users/${h}/lists`);
        await sameSet(`/users/${h}/memberships`);
        if (who) await same("GET", `/users/${h}/list-membership`);
      }
    }
  });

  it("lists: create, edit, members, subscribe, pin, make private, delete", async () => {
    p.as("theo_math");
    const l = await same("POST", "/lists", { name: "Math friends", description: "Numbers people", isPrivate: false, bannerMediaId: null });
    const id = l.data.id;
    await same("PUT", `/lists/${id}/members/maya_learns`);
    await same("PUT", `/lists/${id}/members/suspended_acct`);
    await same("PUT", `/lists/${id}/members/nobody_here`);
    await same("PATCH", `/lists/${id}`, { name: "Math crew", description: "", isPrivate: false, bannerMediaId: null });
    p.as("sofia_chess");
    await same("PUT", `/lists/${id}/subscription`);
    await same("PUT", `/lists/${id}/pin`);
    await sameSet("/lists");
    await same("PUT", `/lists/${id}/members/amir_codes`);
    p.as("theo_math");
    await same("PATCH", `/lists/${id}`, { name: "Math crew", description: "", isPrivate: true, bannerMediaId: null });
    p.as("sofia_chess");
    await same("GET", `/lists/${id}`);
    p.as("theo_math");
    await same("DELETE", `/lists/${id}/members/maya_learns`);
    await same("PUT", `/lists/${id}/subscription`);
    await same("DELETE", `/lists/${id}`);
    await same("GET", `/lists/${id}`);
  });

  it("topics: list, read, follow, unfollow", async () => {
    const topics = await p.rows<{ slug: string }>(`SELECT slug FROM "Topic"`);
    for (const who of [null, "maya_learns"]) {
      p.as(who);
      await same("GET", "/topics");
      for (const tp of topics) {
        await same("GET", `/topics/${tp.slug}`);
        await same("GET", `/topics/${tp.slug}/timeline`);
      }
      await same("GET", "/topics/nope");
    }
    p.as("newbie_nia");
    await same("PUT", `/topics/${topics[0]!.slug}/follow`);
    await same("GET", "/topics");
    await same("GET", "/timeline/home");
    await same("DELETE", `/topics/${topics[0]!.slug}/follow`);
  });

  it("moments: read, create, edit, publish, delete", async () => {
    const moments = await p.rows<{ id: string }>(`SELECT id FROM "Moment"`);
    for (const who of [null, "maya_learns", "omar_runs"]) {
      p.as(who);
      await same("GET", "/moments");
      for (const m of moments) await same("GET", `/moments/${m.id}`);
    }
    const posts = (await p.rows<{ id: string }>(`SELECT p.id FROM "Post" p JOIN "User" u ON u.id = p."authorId" WHERE NOT u."isProtected" AND p."deletedAt" IS NULL ORDER BY p."createdAt" DESC LIMIT 3`)).map((r) => r.id);
    const locked = (await p.rows<{ id: string }>(`SELECT p.id FROM "Post" p JOIN "User" u ON u.id = p."authorId" WHERE u."isProtected" LIMIT 1`)).map((r) => r.id);
    p.as("lucia_writes");
    const m = await same("POST", "/moments", { title: "Week in review", description: "", coverMediaId: null, postIds: posts });
    await same("POST", "/moments", { title: "Bad", description: "", coverMediaId: null, postIds: locked });
    await same("PATCH", `/moments/${m.data.moment.id}`, { title: "Week in review!", description: "Edited", coverMediaId: null, postIds: posts.slice(0, 2) });
    await same("POST", `/moments/${m.data.moment.id}/publish`, { publish: true });
    p.as("omar_runs");
    await same("GET", "/moments");
    await same("PATCH", `/moments/${m.data.moment.id}`, { title: "x", description: "", coverMediaId: null, postIds: [] });
    p.as("lucia_writes");
    await same("POST", `/moments/${m.data.moment.id}/publish`, { publish: false });
    await same("DELETE", `/moments/${m.data.moment.id}`);
  });

  it("drafts and scheduled posts", async () => {
    const draft = { payload: { items: [{ text: "A draft", mediaIds: [], poll: null }], replyAudience: "EVERYONE", replyToId: null, quotedPostId: null } };
    p.as("maya_learns");
    await same("GET", "/drafts");
    await same("GET", "/scheduled");
    const d = await same("POST", "/drafts", draft);
    await same("PUT", `/drafts/${d.data.id}`, { payload: { ...draft.payload, items: [{ text: "Edited draft", mediaIds: [], poll: null }] } });
    await same("PUT", "/drafts/nope", draft);
    await same("GET", "/drafts");
    await same("DELETE", `/drafts/${d.data.id}`);
    const when = new Date(Date.now() + 3 * 86400_000).toISOString();
    const sch = await same("POST", "/scheduled", { payload: draft.payload, scheduledFor: when, timezone: "Asia/Kolkata" });
    await same("POST", "/scheduled", { payload: draft.payload, scheduledFor: new Date(Date.now() - 1000).toISOString(), timezone: "UTC" });
    await same("PUT", `/scheduled/${sch.data.id}`, { payload: draft.payload, scheduledFor: new Date(Date.now() + 4 * 86400_000).toISOString(), timezone: "UTC" });
    await same("GET", "/scheduled");
    await same("DELETE", `/scheduled/${sch.data.id}`);
    await same("DELETE", `/scheduled/${sch.data.id}`);
    await same("POST", "/compose/validate", draft.payload);
    await same("POST", "/compose/validate", { ...draft.payload, items: [] });
  });

  it("uploads, alt text, attaching, delivery and deleting", async () => {
    p.as("zara_designs");
    const png = await sharp({ create: { width: 1200, height: 800, channels: 3, background: { r: 200, g: 80, b: 40 } } }).png().toBuffer();
    const up = await p.bothForm("/media", { scope: "POST", alt: "An orange rectangle" }, { file: { data: png, name: "a.png", type: "image/png" } });
    expect(up.new).toEqual(up.old);
    const bad = await p.bothForm("/media", { scope: "POST" }, { file: { data: Buffer.from("not an image at all"), name: "a.txt", type: "text/plain" } });
    expect(bad.new).toEqual(bad.old);
    const scope = await p.bothForm("/media", { scope: "NOPE" }, { file: { data: png, name: "a.png", type: "image/png" } });
    expect(scope.new).toEqual(scope.old);
    const none = await p.bothForm("/media", { scope: "POST" }, {});
    expect(none.new).toEqual(none.old);
    const mediaId = ((up.old as { body: { data: { id: string } } }).body.data.id).replace(/^<id:|>$/g, "");
    // The comparison paired the two new ids; use the old one (the harness maps it for the new API).
    const oldId = [...(p as unknown as { oldToNew: Map<string, string> }).oldToNew.entries()].find(([, n]) => n === mediaId)?.[0] ?? mediaId;
    await same("PATCH", `/media/${oldId}`, { alt: "Orange" });
    for (const v of ["", "?v=thumb"]) {
      const b = await p.bothBytes(`/media/${oldId}${v}`);
      expect(b.new).toEqual(b.old);
    }
    const ranged = await p.bothBytes(`/media/${oldId}`, { range: "bytes=0-99" });
    expect(ranged.new).toEqual(ranged.old);
    p.as("omar_runs");
    const notMine = await p.bothBytes(`/media/${oldId}`);
    expect(notMine.new).toEqual(notMine.old);
    p.as("zara_designs");
    await same("POST", "/posts", { items: [{ text: "With a photo", mediaIds: [oldId], poll: null }], replyAudience: "EVERYONE", replyToId: null, quotedPostId: null, clientKey: "k".repeat(32) });
    p.as("omar_runs");
    const visible = await p.bothBytes(`/media/${oldId}`);
    expect(visible.new).toEqual(visible.old);
    p.as("zara_designs");
    await same("DELETE", `/media/${oldId}`);
    // Seeded avatars and GIFs.
    const avatar = (await p.rows<{ id: string }>(`SELECT "avatarMediaId" AS id FROM "User" WHERE handle = 'maya_learns'`))[0]!.id;
    p.as(null);
    const av = await p.bothBytes(`/media/${avatar}`);
    expect(av.new).toEqual(av.old);
    await same("GET", "/gifs");
    const gif = await p.bothBytes("/gifs/bounce.gif");
    expect(gif.new).toEqual(gif.old);
    p.as("zara_designs");
    await same("POST", "/gifs", { file: "clap.gif", scope: "POST" });
    await same("POST", "/gifs", { file: "nope.gif", scope: "POST" });
  });

  it("uploads in parts", async () => {
    p.as("eli_photos");
    const png = await sharp({ create: { width: 300, height: 200, channels: 3, background: { r: 10, g: 120, b: 200 } } }).png().toBuffer();
    const start = await same("POST", "/media/uploads", { size: png.length });
    await same("POST", "/media/uploads", { size: 0 });
    // One part (the file is small); the parts route takes raw bytes, sent to both by hand.
    const oldPart = await p.callOldRaw("PUT", `/media/uploads/${start.data.id}/parts/0`, png);
    const newPart = await p.callNewRaw("PUT", `/media/uploads/${start.data.id}/parts/0`, png);
    const c = p.compare({ old: oldPart, new: newPart });
    expect(c.new).toEqual(c.old);
    const done = await p.bothForm(`/media/uploads/${start.data.id}/complete`, { scope: "POST" }, {});
    expect(done.new).toEqual(done.old);
  });
});
