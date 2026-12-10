/**
 * Posts: publishing (posts, threads, replies, quotes, polls), likes, reposts, bookmarks, pins,
 * hidden replies, muted conversations, votes, the post page and engagement lists. Ported from
 * web/src/server/services/posts.ts; same rules and answers.
 */
import { and, asc, count, desc, eq, inArray, isNull, like as sqlLike, lt, sql } from "drizzle-orm";
import * as t from "../db/schema";
import type { Tx } from "../db/tx";
import type { Ctx } from "../auth/access";
import { ApiError, forbidden, invalid, notFound } from "../common/api-error";
import { extractHashtags, extractMentions } from "@ischoolie/shared/text";
import type { ComposePayload, PostDTO, PostDetailDTO, UnavailableDTO, UserListItem } from "@ischoolie/shared/types";
import { canRepost, postAccess, replyEligibility, type ViewerGraph } from "./policy";
import { loadViewerGraph, relationshipsFor, toUserDTO, userCard, userColumns, userWith } from "./graph";
import { firstLink, isPost, serializePosts, visiblePosts } from "./serialize";
import { dedupeKeys, notify, retractNotification } from "./notifications";
import { isUnique } from "./messages";
import type { Scope } from "./scope";

export const rid = () => crypto.randomUUID().replace(/-/g, "");

async function one(db: Tx, ctx: Ctx, g: ViewerGraph, id: string): Promise<PostDTO> {
  const map = await serializePosts(db, ctx, g, [id]);
  const p = map.get(id);
  if (!isPost(p)) throw notFound("That post");
  return p;
}

async function loadVisiblePost(db: Tx, ctx: Ctx, g: ViewerGraph, id: string) {
  const post = await db.query.post.findFirst({ where: and(eq(t.post.workspaceId, ctx.workspace.id), eq(t.post.id, id)), with: { author: userCard } });
  if (!post) throw notFound("That post");
  const access = postAccess(g, post);
  if (access === "deleted") throw new ApiError("GONE", "This post was deleted.");
  if (access !== "ok") throw new ApiError(access === "protected" ? "PROTECTED" : "BLOCKED", "You can’t interact with this post.");
  return post;
}

/** Records a pending link card and queues the fetch for the worker (once per workspace + URL). */
export async function requestPreview(db: Tx, workspaceId: string, url: string, requestedBy: string) {
  await db.insert(t.linkPreview).values({ id: rid(), workspaceId, url }).onConflictDoNothing();
  const key = `preview:${workspaceId}:${Buffer.from(url).toString("base64url").slice(0, 180)}`;
  await db.insert(t.job).values({ id: rid(), type: "link_preview", uniqueKey: key, runAt: new Date(), payload: { workspaceId, url, requestedBy } }).onConflictDoNothing();
}

// ------------------------------------------------------------------------------
// Publishing (shared by the API and the scheduled-publication worker)
// ------------------------------------------------------------------------------

export interface PublishOptions {
  /** Idempotency key from the client; retries return the original posts. */
  clientKey?: string;
  /** Unique publication key prefix for scheduled publication. */
  publicationKey?: string;
}

