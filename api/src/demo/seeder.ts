/**
 * Seeds one demo workspace from the deterministic fixtures. Ported from
 * web/src/server/seed/seeder.ts: the same content on every run, timestamps relative to `now` so
 * the demo feels current, and engagement as real Like/Repost/Vote rows from seeded accounts by a
 * deterministic rule (no free-floating counters).
 *
 * Runs only in the demo database, as ischoolie_demo_seed (it writes as 27 fictional people at
 * once, which row-level security wouldn't allow any single person).
 */
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import * as t from "../db/schema";
import type { Tx } from "../db/tx";
import { extractHashtags, extractMentions } from "@ischoolie/shared/text";
import { dedupeKeys } from "../social/notifications";
import {
  BLOCKS, DEFAULT_ACTOR, FOLLOWS, GIF_DIMS, MUTED_WORDS, MUTES, NOTIFY_ON, PENDING_REQUESTS, PHOTO_DIMS, SEED_BOOKMARKS,
  SEED_CONVERSATIONS, SEED_DRAFTS, SEED_HIDDEN_REPLIES, SEED_LISTS, SEED_MOMENTS, SEED_PINS, SEED_POSTS, SEED_RECENT_SEARCHES,
  SEED_SAVED_SEARCHES, SEED_SCHEDULED, SEED_TOPICS, SEED_USERS, VIDEO_DIMS, type SeedMediaRef,
} from "./fixtures";

const id = () => randomUUID().replace(/-/g, "");

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 4294967296;
}

/** Inserts many rows in chunks (PostgreSQL allows 65535 parameters per statement). */
async function insertAll<T extends Parameters<Tx["insert"]>[0]>(tx: Tx, table: T, rows: Record<string, unknown>[], onConflictDoNothing = false) {
  for (let i = 0; i < rows.length; i += 500) {
    const q = tx.insert(table).values(rows.slice(i, i + 500) as never);
    await (onConflictDoNothing ? q.onConflictDoNothing() : q);
  }
}

