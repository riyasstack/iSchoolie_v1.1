/**
 * Batch post serialization: every surface turns post ids into PostDTOs here, so counts, viewer
 * state, visibility and reply eligibility are identical everywhere. Ported from
 * web/src/server/services/serialize.ts.
 */
import { and, asc, count, eq, inArray, isNotNull, isNull, sql, type AnyColumn, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import * as t from "../db/schema";
import type { Tx } from "../db/tx";
import type { Ctx } from "../auth/access";
import { extractEntities } from "@ischoolie/shared/text";
import type { MediaDTO, PollDTO, PostDTO, UnavailableDTO } from "@ischoolie/shared/types";
import { postAccess, replyEligibility, type ViewerGraph } from "./policy";
import { mediaUrl, toUserDTO, userCard } from "./graph";

/** `col IN (…)`, or false for an empty list (as Prisma's `in: []`). */
export function inIds(col: AnyColumn, ids: readonly string[]): SQL {
  return ids.length ? inArray(col, ids as string[]) : sql`false`;
}

/** The first link in a post (for link cards). */
export function firstLink(text: string): string | null {
  const e = extractEntities(text).find((x) => x.type === "url");
  return e && e.type === "url" ? e.href : null;
}

type MediaRow = {
  id: string;
  kind: "IMAGE" | "GIF" | "VIDEO";
  mime: string;
  width: number | null;
  height: number | null;
  alt: string;
  status: "PENDING" | "READY" | "FAILED";
  thumbKey: string | null;
};

export function toMediaDTO(m: MediaRow): MediaDTO {
  return {
    id: m.id,
    kind: m.kind,
    url: mediaUrl(m.id)!,
    thumbUrl: m.thumbKey ? mediaUrl(m.id, "thumb") : null,
    width: m.width,
    height: m.height,
    alt: m.alt,
    status: m.status,
    mime: m.mime,
  };
}

export const mediaColumns = { id: true, kind: true, mime: true, width: true, height: true, alt: true, status: true, thumbKey: true } as const;

/** What a PostDTO needs from a post row (the old `postInclude`). */
export function postWith() {
  return {
    author: userCard,
    media: { orderBy: [asc(t.postMedia.position)], with: { media: { columns: mediaColumns } } },
    poll: { with: { options: { orderBy: [asc(t.pollOption.position)] } } },
    mentions: { columns: { userId: true }, with: { user: { columns: { handle: true } } } },
    replyTo: { columns: { id: true }, with: { author: { columns: { handle: true } } } },
    hiddenReply: { columns: { postId: true } },
  } satisfies Parameters<Tx["query"]["post"]["findMany"]>[0] extends infer C ? (C extends { with?: infer W } ? W : never) : never;
}

export type SerializeMap = Map<string, PostDTO | UnavailableDTO>;

/** Counts per key: SELECT key, count(*) … GROUP BY key. */
async function countBy(db: Tx, table: typeof t.post | typeof t.like | typeof t.repost | typeof t.pollVote, key: PgColumn, where: SQL | undefined) {
  const rows = await db.select({ k: key, n: count() }).from(table as typeof t.post).where(where).groupBy(key);
  return new Map(rows.map((r) => [r.k as string, Number(r.n)]));
}

export async function serializePosts(db: Tx, ctx: Ctx, g: ViewerGraph, ids: string[], opts: { depth?: number } = {}): Promise<SerializeMap> {
  const ws = ctx.workspace.id;
  const unique = Array.from(new Set(ids.filter(Boolean)));
  const out: SerializeMap = new Map();
  if (!unique.length) return out;
  const depth = opts.depth ?? 0;

  const rows = await db.query.post.findMany({ where: and(eq(t.post.workspaceId, ws), inArray(t.post.id, unique)), with: postWith() });
  const byId = new Map(rows.map((r) => [r.id, r]));
  const visible = rows.filter((r) => postAccess(g, r) === "ok");
  const visIds = visible.map((r) => r.id);

  const rootIds = Array.from(new Set(visible.map((r) => r.conversationId ?? r.id)));
  const quotedIds = depth === 0 ? Array.from(new Set(visible.map((r) => r.quotedPostId).filter((x): x is string => !!x))) : [];
  const pollIds = visible.map((r) => r.poll?.id).filter((x): x is string => !!x);

  const replyC = await countBy(db, t.post, t.post.replyToId, and(eq(t.post.workspaceId, ws), inIds(t.post.replyToId, visIds), isNull(t.post.deletedAt)));
  const repostC = await countBy(db, t.repost, t.repost.postId, and(eq(t.repost.workspaceId, ws), inIds(t.repost.postId, visIds)));
  const likeC = await countBy(db, t.like, t.like.postId, and(eq(t.like.workspaceId, ws), inIds(t.like.postId, visIds)));
  const quoteC = await countBy(db, t.post, t.post.quotedPostId, and(eq(t.post.workspaceId, ws), inIds(t.post.quotedPostId, visIds), isNull(t.post.deletedAt)));
  const pollC = await countBy(db, t.pollVote, t.pollVote.optionId, and(eq(t.pollVote.workspaceId, ws), inIds(t.pollVote.pollId, pollIds)));
  const myLikes = await db.select({ postId: t.like.postId }).from(t.like).where(and(eq(t.like.workspaceId, ws), eq(t.like.userId, g.id), inIds(t.like.postId, visIds)));
  const myReposts = await db.select({ postId: t.repost.postId }).from(t.repost).where(and(eq(t.repost.workspaceId, ws), eq(t.repost.userId, g.id), inIds(t.repost.postId, visIds)));
  const myBookmarks = await db.select({ postId: t.bookmark.postId }).from(t.bookmark).where(and(eq(t.bookmark.workspaceId, ws), eq(t.bookmark.userId, g.id), inIds(t.bookmark.postId, visIds)));
  const myMutes = await db
    .select({ rootPostId: t.conversationMute.rootPostId })
    .from(t.conversationMute)
    .where(and(eq(t.conversationMute.workspaceId, ws), eq(t.conversationMute.userId, g.id), inIds(t.conversationMute.rootPostId, rootIds)));
  const roots = rootIds.length
    ? await db.query.post.findMany({
        where: and(eq(t.post.workspaceId, ws), inArray(t.post.id, rootIds)),
        columns: { id: true, authorId: true, replyAudience: true },
        with: { author: userCard, mentions: { columns: { userId: true } } },
      })
    : [];
  const myVotes = await db
    .select({ pollId: t.pollVote.pollId, optionId: t.pollVote.optionId })
    .from(t.pollVote)
    .where(and(eq(t.pollVote.workspaceId, ws), eq(t.pollVote.userId, g.id), inIds(t.pollVote.pollId, pollIds)));
  const quotedMap: SerializeMap = quotedIds.length ? await serializePosts(db, ctx, g, quotedIds, { depth: depth + 1 }) : new Map();

  const liked = new Set(myLikes.map((x) => x.postId));
  const reposted = new Set(myReposts.map((x) => x.postId));
  const bookmarked = new Set(myBookmarks.map((x) => x.postId));
  const mutedConv = new Set(myMutes.map((x) => x.rootPostId));
  const rootMap = new Map(roots.map((r) => [r.id, r]));
  const voteMap = new Map(myVotes.map((v) => [v.pollId, v.optionId]));

  // Root authors' following sets for FOLLOWING-audience eligibility.
  const followingRootAuthors = Array.from(new Set(roots.filter((r) => r.replyAudience === "FOLLOWING").map((r) => r.authorId)));
  const rootFollows = followingRootAuthors.length
    ? await db
        .select({ followerId: t.follow.followerId })
        .from(t.follow)
        .where(and(eq(t.follow.workspaceId, ws), inArray(t.follow.followerId, followingRootAuthors), eq(t.follow.followeeId, g.id)))
    : [];
  const rootFollowsViewer = new Set(rootFollows.map((f) => f.followerId));

  // Link cards for posts with no media, poll or quote.
  const linkOf = new Map<string, string>();
  for (const r of visible) {
    if (r.media.length || r.poll || r.quotedPostId) continue;
    const l = firstLink(r.text);
    if (l) linkOf.set(r.id, l);
  }
  const previews = linkOf.size
    ? await db
        .select()
        .from(t.linkPreview)
        .where(and(eq(t.linkPreview.workspaceId, ws), inArray(t.linkPreview.url, Array.from(new Set(linkOf.values()))), eq(t.linkPreview.status, "ok")))
    : [];
  const previewByUrl = new Map(previews.map((p) => [p.url, p]));

  const now = Date.now();
  for (const id of unique) {
    const r = byId.get(id);
    if (!r) {
      out.set(id, { id, unavailable: "not_found" });
      continue;
    }
    const access = postAccess(g, r);
    if (access !== "ok") {
      out.set(id, { id, unavailable: access, authorHandle: access === "deleted" ? undefined : r.author.handle });
      continue;
    }
    const rootId = r.conversationId ?? r.id;
    const root = rootMap.get(rootId);
    let eligibility: { ok: boolean; reason: string | null } = { ok: true, reason: null };
    if (root) {
      eligibility = replyEligibility(
        g,
        {
          authorId: root.authorId,
          replyAudience: root.replyAudience,
          mentionIds: root.mentions.map((m) => m.userId),
          authorFollowing: root.replyAudience === "FOLLOWING" ? new Set(rootFollowsViewer.has(root.authorId) ? [g.id] : []) : undefined,
        },
        root.author,
      );
    }
    // Replies also require access to the direct parent author.
    if (eligibility.ok && postAccess(g, r) !== "ok") eligibility = { ok: false, reason: "You can’t reply to this post." };

    let poll: PollDTO | null = null;
    if (r.poll) {
      const options = r.poll.options.map((o) => ({ id: o.id, label: o.label, votes: pollC.get(o.id) ?? 0 }));
      const closed = r.poll.endsAt.getTime() <= now;
      const myVote = voteMap.get(r.poll.id) ?? null;
      poll = {
        id: r.poll.id,
        options,
        totalVotes: options.reduce((a, o) => a + o.votes, 0),
        endsAt: r.poll.endsAt.toISOString(),
        closed,
        viewerVoteOptionId: myVote,
        canVote: !closed && !myVote && r.authorId !== g.id,
      };
    }

    const replyingTo: string[] = [];
    if (r.replyTo) replyingTo.push(r.replyTo.author.handle);
    for (const m of r.mentions) if (!replyingTo.includes(m.user.handle) && r.replyToId && r.text.trimStart().startsWith(`@${m.user.handle}`)) replyingTo.push(m.user.handle);

    const rootAuthorIsViewer = root?.authorId === g.id;
    const preview = previewByUrl.get(linkOf.get(r.id) ?? "");
    const dto: PostDTO = {
      id: r.id,
      author: toUserDTO(r.author),
      text: r.text,
      createdAt: r.createdAt.toISOString(),
      lang: r.lang,
      sensitive: r.sensitive,
      replyToId: r.replyToId,
      replyingTo,
      conversationId: rootId,
      media: r.media.map((pm) => toMediaDTO(pm.media)),
      poll,
      quoted: r.quotedPostId ? (depth === 0 ? (quotedMap.get(r.quotedPostId) ?? { id: r.quotedPostId, unavailable: "not_found" }) : { id: r.quotedPostId, unavailable: "not_found" }) : null,
      card: preview
        ? { url: preview.url, finalUrl: preview.finalUrl ?? preview.url, title: preview.title, description: preview.description, siteName: preview.siteName, imageUrl: mediaUrl(preview.imageMediaId) }
        : null,
      counts: {
        replies: replyC.get(r.id) ?? 0,
        reposts: repostC.get(r.id) ?? 0,
        quotes: quoteC.get(r.id) ?? 0,
        likes: likeC.get(r.id) ?? 0,
      },
      viewer: {
        liked: liked.has(r.id),
        reposted: reposted.has(r.id),
        bookmarked: bookmarked.has(r.id),
        isAuthor: r.authorId === g.id,
        canReply: eligibility.ok,
        replyRestriction: eligibility.reason,
        conversationMuted: mutedConv.has(rootId),
        canHide: !!r.replyToId && rootAuthorIsViewer && r.authorId !== g.id,
        authorMuted: g.muting.has(r.authorId),
        authorFollowed: g.following.has(r.authorId),
      },
      replyAudience: r.replyAudience,
      pinned: false,
      hidden: !!r.hiddenReply,
    };
    out.set(id, dto);
  }
  // Pinned flags (author.pinnedPostId) in one query.
  const authorIds = Array.from(new Set(visible.map((r) => r.authorId)));
  if (authorIds.length) {
    const pins = await db
      .select({ pinnedPostId: t.user.pinnedPostId })
      .from(t.user)
      .where(and(eq(t.user.workspaceId, ws), inArray(t.user.id, authorIds), isNotNull(t.user.pinnedPostId)));
    for (const p of pins) {
      const d = p.pinnedPostId ? out.get(p.pinnedPostId) : undefined;
      if (d && "author" in d) d.pinned = true;
    }
  }
  return out;
}

export function isPost(x: PostDTO | UnavailableDTO | undefined | null): x is PostDTO {
  return !!x && !("unavailable" in x);
}

/** Serialize and return only visible PostDTOs, in input order. */
export async function visiblePosts(db: Tx, ctx: Ctx, g: ViewerGraph, ids: string[]): Promise<PostDTO[]> {
  const map = await serializePosts(db, ctx, g, ids);
  return ids.map((id) => map.get(id)).filter(isPost);
}