/** Validates and creates a post or thread inside `tx`. Returns created ids in order. */
export async function publishThread(tx: Tx, ctx: Ctx, payload: ComposePayload, opts: PublishOptions): Promise<string[]> {
  const ws = ctx.workspace.id;
  const me = ctx.actor.id;

  if (opts.clientKey) {
    const [existing] = await tx.select({ id: t.post.id }).from(t.post).where(and(eq(t.post.authorId, me), eq(t.post.clientKey, opts.clientKey))).limit(1);
    if (existing) {
      const rest = await tx
        .select({ id: t.post.id })
        .from(t.post)
        .where(and(eq(t.post.authorId, me), sqlLike(t.post.clientKey, `${opts.clientKey.replace(/[\\%_]/g, (c) => `\\${c}`)}:%`)))
        .orderBy(asc(t.post.createdAt));
      return [existing.id, ...rest.map((r) => r.id)];
    }
  }

  const g = await loadViewerGraph(tx, ctx);
  const [actor] = await tx.select({ suspended: t.user.suspended, isProtected: t.user.isProtected }).from(t.user).where(and(eq(t.user.workspaceId, ws), eq(t.user.id, me))).limit(1);
  if (!actor || actor.suspended) throw forbidden("This account can’t post.");

  // Reply target & eligibility.
  let parent: { id: string; conversationId: string | null } | null = null;
  if (payload.replyToId) {
    const p = await tx.query.post.findFirst({ where: and(eq(t.post.workspaceId, ws), eq(t.post.id, payload.replyToId)), with: { author: userCard } });
    if (!p) throw notFound("The post you’re replying to");
    const access = postAccess(g, p);
    if (access !== "ok") throw new ApiError(access === "deleted" ? "GONE" : "FORBIDDEN", access === "deleted" ? "The post you’re replying to was deleted." : "You can’t reply to this post.");
    const rootId = p.conversationId ?? p.id;
    const root = await tx.query.post.findFirst({ where: and(eq(t.post.workspaceId, ws), eq(t.post.id, rootId)), with: { author: userCard, mentions: { columns: { userId: true } } } });
    if (root) {
      const [rootFollowsMe] = await tx.select({ x: t.follow.followerId }).from(t.follow).where(and(eq(t.follow.followerId, root.authorId), eq(t.follow.followeeId, me))).limit(1);
      const elig = replyEligibility(
        g,
        { authorId: root.authorId, replyAudience: root.replyAudience, mentionIds: root.mentions.map((m) => m.userId), authorFollowing: new Set(rootFollowsMe ? [me] : []) },
        root.author,
      );
      if (!elig.ok) throw forbidden(elig.reason ?? "You can’t reply to this conversation.");
    }
    parent = { id: p.id, conversationId: rootId };
  }

  // Quote target.
  if (payload.quotedPostId) {
    const q = await tx.query.post.findFirst({ where: and(eq(t.post.workspaceId, ws), eq(t.post.id, payload.quotedPostId)), with: { author: userCard } });
    if (!q) throw notFound("The quoted post");
    const access = postAccess(g, q);
    if (access !== "ok") throw forbidden(access === "deleted" ? "The quoted post was deleted." : "You can’t quote this post.");
  }

  // Media ownership, state and combination rules.
  const allMedia = payload.items.flatMap((i) => i.mediaIds);
  if (new Set(allMedia).size !== allMedia.length) throw invalid("An attachment can only be used once.");
  const assets = allMedia.length
    ? await tx.query.mediaAsset.findMany({
        where: and(eq(t.mediaAsset.workspaceId, ws), inArray(t.mediaAsset.id, allMedia)),
        with: { postLinks: { columns: { postId: true } }, messageLinks: { columns: { messageId: true } } },
      })
    : [];
  const assetById = new Map(assets.map((a) => [a.id, a]));
  for (const item of payload.items) {
    const kinds = item.mediaIds.map((mid) => {
      const a = assetById.get(mid);
      if (!a || a.ownerId !== me) throw invalid("One of your attachments is no longer available. Remove it and try again.");
      if (a.scope !== "POST") throw invalid("That file can’t be attached to a post.");
      if (a.status !== "READY") throw invalid(a.status === "FAILED" ? "An attachment failed to upload. Remove it and try again." : "An attachment is still processing.");
      if (a.postLinks.length || a.messageLinks.length) throw invalid("That attachment is already in use.");
      return a.kind;
    });
    const nonImage = kinds.filter((k) => k !== "IMAGE").length;
    if (nonImage > 0 && kinds.length > 1) throw invalid("You can add up to 4 photos, or 1 GIF, or 1 video per post.");
    if (kinds.length > 4) throw invalid("You can add up to 4 photos per post.");
  }

  // Resolve mentions to accounts in this workspace.
  const handles = Array.from(new Set(payload.items.flatMap((i) => extractMentions(i.text))));
  const mentioned = handles.length
    ? await tx.select({ id: t.user.id, handleLower: t.user.handleLower }).from(t.user).where(and(eq(t.user.workspaceId, ws), inArray(t.user.handleLower, handles)))
    : [];
  const mentionId = new Map(mentioned.map((m) => [m.handleLower, m.id]));

  const created: string[] = [];
  const base = Date.now();
  let prevId: string | null = parent?.id ?? null;
  let conversationId: string | null = parent?.conversationId ?? null;
  for (const [i, item] of payload.items.entries()) {
    const pid = rid();
    const isFirst = i === 0;
    await tx.insert(t.post).values({
      id: pid,
      workspaceId: ws,
      authorId: me,
      text: item.text,
      textLower: item.text.toLowerCase(),
      hashtags: extractHashtags(item.text),
      replyToId: prevId,
      conversationId: prevId ? conversationId : null,
      quotedPostId: isFirst ? payload.quotedPostId : null,
      replyAudience: payload.replyAudience,
      clientKey: opts.clientKey ? (isFirst ? opts.clientKey : `${opts.clientKey}:${i}`) : null,
      publicationKey: opts.publicationKey ? `${opts.publicationKey}:${i}` : null,
      createdAt: new Date(base + i),
    });
    const ids = Array.from(new Set(extractMentions(item.text).map((h) => mentionId.get(h)).filter((x): x is string => !!x && x !== me)));
    if (ids.length) await tx.insert(t.mention).values(ids.map((userId) => ({ workspaceId: ws, postId: pid, userId }))).onConflictDoNothing();
    if (item.mediaIds.length) await tx.insert(t.postMedia).values(item.mediaIds.map((mediaId, position) => ({ workspaceId: ws, postId: pid, mediaId, position })));
    if (item.poll) {
      const pollId = rid();
      await tx.insert(t.poll).values({ id: pollId, workspaceId: ws, postId: pid, endsAt: new Date(base + item.poll.durationMinutes * 60_000) });
      await tx.insert(t.pollOption).values(item.poll.choices.map((label, position) => ({ id: rid(), workspaceId: ws, pollId, position, label })));
    }
    // Link card for the first URL when nothing else is attached (fetched later by the worker).
    const link = !item.mediaIds.length && !item.poll && !(isFirst && payload.quotedPostId) ? firstLink(item.text) : null;
    if (link) await requestPreview(tx, ws, link, me);
    if (!conversationId) conversationId = pid;
    prevId = pid;
    created.push(pid);
  }

  await notifyForNewPosts(tx, ctx, created, { parentId: parent?.id ?? null, quotedId: payload.quotedPostId, authorProtected: actor.isProtected });
  return created;
}