export async function seedWorkspace(tx: Tx, workspaceId: string, now = new Date()): Promise<{ defaultActorId: string }> {
  const ws = workspaceId;
  const at = (minutesAgo: number) => new Date(now.getTime() - minutesAgo * 60_000);
  type Media = typeof t.mediaAsset.$inferInsert;

  // ---- users + profile media -------------------------------------------------
  const userId = new Map<string, string>();
  const users: (typeof t.user.$inferInsert)[] = [];
  const media: Media[] = [];
  for (const u of SEED_USERS) {
    const uid = id();
    userId.set(u.handle, uid);
    let avatarMediaId: string | null = null;
    let bannerMediaId: string | null = null;
    if (!u.noAvatar) {
      avatarMediaId = id();
      bannerMediaId = id();
      media.push(
        { id: avatarMediaId, workspaceId: ws, ownerId: uid, kind: "IMAGE", scope: "PROFILE", mime: "image/jpeg", storageKey: `seed/avatars/${u.handle}.jpg`, width: 400, height: 400, bytes: 0, alt: "" },
        { id: bannerMediaId, workspaceId: ws, ownerId: uid, kind: "IMAGE", scope: "PROFILE", mime: "image/jpeg", storageKey: `seed/banners/${u.handle}.jpg`, width: 1500, height: 500, bytes: 0, alt: "" },
      );
    }
    users.push({
      id: uid,
      workspaceId: ws,
      handle: u.handle,
      handleLower: u.handle.toLowerCase(),
      displayName: u.name,
      bio: u.bio,
      location: u.location ?? "",
      website: u.website ?? "",
      avatarMediaId,
      bannerMediaId,
      isProtected: !!u.protected,
      demoTeamBadge: !!u.team,
      suspended: !!u.suspended,
      dmPolicy: u.dmFollowingOnly ? "FOLLOWING" : "EVERYONE",
      createdAt: at(u.joinedDaysAgo * 1440),
    });
  }
  const U = (h: string) => {
    const v = userId.get(h);
    if (!v) throw new Error(`unknown seed handle ${h}`);
    return v;
  };
  await insertAll(tx, t.user, users);
  // Lets a demo visitor try iSchoolie's side of institution verification by switching identity.
  const [{ kind }] = (await tx.select({ kind: t.demoWorkspace.kind }).from(t.demoWorkspace).where(eq(t.demoWorkspace.id, ws))) as [{ kind: string }];
  if (kind === "DEMO") await tx.insert(t.platformGrant).values({ workspaceId: ws, userId: U("ischoolie_team"), role: "ADMIN" });
  await insertAll(tx, t.preferences, SEED_USERS.map((u) => ({ userId: U(u.handle), workspaceId: ws, updatedAt: now })));

  // ---- graph -------------------------------------------------------------------
  const follows: { workspaceId: string; followerId: string; followeeId: string; notify: boolean; createdAt: Date }[] = [];
  for (const [follower, list] of Object.entries(FOLLOWS))
    for (const followee of list)
      follows.push({
        workspaceId: ws,
        followerId: U(follower),
        followeeId: U(followee),
        notify: NOTIFY_ON.some(([a, b]) => a === follower && b === followee),
        createdAt: at(30 * 1440 * hash(follower + followee) + 60),
      });
  await insertAll(tx, t.follow, follows);
  const followsSet = new Set(follows.map((f) => `${f.followerId}>${f.followeeId}`));
  await insertAll(tx, t.followRequest, PENDING_REQUESTS.map(([a, b]) => ({ id: id(), workspaceId: ws, requesterId: U(a), targetId: U(b), createdAt: at(300) })));
  await insertAll(tx, t.block, BLOCKS.map(([a, b]) => ({ workspaceId: ws, blockerId: U(a), blockedId: U(b) })));
  await insertAll(tx, t.mute, MUTES.map(([a, b]) => ({ workspaceId: ws, muterId: U(a), mutedId: U(b) })));
  await insertAll(tx, t.mutedWord, MUTED_WORDS.map(([a, w]) => ({ id: id(), workspaceId: ws, userId: U(a), phrase: w, phraseLower: w.toLowerCase() })));

  // ---- posts ---------------------------------------------------------------------
  const postId = new Map<string, string>();
  for (const p of SEED_POSTS) postId.set(p.k, id());
  const P = (k: string) => {
    const v = postId.get(k);
    if (!v) throw new Error(`unknown seed post ${k}`);
    return v;
  };
  const byKey = new Map(SEED_POSTS.map((p) => [p.k, p]));
  const rootOf = (k: string): string => {
    let cur = byKey.get(k)!;
    while (cur.reply) cur = byKey.get(cur.reply)!;
    return cur.k;
  };
  const handleSet = new Map(SEED_USERS.map((u) => [u.handle.toLowerCase(), u.handle]));
  const mediaRef = (ref: SeedMediaRef, ownerId: string, scope: "POST" | "MESSAGE") => {
    const mid = id();
    if ("photo" in ref) {
      const [w, h] = PHOTO_DIMS[ref.photo]!;
      media.push({ id: mid, workspaceId: ws, ownerId, kind: "IMAGE", scope, mime: "image/jpeg", storageKey: `seed/photos/${ref.photo}`, width: w, height: h, bytes: 0, alt: ref.alt });
    } else if ("gif" in ref) {
      media.push({ id: mid, workspaceId: ws, ownerId, kind: "GIF", scope, mime: "image/gif", storageKey: `seed/gifs/${ref.gif}`, width: GIF_DIMS[0], height: GIF_DIMS[1], bytes: 0, alt: ref.alt });
    } else {
      media.push({
        id: mid, workspaceId: ws, ownerId, kind: "VIDEO", scope, mime: "video/webm", storageKey: `seed/video/${ref.video}`, thumbKey: `seed/video/${ref.video.replace(/\.webm$/, "-poster.jpg")}`,
        width: VIDEO_DIMS[0], height: VIDEO_DIMS[1], bytes: 0, durationMs: 4000, alt: ref.alt,
      });
    }
    return mid;
  };

  const posts: (typeof t.post.$inferInsert)[] = [];
  const mentions: { workspaceId: string; postId: string; userId: string }[] = [];
  const postMedia: { workspaceId: string; postId: string; mediaId: string; position: number }[] = [];
  const polls: { id: string; workspaceId: string; postId: string; endsAt: Date }[] = [];
  const pollOptions: { id: string; workspaceId: string; pollId: string; position: number; label: string }[] = [];
  const pollFor = new Map<string, { pollId: string; optionIds: string[]; endsAt: Date }>();
  // Parents before children (replies and quotes reference earlier rows).
  const ordered = [...SEED_POSTS].sort((a, b) => b.ago - a.ago);
  for (const p of ordered) {
    const pid = P(p.k);
    const author = U(p.by);
    const createdAt = at(p.ago);
    posts.push({
      id: pid,
      workspaceId: ws,
      authorId: author,
      text: p.text,
      textLower: p.text.toLowerCase(),
      hashtags: extractHashtags(p.text),
      lang: p.lang ?? "en",
      replyToId: p.reply ? P(p.reply) : null,
      conversationId: p.reply ? P(rootOf(p.k)) : null,
      quotedPostId: p.quote ? P(p.quote) : null,
      replyAudience: p.audience ?? "EVERYONE",
      createdAt,
      deletedAt: p.deleted ? at(p.ago - 10) : null,
      sensitive: !!p.sensitive,
    });
    for (const m of extractMentions(p.text)) {
      const h = handleSet.get(m);
      if (h && h !== p.by) mentions.push({ workspaceId: ws, postId: pid, userId: U(h) });
    }
    (p.media ?? []).forEach((ref, i) => postMedia.push({ workspaceId: ws, postId: pid, mediaId: mediaRef(ref, author, "POST"), position: i }));
    if (p.poll) {
      const pollId = id();
      const endsAt = new Date(createdAt.getTime() + p.poll.endsInMinutes * 60_000);
      polls.push({ id: pollId, workspaceId: ws, postId: pid, endsAt });
      const optionIds = p.poll.choices.map((label, i) => {
        const oid = id();
        pollOptions.push({ id: oid, workspaceId: ws, pollId, position: i, label });
        return oid;
      });
      pollFor.set(p.k, { pollId, optionIds, endsAt });
    }
  }

  // ---- conversations (their media is collected before media is inserted)
  const conversations: (typeof t.conversation.$inferInsert)[] = [];
  const participants: (typeof t.participant.$inferInsert)[] = [];
  const messages: (typeof t.message.$inferInsert)[] = [];
  const messageMedia: { workspaceId: string; messageId: string; mediaId: string }[] = [];
  const reactions: { workspaceId: string; messageId: string; userId: string; emoji: string; createdAt: Date }[] = [];
  for (const c of SEED_CONVERSATIONS) {
    const cid = id();
    const oldest = Math.max(...c.messages.map((m) => m.ago));
    conversations.push({
      id: cid,
      workspaceId: ws,
      kind: c.kind,
      name: c.name ?? null,
      directKey: c.kind === "DIRECT" ? c.members.map(U).sort().join(":") : null,
      createdById: U(c.creator),
      createdAt: at(oldest + 1),
      lastMessageAt: at(Math.min(...c.messages.map((m) => m.ago))),
    });
    for (const m of c.members) {
      participants.push({
        workspaceId: ws,
        conversationId: cid,
        userId: U(m),
        role: m === c.creator ? "ADMIN" : "MEMBER",
        status: c.requests?.includes(m) ? "REQUEST" : "ACCEPTED",
        joinedAt: at(oldest + 2),
        lastReadAt: at(c.readAgo?.[m] ?? oldest + 2),
      });
    }
    for (const m of c.messages) {
      const mid = id();
      messages.push({ id: mid, workspaceId: ws, conversationId: cid, senderId: U(m.from), text: m.text, clientKey: `seed-${mid}`, createdAt: at(m.ago), sharedPostId: m.sharePost ? P(m.sharePost) : null });
      if (m.media) messageMedia.push({ workspaceId: ws, messageId: mid, mediaId: mediaRef(m.media, U(m.from), "MESSAGE") });
      for (const [who, emoji] of m.react ?? []) reactions.push({ workspaceId: ws, messageId: mid, userId: U(who), emoji, createdAt: at(m.ago - 1) });
    }
  }

  // Circle and story covers: not post attachments, so their scope says what they are.
  const listBanner = new Map<string, string>();
  for (const l of SEED_LISTS) if (l.banner) listBanner.set(l.key, mediaRef({ photo: l.banner, alt: "" }, U(l.owner), "POST"));
  const momentCover = new Map<string, string>();
  for (const m of SEED_MOMENTS) if (m.cover) momentCover.set(m.key, mediaRef({ photo: m.cover, alt: "" }, U(m.owner), "POST"));
  for (const row of media) {
    if ([...listBanner.values()].includes(row.id!)) row.scope = "LIST";
    if ([...momentCover.values()].includes(row.id!)) row.scope = "MOMENT";
  }

  await insertAll(tx, t.mediaAsset, media);
  await insertAll(tx, t.post, posts);
  await insertAll(tx, t.mention, mentions, true);
  await insertAll(tx, t.postMedia, postMedia);
  await insertAll(tx, t.poll, polls);
  await insertAll(tx, t.pollOption, pollOptions);
  await insertAll(tx, t.conversation, conversations);
  await insertAll(tx, t.participant, participants);
  await insertAll(tx, t.message, messages);
  await insertAll(tx, t.messageAttachment, messageMedia);
  await insertAll(tx, t.messageReaction, reactions);

  // ---- deterministic engagement --------------------------------------------------
  // A seeded account likes/reposts a post when it follows the author (or the post mentions it)
  // and a stable hash of (account, post) falls under the post's heat.
  const likes: { workspaceId: string; userId: string; postId: string; createdAt: Date }[] = [];
  const reposts: { workspaceId: string; userId: string; postId: string; createdAt: Date }[] = [];
  const votes: { workspaceId: string; pollId: string; userId: string; optionId: string; createdAt: Date }[] = [];
  const blocked = new Set(BLOCKS.flatMap(([a, b]) => [`${a}|${b}`, `${b}|${a}`]));
  for (const p of SEED_POSTS) {
    if (p.deleted) continue;
    const author = SEED_USERS.find((u) => u.handle === p.by)!;
    if (author.suspended) continue;
    const heat = p.heat ?? 0.2;
    for (const u of SEED_USERS) {
      if (u.handle === p.by || u.suspended || u.handle === "spam_bot_99" || u.handle === "newbie_nia") continue;
      if (blocked.has(`${u.handle}|${p.by}`)) continue;
      const followsAuthor = followsSet.has(`${U(u.handle)}>${U(p.by)}`);
      if (author.protected && !followsAuthor) continue;
      const mentioned = p.text.toLowerCase().includes(`@${u.handle.toLowerCase()}`);
      if (!followsAuthor && !mentioned) continue;
      const createdAt = at(Math.max(1, p.ago - 5 - Math.floor(hash(u.handle + p.k + "t") * Math.min(p.ago, 600))));
      if (hash(u.handle + p.k + "like") < heat) likes.push({ workspaceId: ws, userId: U(u.handle), postId: P(p.k), createdAt });
      if (!author.protected && hash(u.handle + p.k + "rp") < heat * 0.35) reposts.push({ workspaceId: ws, userId: U(u.handle), postId: P(p.k), createdAt });
      const poll = pollFor.get(p.k);
      if (poll && u.handle !== DEFAULT_ACTOR) {
        const voteAt = Math.min(createdAt.getTime(), poll.endsAt.getTime() - 60_000);
        if (voteAt < now.getTime() && hash(u.handle + p.k + "vote") < 0.85) {
          const idx = Math.floor(hash(u.handle + p.k + "opt") * poll.optionIds.length);
          votes.push({ workspaceId: ws, pollId: poll.pollId, userId: U(u.handle), optionId: poll.optionIds[idx]!, createdAt: new Date(voteAt) });
        }
      }
    }
  }
  await insertAll(tx, t.like, likes);
  await insertAll(tx, t.repost, reposts);
  await insertAll(tx, t.pollVote, votes);

  // ---- lists, topics, moments, bookmarks, pins, hidden replies ------------------
  const listId = new Map<string, string>();
  await insertAll(
    tx,
    t.list,
    SEED_LISTS.map((l, i) => {
      const lid = id();
      listId.set(l.key, lid);
      return { id: lid, workspaceId: ws, ownerId: U(l.owner), name: l.name, description: l.description, isPrivate: !!l.isPrivate, bannerMediaId: listBanner.get(l.key) ?? null, createdAt: at(20 * 1440 - i * 300) };
    }),
  );
  await insertAll(tx, t.listMember, SEED_LISTS.flatMap((l) => l.members.map((m) => ({ workspaceId: ws, listId: listId.get(l.key)!, userId: U(m) }))));
  await insertAll(tx, t.listSubscription, SEED_LISTS.flatMap((l) => (l.subscribers ?? []).map((m) => ({ workspaceId: ws, listId: listId.get(l.key)!, userId: U(m) }))));
  await insertAll(tx, t.listPin, SEED_LISTS.flatMap((l) => (l.pinnedBy ?? []).map((m) => ({ workspaceId: ws, listId: listId.get(l.key)!, userId: U(m) }))));

  const topicRows = SEED_TOPICS.map((tp) => ({ id: id(), workspaceId: ws, slug: tp.slug, name: tp.name, category: tp.category, description: tp.description, keywords: tp.keywords }));
  await insertAll(tx, t.topic, topicRows);
  await insertAll(tx, t.topicFollow, SEED_TOPICS.flatMap((tp, i) => tp.followers.map((f) => ({ workspaceId: ws, topicId: topicRows[i]!.id, userId: U(f) }))));

  for (const m of SEED_MOMENTS) {
    const mid = id();
    await tx.insert(t.moment).values({
      id: mid,
      workspaceId: ws,
      ownerId: U(m.owner),
      title: m.title,
      description: m.description,
      coverMediaId: momentCover.get(m.key) ?? null,
      publishedAt: m.published ? at(2 * 1440) : null,
      createdAt: at(3 * 1440),
      updatedAt: now,
    });
    await insertAll(tx, t.momentItem, m.posts.map((k, i) => ({ workspaceId: ws, momentId: mid, postId: P(k), position: i })));
  }
  await insertAll(tx, t.bookmark, SEED_BOOKMARKS.map(([u, k], i) => ({ workspaceId: ws, userId: U(u), postId: P(k), createdAt: at(60 + i * 90) })));
  for (const [u, k] of SEED_PINS) await tx.update(t.user).set({ pinnedPostId: P(k) }).where(eq(t.user.id, U(u)));
  await insertAll(tx, t.hiddenReply, SEED_HIDDEN_REPLIES.map((k) => ({ workspaceId: ws, postId: P(k), hiddenById: U(SEED_POSTS.find((p) => p.k === rootOf(k))!.by) })));

  // ---- drafts, scheduled posts (with their publication jobs) -------------------
  const payload = (text: string) => ({ items: [{ text, mediaIds: [], poll: null }], replyAudience: "EVERYONE", replyToId: null, quotedPostId: null });
  await insertAll(tx, t.draft, SEED_DRAFTS.map((d) => ({ id: id(), workspaceId: ws, userId: U(d.by), payload: payload(d.text), updatedAt: now })));
  for (const sp of SEED_SCHEDULED) {
    const sid = id();
    const scheduledFor = new Date(now.getTime() + sp.inMinutes * 60_000);
    await tx.insert(t.scheduledPost).values({ id: sid, workspaceId: ws, userId: U(sp.by), timezone: sp.timezone, scheduledFor, payload: payload(sp.text), updatedAt: now });
    await tx.insert(t.job).values({ id: id(), type: "publish_scheduled", uniqueKey: `publish:${sid}:${scheduledFor.getTime()}`, runAt: scheduledFor, payload: { scheduledPostId: sid, scheduledFor: scheduledFor.toISOString() } });
  }
  await insertAll(tx, t.savedSearch, SEED_SAVED_SEARCHES.map(([u, q]) => ({ id: id(), workspaceId: ws, userId: U(u), query: q })));
  await insertAll(tx, t.recentSearch, SEED_RECENT_SEARCHES.map(([u, q], i) => ({ id: id(), workspaceId: ws, userId: U(u), query: q, createdAt: at(30 + i) })));

  // ---- notifications derived from the seeded events ------------------------------
  const notes: (typeof t.notification.$inferInsert)[] = [];
  const postAuthor = new Map(SEED_POSTS.map((p) => [P(p.k), U(p.by)]));
  const postCreated = new Map(SEED_POSTS.map((p) => [P(p.k), at(p.ago)]));
  const blockedIds = new Set(BLOCKS.flatMap(([a, b]) => [`${U(a)}|${U(b)}`, `${U(b)}|${U(a)}`]));
  const allowed = (recipient: string, actor: string) => recipient !== actor && !blockedIds.has(`${recipient}|${actor}`);
  const readBefore = (d: Date, hours: number) => (d.getTime() < now.getTime() - hours * 3600_000 ? now : null);
  for (const l of likes) {
    const r = postAuthor.get(l.postId)!;
    if (allowed(r, l.userId)) notes.push({ id: id(), workspaceId: ws, recipientId: r, actorId: l.userId, type: "LIKE", postId: l.postId, dedupeKey: dedupeKeys.like(l.userId, l.postId), createdAt: l.createdAt, readAt: readBefore(l.createdAt, 20) });
  }
  for (const rp of reposts) {
    const r = postAuthor.get(rp.postId)!;
    if (allowed(r, rp.userId)) notes.push({ id: id(), workspaceId: ws, recipientId: r, actorId: rp.userId, type: "REPOST", postId: rp.postId, dedupeKey: dedupeKeys.repost(rp.userId, rp.postId), createdAt: rp.createdAt, readAt: readBefore(rp.createdAt, 20) });
  }
  for (const p of SEED_POSTS) {
    if (p.deleted) continue;
    const pid = P(p.k);
    const actor = U(p.by);
    const created = postCreated.get(pid)!;
    const read = readBefore(created, 20);
    const notified = new Set<string>();
    if (p.reply) {
      const r = postAuthor.get(P(p.reply))!;
      if (allowed(r, actor) && !byKey.get(p.reply)!.deleted) {
        notes.push({ id: id(), workspaceId: ws, recipientId: r, actorId: actor, type: "REPLY", postId: pid, dedupeKey: dedupeKeys.reply(pid, r), createdAt: created, readAt: read });
        notified.add(r);
      }
    }
    if (p.quote && !byKey.get(p.quote)!.deleted) {
      const r = postAuthor.get(P(p.quote))!;
      if (allowed(r, actor)) {
        notes.push({ id: id(), workspaceId: ws, recipientId: r, actorId: actor, type: "QUOTE", postId: pid, dedupeKey: dedupeKeys.quote(pid), createdAt: created, readAt: read });
        notified.add(r);
      }
    }
    for (const m of mentions.filter((x) => x.postId === pid)) {
      if (notified.has(m.userId) || !allowed(m.userId, actor)) continue;
      notes.push({ id: id(), workspaceId: ws, recipientId: m.userId, actorId: actor, type: "MENTION", postId: pid, dedupeKey: dedupeKeys.mention(pid, m.userId), createdAt: created, readAt: read });
    }
    if (!p.reply) {
      for (const f of follows.filter((f) => f.followeeId === actor && f.notify)) {
        notes.push({ id: id(), workspaceId: ws, recipientId: f.followerId, actorId: actor, type: "SUBSCRIBED_POST", postId: pid, dedupeKey: dedupeKeys.subscribed(pid, f.followerId), createdAt: created, readAt: read });
      }
    }
  }
  for (const f of follows) {
    if (!allowed(f.followeeId, f.followerId)) continue;
    if (f.createdAt.getTime() <= now.getTime() - 7 * 86400_000) continue;
    notes.push({ id: id(), workspaceId: ws, recipientId: f.followeeId, actorId: f.followerId, type: "FOLLOW", postId: null, dedupeKey: dedupeKeys.follow(f.followerId, f.followeeId), createdAt: f.createdAt, readAt: readBefore(f.createdAt, 48) });
  }
  for (const [a, b] of PENDING_REQUESTS)
    notes.push({ id: id(), workspaceId: ws, recipientId: U(b), actorId: U(a), type: "FOLLOW_REQUEST", postId: null, dedupeKey: dedupeKeys.followRequest(U(a), U(b)), createdAt: at(300), readAt: null });
  // Muted accounts' events stay recorded; the read path filters them for the muter.
  await insertAll(tx, t.notification, notes, true);
  void MUTES;

  return { defaultActorId: U(DEFAULT_ACTOR) };
}