async function conversationMuted(db: Tx, userId: string, rootId: string | null) {
  if (!rootId) return false;
  const [m] = await db.select({ x: t.conversationMute.userId }).from(t.conversationMute).where(and(eq(t.conversationMute.userId, userId), eq(t.conversationMute.rootPostId, rootId))).limit(1);
  return !!m;
}

async function notifyForNewPosts(tx: Tx, ctx: Ctx, ids: string[], o: { parentId: string | null; quotedId: string | null; authorProtected: boolean }) {
  const ws = ctx.workspace.id;
  const me = ctx.actor.id;
  const followersOfMe = new Set((await tx.select({ id: t.follow.followerId }).from(t.follow).where(and(eq(t.follow.workspaceId, ws), eq(t.follow.followeeId, me)))).map((f) => f.id));
  // Protected authors only notify people who can see the post.
  const canSee = (uid: string) => !o.authorProtected || followersOfMe.has(uid);
  const authorOf = async (id: string) => (await tx.select({ authorId: t.post.authorId }).from(t.post).where(eq(t.post.id, id)).limit(1))[0];
  for (const [i, pid] of ids.entries()) {
    const post = (await tx.query.post.findFirst({ where: eq(t.post.id, pid), columns: { conversationId: true, replyToId: true }, with: { mentions: { columns: { userId: true } } } }))!;
    const notified = new Set<string>([me]);
    if (i === 0 && o.parentId) {
      const parent = await authorOf(o.parentId);
      if (parent && !notified.has(parent.authorId) && canSee(parent.authorId) && !(await conversationMuted(tx, parent.authorId, post.conversationId))) {
        await notify(tx, ws, { recipientId: parent.authorId, actorId: me, type: "REPLY", postId: pid, dedupeKey: dedupeKeys.reply(pid, parent.authorId) });
      }
      if (parent) notified.add(parent.authorId);
    }
    if (i === 0 && o.quotedId) {
      const q = await authorOf(o.quotedId);
      if (q && !notified.has(q.authorId) && canSee(q.authorId)) {
        await notify(tx, ws, { recipientId: q.authorId, actorId: me, type: "QUOTE", postId: pid, dedupeKey: dedupeKeys.quote(pid) });
        notified.add(q.authorId);
      }
    }
    for (const m of post.mentions) {
      if (notified.has(m.userId) || !canSee(m.userId)) continue;
      if (await conversationMuted(tx, m.userId, post.conversationId)) continue;
      await notify(tx, ws, { recipientId: m.userId, actorId: me, type: "MENTION", postId: pid, dedupeKey: dedupeKeys.mention(pid, m.userId) });
      notified.add(m.userId);
    }
    if (i === 0 && !post.replyToId) {
      const subs = await tx.select({ id: t.follow.followerId }).from(t.follow).where(and(eq(t.follow.workspaceId, ws), eq(t.follow.followeeId, me), eq(t.follow.notify, true)));
      for (const sub of subs) {
        if (notified.has(sub.id)) continue;
        await notify(tx, ws, { recipientId: sub.id, actorId: me, type: "SUBSCRIBED_POST", postId: pid, dedupeKey: dedupeKeys.subscribed(pid, sub.id) });
      }
    }
  }
}

export async function createPost(s: Scope, payload: ComposePayload & { clientKey: string }): Promise<PostDTO[]> {
  await s.limit(`post:${s.ctx.actor.id}`, 60, 600, "You’ve posted a lot in a short time. Take a breather and try again soon.");
  const ids = await s.tx.transaction((tx) => publishThread(tx, s.ctx, payload, { clientKey: payload.clientKey }));
  const g = await loadViewerGraph(s.tx, s.ctx);
  return visiblePosts(s.tx, s.ctx, g, ids);
}

// ------------------------------------------------------------------------------
// Interactions
// ------------------------------------------------------------------------------

export async function setLike(s: Scope, postId: string, on: boolean): Promise<PostDTO> {
  await s.limit(`like:${s.ctx.actor.id}`, 300, 600);
  const ws = s.ctx.workspace.id;
  const me = s.ctx.actor.id;
  const g = await loadViewerGraph(s.tx, s.ctx);
  const post = await loadVisiblePost(s.tx, s.ctx, g, postId);
  if (on) {
    await s.tx.insert(t.like).values({ workspaceId: ws, userId: me, postId }).onConflictDoNothing();
    if (!(await conversationMuted(s.tx, post.authorId, post.conversationId ?? post.id)))
      await notify(s.tx, ws, { recipientId: post.authorId, actorId: me, type: "LIKE", postId, dedupeKey: dedupeKeys.like(me, postId) });
  } else {
    await s.tx.delete(t.like).where(and(eq(t.like.workspaceId, ws), eq(t.like.userId, me), eq(t.like.postId, postId)));
    await retractNotification(s.tx, ws, dedupeKeys.like(me, postId));
  }
  return one(s.tx, s.ctx, g, postId);
}

export async function setRepost(s: Scope, postId: string, on: boolean): Promise<PostDTO> {
  await s.limit(`repost:${s.ctx.actor.id}`, 200, 600);
  const ws = s.ctx.workspace.id;
  const me = s.ctx.actor.id;
  const g = await loadViewerGraph(s.tx, s.ctx);
  const post = await loadVisiblePost(s.tx, s.ctx, g, postId);
  if (on) {
    if (!canRepost(g, post.author)) throw forbidden("Posts from protected accounts can’t be reposted.");
    await s.tx.insert(t.repost).values({ workspaceId: ws, userId: me, postId }).onConflictDoNothing();
    if (!(await conversationMuted(s.tx, post.authorId, post.conversationId ?? post.id)))
      await notify(s.tx, ws, { recipientId: post.authorId, actorId: me, type: "REPOST", postId, dedupeKey: dedupeKeys.repost(me, postId) });
  } else {
    await s.tx.delete(t.repost).where(and(eq(t.repost.workspaceId, ws), eq(t.repost.userId, me), eq(t.repost.postId, postId)));
    await retractNotification(s.tx, ws, dedupeKeys.repost(me, postId));
  }
  return one(s.tx, s.ctx, g, postId);
}

export async function setBookmark(s: Scope, postId: string, on: boolean): Promise<PostDTO> {
  const ws = s.ctx.workspace.id;
  const g = await loadViewerGraph(s.tx, s.ctx);
  if (on) {
    await loadVisiblePost(s.tx, s.ctx, g, postId);
    await s.tx.insert(t.bookmark).values({ workspaceId: ws, userId: s.ctx.actor.id, postId }).onConflictDoNothing();
  } else {
    await s.tx.delete(t.bookmark).where(and(eq(t.bookmark.workspaceId, ws), eq(t.bookmark.userId, s.ctx.actor.id), eq(t.bookmark.postId, postId)));
  }
  const map = await serializePosts(s.tx, s.ctx, g, [postId]);
  const p = map.get(postId);
  if (!isPost(p)) throw new ApiError("GONE", "This post is no longer available.");
  return p;
}

export async function clearBookmarks(s: Scope) {
  const r = await s.tx.delete(t.bookmark).where(and(eq(t.bookmark.workspaceId, s.ctx.workspace.id), eq(t.bookmark.userId, s.ctx.actor.id))).returning({ p: t.bookmark.postId });
  return { removed: r.length };
}

const livePost = (s: Scope, postId: string) =>
  s.tx.select().from(t.post).where(and(eq(t.post.workspaceId, s.ctx.workspace.id), eq(t.post.id, postId), isNull(t.post.deletedAt))).limit(1).then((r) => r[0]);

export async function setPinned(s: Scope, postId: string, on: boolean) {
  const post = await livePost(s, postId);
  if (!post) throw notFound("That post");
  if (post.authorId !== s.ctx.actor.id) throw forbidden("You can only pin your own posts.");
  await s.tx.update(t.user).set({ pinnedPostId: on ? postId : null }).where(eq(t.user.id, s.ctx.actor.id));
  return { pinnedPostId: on ? postId : null };
}

export async function deletePost(s: Scope, postId: string) {
  const [post] = await s.tx.select().from(t.post).where(and(eq(t.post.workspaceId, s.ctx.workspace.id), eq(t.post.id, postId))).limit(1);
  if (!post) throw notFound("That post");
  if (post.authorId !== s.ctx.actor.id) throw forbidden("You can only delete your own posts.");
  if (post.deletedAt) return { deleted: true };
  await s.tx.update(t.post).set({ deletedAt: new Date() }).where(eq(t.post.id, postId));
  await s.tx.update(t.user).set({ pinnedPostId: null }).where(and(eq(t.user.id, s.ctx.actor.id), eq(t.user.pinnedPostId, postId)));
  // Notifications whose target was this post stay; the read path renders them as unavailable.
  return { deleted: true };
}

export async function setHiddenReply(s: Scope, postId: string, hidden: boolean): Promise<PostDTO> {
  const ws = s.ctx.workspace.id;
  const reply = await livePost(s, postId);
  if (!reply || !reply.replyToId || !reply.conversationId) throw notFound("That reply");
  const [root] = await s.tx.select().from(t.post).where(and(eq(t.post.workspaceId, ws), eq(t.post.id, reply.conversationId))).limit(1);
  if (!root || root.authorId !== s.ctx.actor.id) throw forbidden("Only the person who started the conversation can hide replies.");
  if (reply.authorId === s.ctx.actor.id) throw invalid("You can’t hide your own reply.");
  if (hidden) await s.tx.insert(t.hiddenReply).values({ workspaceId: ws, postId, hiddenById: s.ctx.actor.id }).onConflictDoNothing();
  else await s.tx.delete(t.hiddenReply).where(and(eq(t.hiddenReply.workspaceId, ws), eq(t.hiddenReply.postId, postId)));
  const g = await loadViewerGraph(s.tx, s.ctx);
  return one(s.tx, s.ctx, g, postId);
}

export async function setConversationMute(s: Scope, postId: string, muted: boolean): Promise<PostDTO> {
  const ws = s.ctx.workspace.id;
  const g = await loadViewerGraph(s.tx, s.ctx);
  const post = await loadVisiblePost(s.tx, s.ctx, g, postId);
  const rootPostId = post.conversationId ?? post.id;
  if (muted) await s.tx.insert(t.conversationMute).values({ workspaceId: ws, userId: s.ctx.actor.id, rootPostId }).onConflictDoNothing();
  else await s.tx.delete(t.conversationMute).where(and(eq(t.conversationMute.workspaceId, ws), eq(t.conversationMute.userId, s.ctx.actor.id), eq(t.conversationMute.rootPostId, rootPostId)));
  return one(s.tx, s.ctx, g, postId);
}

export async function vote(s: Scope, postId: string, optionId: string): Promise<PostDTO> {
  const ws = s.ctx.workspace.id;
  const g = await loadViewerGraph(s.tx, s.ctx);
  const post = await loadVisiblePost(s.tx, s.ctx, g, postId);
  const poll = await s.tx.query.poll.findFirst({ where: and(eq(t.poll.workspaceId, ws), eq(t.poll.postId, postId)), with: { options: true } });
  if (!poll) throw notFound("That poll");
  if (post.authorId === s.ctx.actor.id) throw forbidden("You can’t vote in your own poll.");
  if (poll.endsAt.getTime() <= Date.now()) throw new ApiError("CONFLICT", "This poll has ended.");
  if (!poll.options.some((o) => o.id === optionId)) throw invalid("That choice isn’t part of this poll.");
  try {
    await s.tx.transaction(async (tx) => {
      // Re-check the deadline inside the transaction.
      const [fresh] = await tx.select({ endsAt: t.poll.endsAt }).from(t.poll).where(eq(t.poll.id, poll.id));
      if (!fresh || fresh.endsAt.getTime() <= Date.now()) throw new ApiError("CONFLICT", "This poll has ended.");
      await tx.insert(t.pollVote).values({ workspaceId: ws, pollId: poll.id, userId: s.ctx.actor.id, optionId });
    });
  } catch (e) {
    if (e instanceof ApiError) throw e;
    if (isUnique(e)) throw new ApiError("CONFLICT", "You already voted in this poll.");
    throw e;
  }
  return one(s.tx, s.ctx, g, postId);
}

export async function getPost(s: Scope, postId: string): Promise<PostDTO | UnavailableDTO> {
  const g = await loadViewerGraph(s.tx, s.ctx);
  const map = await serializePosts(s.tx, s.ctx, g, [postId]);
  return map.get(postId) ?? { id: postId, unavailable: "not_found" };
}

// ------------------------------------------------------------------------------
// Detail, conversation, engagement lists
// ------------------------------------------------------------------------------

export async function postDetail(s: Scope, postId: string, opts: { cursor?: string | null; hidden?: boolean }): Promise<PostDetailDTO> {
  const ws = s.ctx.workspace.id;
  const g = await loadViewerGraph(s.tx, s.ctx);
  const focalMap = await serializePosts(s.tx, s.ctx, g, [postId]);
  const focal = focalMap.get(postId) ?? { id: postId, unavailable: "not_found" as const };
  if (!isPost(focal)) return { focal, ancestors: [], replies: [], nextCursor: null, hiddenReplyCount: 0, posts: [] };

  // Ancestors (parent chain), including tombstones.
  const parentOf = async (id: string) => (await s.tx.select({ replyToId: t.post.replyToId }).from(t.post).where(and(eq(t.post.workspaceId, ws), eq(t.post.id, id))).limit(1))[0];
  const chain: string[] = [];
  let cur = await parentOf(postId);
  while (cur?.replyToId && chain.length < 40) {
    chain.unshift(cur.replyToId);
    cur = await parentOf(cur.replyToId);
  }
  const ancMap = await serializePosts(s.tx, s.ctx, g, chain);
  const ancestors = chain.map((id) => ancMap.get(id)!).filter(Boolean);

  // Direct replies.
  const offset = opts.cursor ? Math.max(0, parseInt(opts.cursor, 10) || 0) : 0;
  const PAGE = 20;
  const hiddenCond = opts.hidden
    ? sql`EXISTS (SELECT 1 FROM ${t.hiddenReply} h WHERE h."postId" = ${t.post.id})`
    : sql`NOT EXISTS (SELECT 1 FROM ${t.hiddenReply} h WHERE h."postId" = ${t.post.id})`;
  const replyRows = await s.tx
    .select({
      id: t.post.id,
      authorId: t.post.authorId,
      createdAt: t.post.createdAt,
      likes: sql<number>`(SELECT count(*) FROM ${t.like} l WHERE l."postId" = ${t.post.id})`.mapWith(Number),
    })
    .from(t.post)
    .where(and(eq(t.post.workspaceId, ws), eq(t.post.replyToId, postId), isNull(t.post.deletedAt), hiddenCond))
    .limit(500);
  const ordered = replyRows
    .filter((r) => !g.muting.has(r.authorId) || opts.hidden)
    .sort((a, b) => {
      const rank = (r: typeof a) => (r.authorId === focal.author.id ? 0 : r.authorId === g.id ? 1 : g.following.has(r.authorId) ? 2 : 3);
      return rank(a) - rank(b) || b.likes - a.likes || a.createdAt.getTime() - b.createdAt.getTime();
    });
  const pageIds = ordered.slice(offset, offset + PAGE).map((r) => r.id);
  const replyMap = await serializePosts(s.tx, s.ctx, g, pageIds);
  const replies = pageIds.map((id) => replyMap.get(id)).filter(isPost);
  const hiddenReplyCount = opts.hidden
    ? replies.length
    : Number(
        (
          await s.tx
            .select({ n: count() })
            .from(t.post)
            .where(and(eq(t.post.workspaceId, ws), eq(t.post.replyToId, postId), isNull(t.post.deletedAt), sql`EXISTS (SELECT 1 FROM ${t.hiddenReply} h WHERE h."postId" = ${t.post.id})`))
        )[0]?.n ?? 0,
      );

  // Owner insights: record a detail open by someone other than the author (one per day).
  if (focal.author.id !== g.id && !opts.cursor && s.ctx.member) {
    const day = new Date().toISOString().slice(0, 10);
    await s.tx.insert(t.postEvent).values({ id: rid(), workspaceId: ws, postId, actorId: g.id, type: "detail_open", dedupeKey: `open:${postId}:${g.id}:${day}` }).onConflictDoNothing();
  }
  return { focal, ancestors, replies, nextCursor: offset + PAGE < ordered.length ? String(offset + PAGE) : null, hiddenReplyCount, posts: [] };
}

async function engagementUsers(s: Scope, postId: string, kind: "likes" | "reposts", cursor?: string | null) {
  const ws = s.ctx.workspace.id;
  const g = await loadViewerGraph(s.tx, s.ctx);
  await loadVisiblePost(s.tx, s.ctx, g, postId);
  const offset = cursor ? parseInt(cursor, 10) || 0 : 0;
  const PAGE = 30;
  const user = { columns: { ...userColumns, bio: true }, with: userWith } as const;
  const rows =
    kind === "likes"
      ? await s.tx.query.like.findMany({ where: and(eq(t.like.workspaceId, ws), eq(t.like.postId, postId)), orderBy: [desc(t.like.createdAt)], offset, limit: PAGE + 1, with: { user } })
      : await s.tx.query.repost.findMany({ where: and(eq(t.repost.workspaceId, ws), eq(t.repost.postId, postId)), orderBy: [desc(t.repost.createdAt)], offset, limit: PAGE + 1, with: { user } });
  const visible = rows.slice(0, PAGE).filter((r) => !r.user.suspended && !g.blockedBy.has(r.user.id) && !g.blocking.has(r.user.id));
  const rel = await relationshipsFor(s.tx, s.ctx, g, visible.map((r) => r.user.id));
  const items: UserListItem[] = visible.map((r) => ({ user: toUserDTO(r.user), bio: r.user.bio, relationship: rel.get(r.user.id)!, isSelf: r.user.id === g.id }));
  return { items, nextCursor: rows.length > PAGE ? String(offset + PAGE) : null };
}

export const likedBy = (s: Scope, postId: string, cursor?: string | null) => engagementUsers(s, postId, "likes", cursor);
export const repostedBy = (s: Scope, postId: string, cursor?: string | null) => engagementUsers(s, postId, "reposts", cursor);

export async function quotesOf(s: Scope, postId: string, cursor?: string | null) {
  const ws = s.ctx.workspace.id;
  const g = await loadViewerGraph(s.tx, s.ctx);
  await loadVisiblePost(s.tx, s.ctx, g, postId);
  const before = cursor ? new Date(cursor) : undefined;
  const rows = await s.tx
    .select({ id: t.post.id, createdAt: t.post.createdAt })
    .from(t.post)
    .where(and(eq(t.post.workspaceId, ws), eq(t.post.quotedPostId, postId), isNull(t.post.deletedAt), before ? lt(t.post.createdAt, before) : undefined))
    .orderBy(desc(t.post.createdAt))
    .limit(21);
  const posts = await visiblePosts(s.tx, s.ctx, g, rows.slice(0, 20).map((r) => r.id));
  return {
    entries: posts.map((p) => ({ key: `p:${p.id}`, postId: p.id, sortAt: p.createdAt })),
    posts,
    nextCursor: rows.length > 20 ? rows[19]!.createdAt.toISOString() : null,
  };
}

/** Owner-only activity, computed from recorded events. No impressions are fabricated. */
export async function postActivity(s: Scope, postId: string) {
  const ws = s.ctx.workspace.id;
  const post = await livePost(s, postId);
  if (!post) throw notFound("That post");
  if (post.authorId !== s.ctx.actor.id) throw forbidden("Only the author can see post activity.");
  const n = async (q: Promise<{ n: number }[]>) => Number((await q)[0]?.n ?? 0);
  const likes = await n(s.tx.select({ n: count() }).from(t.like).where(and(eq(t.like.workspaceId, ws), eq(t.like.postId, postId))));
  const reposts = await n(s.tx.select({ n: count() }).from(t.repost).where(and(eq(t.repost.workspaceId, ws), eq(t.repost.postId, postId))));
  const quotes = await n(s.tx.select({ n: count() }).from(t.post).where(and(eq(t.post.workspaceId, ws), eq(t.post.quotedPostId, postId), isNull(t.post.deletedAt))));
  const replies = await n(s.tx.select({ n: count() }).from(t.post).where(and(eq(t.post.workspaceId, ws), eq(t.post.replyToId, postId), isNull(t.post.deletedAt))));
  const bookmarks = await n(s.tx.select({ n: count() }).from(t.bookmark).where(and(eq(t.bookmark.workspaceId, ws), eq(t.bookmark.postId, postId))));
  const opens = await n(s.tx.select({ n: count() }).from(t.postEvent).where(and(eq(t.postEvent.workspaceId, ws), eq(t.postEvent.postId, postId), eq(t.postEvent.type, "detail_open"))));
  const likeRows = await s.tx.select({ createdAt: t.like.createdAt }).from(t.like).where(and(eq(t.like.workspaceId, ws), eq(t.like.postId, postId)));
  const repostRows = await s.tx.select({ createdAt: t.repost.createdAt }).from(t.repost).where(and(eq(t.repost.workspaceId, ws), eq(t.repost.postId, postId)));
  const days: { day: string; engagements: number }[] = [];
  for (let i = 6; i >= 0; i--) days.push({ day: new Date(Date.now() - i * 86400_000).toISOString().slice(0, 10), engagements: 0 });
  for (const r of [...likeRows, ...repostRows]) {
    const d = days.find((x) => x.day === r.createdAt.toISOString().slice(0, 10));
    if (d) d.engagements++;
  }
  return { likes, reposts, quotes, replies, bookmarks, detailOpens: opens, last7Days: days, recordedSince: post.createdAt.toISOString() };
}
