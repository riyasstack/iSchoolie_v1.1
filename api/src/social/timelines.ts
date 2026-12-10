/**
 * Timelines. Ported from web/src/server/services/timelines.ts, same rules:
 *
 * Latest: posts by the viewer and accounts they follow (plus replies among them) and reposts by
 * followed accounts, strictly newest first. No recommendations.
 *
 * Home (documented, deterministic ranking):
 *   candidates = Latest pool from the last 14 days
 *              + public posts matching followed topics (labelled with the topic)
 *              + public posts liked by 2+ people the viewer follows ("liked" context)
 *   score = recency (half-life 18h) × (1 + 0.25·ln(1 + likes + 2·reposts + replies)) × source weight
 *   Engagement is counted as of the first page's `asOf`, so paging is stable while new posts arrive.
 * Both honour visibility, blocks, mutes and muted words.
 */
import { and, count, desc, eq, gte, inArray, isNull, lte, or, sql, type SQL } from "drizzle-orm";
import * as t from "../db/schema";
import { ApiError, notFound } from "../common/api-error";
import type { EntryContext, PostDTO, TimelineEntry, TimelinePage } from "@ischoolie/shared/types";
import { canViewProfileContent, filteredFromFeeds, postAccess, type ViewerGraph } from "./policy";
import { loadViewerGraph, toUserDTO, userCard, userColumns, userWith } from "./graph";
import { inIds, isPost, serializePosts } from "./serialize";
import { likeEscape } from "./messages";
import type { Scope } from "./scope";

const PAGE = 20;

interface Cand {
  key: string;
  postId: string;
  at: Date;
  context?: EntryContext;
}

export function encode(o: unknown) {
  return Buffer.from(JSON.stringify(o)).toString("base64url");
}
export function decode<T>(s: string | null | undefined): T | null {
  if (!s) return null;
  try {
    return JSON.parse(Buffer.from(s, "base64url").toString()) as T;
  } catch {
    throw new ApiError("VALIDATION", "Invalid cursor.");
  }
}

type ChronoCursor = { t: string; k: string };

function beforeCursor(c: Cand, cur: ChronoCursor | null) {
  if (!cur) return true;
  const tt = new Date(cur.t).getTime();
  const ct = c.at.getTime();
  return ct < tt || (ct === tt && c.key < cur.k);
}

/** A post with its author card (the old `postAuthorInclude`). */
export const withAuthor = { author: userCard } as const;

/** `col` (a text[]) shares an element with `values`. */
const overlaps = (col: SQL | typeof t.post.hashtags, values: string[]) => sql`${col} && ${sql`ARRAY[${sql.join(values.map((v) => sql`${v}`), sql`, `)}]::text[]`}`;
/** Prisma's `contains` on a text column. */
export const contains = (col: typeof t.post.textLower | typeof t.user.handleLower, s: string) => sql`${col} LIKE ${`%${likeEscape(s)}%`}`;
/** Replies whose parent post is by one of these authors. */
const replyToAuthorIn = (authors: string[]) =>
  authors.length ? sql`EXISTS (SELECT 1 FROM ${t.post} rt WHERE rt.id = ${t.post.replyToId} AND rt."workspaceId" = ${t.post.workspaceId} AND rt."authorId" IN (${sql.join(authors.map((a) => sql`${a}`), sql`, `)}))` : sql`false`;

/** Loads chronological candidates (posts + reposts) for a set of authors. */
async function chronoCandidates(
  s: Scope,
  g: ViewerGraph,
  opts: { authors: string[] | null; repostersOf?: string[]; includeReplies: "none" | "among" | "all" | "self"; before: Date | null; take: number; mediaOnly?: boolean; applyFeedFilters: boolean },
): Promise<Cand[]> {
  const ws = s.ctx.workspace.id;
  const replyFilter =
    opts.includeReplies === "none"
      ? isNull(t.post.replyToId)
      : opts.includeReplies === "among" || opts.includeReplies === "self"
        ? or(isNull(t.post.replyToId), replyToAuthorIn(opts.authors ?? []))
        : undefined;
  const posts = await s.tx.query.post.findMany({
    where: and(
      eq(t.post.workspaceId, ws),
      opts.authors ? inIds(t.post.authorId, opts.authors) : undefined,
      isNull(t.post.deletedAt),
      opts.before ? lte(t.post.createdAt, opts.before) : undefined,
      replyFilter,
      opts.mediaOnly ? sql`EXISTS (SELECT 1 FROM ${t.postMedia} pm WHERE pm."postId" = ${t.post.id})` : undefined,
    ),
    orderBy: [desc(t.post.createdAt), desc(t.post.id)],
    limit: opts.take,
    with: withAuthor,
  });
  const out: Cand[] = [];
  for (const p of posts) {
    if (postAccess(g, p) !== "ok") continue;
    if (opts.applyFeedFilters && filteredFromFeeds(g, p)) continue;
    out.push({ key: `p:${p.id}`, postId: p.id, at: p.createdAt });
  }
  if (opts.repostersOf?.length) {
    const reposts = await s.tx.query.repost.findMany({
      where: and(
        eq(t.repost.workspaceId, ws),
        inArray(t.repost.userId, opts.repostersOf),
        opts.before ? lte(t.repost.createdAt, opts.before) : undefined,
        sql`EXISTS (SELECT 1 FROM ${t.post} rp WHERE rp.id = ${t.repost.postId} AND rp."deletedAt" IS NULL)`,
      ),
      orderBy: [desc(t.repost.createdAt)],
      limit: opts.take,
      with: { user: userCard, post: { with: withAuthor } },
    });
    for (const r of reposts) {
      if (postAccess(g, r.post) !== "ok") continue;
      // In feeds, don't resurface the viewer's own posts via other people's reposts.
      if (opts.applyFeedFilters && (filteredFromFeeds(g, r.post) || g.muting.has(r.userId) || (r.post.authorId === g.id && r.userId !== g.id))) continue;
      out.push({ key: `r:${r.userId}:${r.postId}`, postId: r.postId, at: r.createdAt, context: { type: "repost", by: toUserDTO(r.user) } });
    }
  }
  return out;
}

async function finishChrono(s: Scope, g: ViewerGraph, cands: Cand[], cursor: ChronoCursor | null, opts: { parents?: boolean } = {}): Promise<TimelinePage> {
  const sorted = cands
    .filter((c) => beforeCursor(c, cursor))
    .sort((a, b) => b.at.getTime() - a.at.getTime() || (a.key < b.key ? 1 : a.key > b.key ? -1 : 0));
  // Deduplicate: a post appears once per page (the newest entry wins).
  const seen = new Set<string>();
  const page: Cand[] = [];
  for (const c of sorted) {
    if (seen.has(c.postId)) continue;
    seen.add(c.postId);
    page.push(c);
    if (page.length === PAGE) break;
  }
  const last = page[PAGE - 1];
  return materialize(s, g, page, page.length === PAGE && last ? encode({ t: last.at.toISOString(), k: last.key } satisfies ChronoCursor) : null, opts);
}

async function materialize(s: Scope, g: ViewerGraph, page: Cand[], nextCursor: string | null, opts: { parents?: boolean } = {}): Promise<TimelinePage> {
  const ids = page.map((c) => c.postId);
  const map = await serializePosts(s.tx, s.ctx, g, ids);
  // Optional parent context for replies (conversation module).
  const parentIds: string[] = [];
  if (opts.parents) {
    for (const id of ids) {
      const p = map.get(id);
      if (isPost(p) && p.replyToId) parentIds.push(p.replyToId);
    }
  }
  const parentMap = parentIds.length ? await serializePosts(s.tx, s.ctx, g, parentIds) : new Map();
  const posts: PostDTO[] = [];
  const entries: TimelineEntry[] = [];
  const included = new Set<string>();
  for (const c of page) {
    const p = map.get(c.postId);
    if (!isPost(p)) continue;
    let parentId: string | undefined;
    if (opts.parents && p.replyToId && !c.context) {
      const parent = parentMap.get(p.replyToId);
      if (isPost(parent) && !filteredFromFeeds(g, { authorId: parent.author.id, textLower: parent.text.toLowerCase() })) {
        parentId = parent.id;
        if (!included.has(parent.id)) {
          posts.push(parent);
          included.add(parent.id);
        }
      }
    }
    if (!included.has(p.id)) {
      posts.push(p);
      included.add(p.id);
    }
    entries.push({ key: c.key, postId: p.id, context: c.context, parentId, sortAt: c.at.toISOString() });
  }
  return { entries, posts, nextCursor };
}

// --------------------------------------------------------------------------------

/** Guests follow nobody: their Home is the public timeline (newest original public posts). */
export async function publicTimeline(s: Scope, cursorStr?: string | null): Promise<TimelinePage> {
  const g = await loadViewerGraph(s.tx, s.ctx);
  const cursor = decode<ChronoCursor>(cursorStr);
  const cands = await chronoCandidates(s, g, { authors: null, includeReplies: "none", before: cursor ? new Date(cursor.t) : null, take: PAGE * 3, applyFeedFilters: true });
  return finishChrono(s, g, cands, cursor, { parents: false });
}

export async function latestTimeline(s: Scope, cursorStr?: string | null): Promise<TimelinePage> {
  if (!s.ctx.member) return publicTimeline(s, cursorStr);
  const g = await loadViewerGraph(s.tx, s.ctx);
  const cursor = decode<ChronoCursor>(cursorStr);
  const authors = [g.id, ...g.following].filter((id) => !g.muting.has(id) || id === g.id);
  const cands = await chronoCandidates(s, g, {
    authors,
    repostersOf: [...g.following, g.id],
    includeReplies: "among",
    before: cursor ? new Date(cursor.t) : null,
    take: PAGE * 3,
    applyFeedFilters: true,
  });
  return finishChrono(s, g, cands, cursor, { parents: true });
}

type HomeCursor = { asOf: string; o: number };

async function countUpTo(s: Scope, table: typeof t.like | typeof t.repost, ids: string[], asOf: Date) {
  const rows = await s.tx
    .select({ k: table.postId, n: count() })
    .from(table as typeof t.like)
    .where(and(eq(table.workspaceId, s.ctx.workspace.id), inIds(table.postId, ids), lte(table.createdAt, asOf)))
    .groupBy(table.postId);
  return new Map(rows.map((r) => [r.k, Number(r.n)]));
}

export async function homeTimeline(s: Scope, cursorStr?: string | null): Promise<TimelinePage> {
  if (!s.ctx.member) return publicTimeline(s, cursorStr);
  const ws = s.ctx.workspace.id;
  const g = await loadViewerGraph(s.tx, s.ctx);
  const cur = decode<HomeCursor>(cursorStr);
  const asOf = cur ? new Date(cur.asOf) : new Date();
  const offset = cur?.o ?? 0;
  const since = new Date(asOf.getTime() - 14 * 86400_000);
  const authors = [g.id, ...g.following];

  const followed = await chronoCandidates(s, g, { authors, repostersOf: [...g.following], includeReplies: "among", before: asOf, take: 300, applyFeedFilters: true });
  const source = new Map<string, number>();
  const recent = followed.filter((c) => c.at >= since);
  for (const c of recent) source.set(c.key, 1);

  // Topic matches from accounts the viewer doesn't follow.
  const topics = g.topicIds.size
    ? await s.tx.select({ slug: t.topic.slug, name: t.topic.name, keywords: t.topic.keywords }).from(t.topic).where(and(eq(t.topic.workspaceId, ws), inArray(t.topic.id, [...g.topicIds])))
    : [];
  const topicCands: Cand[] = [];
  if (topics.length) {
    const pool = await s.tx.query.post.findMany({
      where: and(
        eq(t.post.workspaceId, ws),
        isNull(t.post.deletedAt),
        isNull(t.post.replyToId),
        gte(t.post.createdAt, since),
        lte(t.post.createdAt, asOf),
        sql`${t.post.authorId} NOT IN (${sql.join(authors.map((a) => sql`${a}`), sql`, `)})`,
      ),
      with: withAuthor,
      limit: 400,
    });
    for (const p of pool) {
      if (postAccess(g, p) !== "ok" || filteredFromFeeds(g, p)) continue;
      const tp = topics.find((tp) => (tp.keywords ?? []).some((k) => p.textLower.includes(k.toLowerCase())) || (p.hashtags ?? []).some((h) => (tp.keywords ?? []).includes(h)));
      if (!tp) continue;
      const key = `t:${p.id}`;
      topicCands.push({ key, postId: p.id, at: p.createdAt, context: { type: "topic", topic: { slug: tp.slug, name: tp.name } } });
      source.set(key, 0.55);
    }
  }

  // Posts liked by 2+ followed accounts (from outside the follow graph).
  const following = [...g.following];
  const likedRows = following.length
    ? await s.tx
        .select({ postId: t.like.postId })
        .from(t.like)
        .innerJoin(t.post, and(eq(t.post.id, t.like.postId), eq(t.post.workspaceId, t.like.workspaceId)))
        .where(
          and(
            eq(t.like.workspaceId, ws),
            inArray(t.like.userId, following),
            gte(t.like.createdAt, since),
            lte(t.like.createdAt, asOf),
            sql`${t.post.authorId} NOT IN (${sql.join(authors.map((a) => sql`${a}`), sql`, `)})`,
            isNull(t.post.deletedAt),
            isNull(t.post.replyToId),
          ),
        )
        .groupBy(t.like.postId)
        .having(sql`count(*) >= 2`)
    : [];
  const likedCands: Cand[] = [];
  if (likedRows.length) {
    const rows = await s.tx.query.post.findMany({ where: and(eq(t.post.workspaceId, ws), inArray(t.post.id, likedRows.map((r) => r.postId))), with: withAuthor });
    const likers = await s.tx.query.like.findMany({
      where: and(eq(t.like.workspaceId, ws), inIds(t.like.postId, rows.map((r) => r.id)), inArray(t.like.userId, following)),
      with: { user: userCard },
      orderBy: [desc(t.like.createdAt)],
    });
    for (const p of rows) {
      if (postAccess(g, p) !== "ok" || filteredFromFeeds(g, p)) continue;
      const by = likers.find((l) => l.postId === p.id);
      if (!by) continue;
      const key = `l:${p.id}`;
      likedCands.push({ key, postId: p.id, at: p.createdAt, context: { type: "liked", by: toUserDTO(by.user) } });
      source.set(key, 0.45);
    }
  }

  const all = [...recent, ...topicCands, ...likedCands];
  const ids = Array.from(new Set(all.map((c) => c.postId)));
  const L = await countUpTo(s, t.like, ids, asOf);
  const R = await countUpTo(s, t.repost, ids, asOf);
  const replyRows = await s.tx
    .select({ k: t.post.replyToId, n: count() })
    .from(t.post)
    .where(and(eq(t.post.workspaceId, ws), inIds(t.post.replyToId, ids), isNull(t.post.deletedAt), lte(t.post.createdAt, asOf)))
    .groupBy(t.post.replyToId);
  const Rp = new Map(replyRows.map((r) => [r.k as string, Number(r.n)]));
  const HALF_LIFE_H = 18;
  const score = (c: Cand) => {
    const ageH = Math.max(0, (asOf.getTime() - c.at.getTime()) / 3600_000);
    const engagement = (L.get(c.postId) ?? 0) + 2 * (R.get(c.postId) ?? 0) + (Rp.get(c.postId) ?? 0);
    return Math.pow(0.5, ageH / HALF_LIFE_H) * (1 + 0.25 * Math.log1p(engagement)) * (source.get(c.key) ?? 1);
  };
  const ranked = all
    .map((c) => ({ c, s: score(c) }))
    .sort((a, b) => b.s - a.s || (a.c.key < b.c.key ? -1 : 1))
    .map((x) => x.c);
  const seen = new Set<string>();
  const deduped = ranked.filter((c) => (seen.has(c.postId) ? false : (seen.add(c.postId), true)));
  const page = deduped.slice(offset, offset + PAGE);
  const next = offset + PAGE < deduped.length ? encode({ asOf: asOf.toISOString(), o: offset + PAGE } satisfies HomeCursor) : null;
  const res = await materialize(s, g, page, next, { parents: true });
  res.note = "Ranked by recency, engagement and your followed topics.";
  return res;
}

/** Count of posts newer than `since` that would appear in Latest (for "Show new posts"). */
export async function newPostsSince(s: Scope, since: string) {
  if (!s.ctx.member) return { count: 0, authors: [] };
  const g = await loadViewerGraph(s.tx, s.ctx);
  const sinceDate = new Date(since);
  if (Number.isNaN(sinceDate.getTime())) throw new ApiError("VALIDATION", "Invalid date.");
  const rows = await s.tx.query.post.findMany({
    where: and(
      eq(t.post.workspaceId, s.ctx.workspace.id),
      inIds(t.post.authorId, [...g.following]),
      isNull(t.post.deletedAt),
      sql`${t.post.createdAt} > ${sinceDate}`,
      or(isNull(t.post.replyToId), replyToAuthorIn([...g.following, g.id])),
    ),
    with: withAuthor,
    orderBy: [desc(t.post.createdAt)],
    limit: 50,
  });
  const visible = rows.filter((p) => postAccess(g, p) === "ok" && !filteredFromFeeds(g, p));
  return { count: visible.length, authors: visible.slice(0, 3).map((p) => toUserDTO(p.author)) };
}

// ------------------------------- profiles ---------------------------------------

async function profileTarget(s: Scope, g: ViewerGraph, handle: string) {
  const user = await s.tx.query.user.findFirst({
    where: and(eq(t.user.workspaceId, s.ctx.workspace.id), eq(t.user.handleLower, handle.toLowerCase())),
    columns: { ...userColumns, pinnedPostId: true },
    with: userWith,
  });
  if (!user) throw notFound("That account");
  if (!canViewProfileContent(g, user)) throw new ApiError(user.isProtected ? "PROTECTED" : "FORBIDDEN", "These posts are not available.");
  return user;
}

export async function profileTimeline(s: Scope, handle: string, tab: "posts" | "with_replies" | "media" | "likes", cursorStr?: string | null): Promise<TimelinePage> {
  const g = await loadViewerGraph(s.tx, s.ctx);
  const user = await profileTarget(s, g, handle);
  const cursor = decode<ChronoCursor>(cursorStr);
  if (tab === "likes") {
    const rows = await s.tx.query.like.findMany({
      where: and(
        eq(t.like.workspaceId, s.ctx.workspace.id),
        eq(t.like.userId, user.id),
        sql`EXISTS (SELECT 1 FROM ${t.post} lp WHERE lp.id = ${t.like.postId} AND lp."deletedAt" IS NULL)`,
        cursor ? lte(t.like.createdAt, new Date(cursor.t)) : undefined,
      ),
      orderBy: [desc(t.like.createdAt), desc(t.like.postId)],
      limit: PAGE * 2,
      with: { post: { with: withAuthor } },
    });
    const cands = rows.filter((r) => postAccess(g, r.post) === "ok").map((r) => ({ key: `k:${r.postId}`, postId: r.postId, at: r.createdAt }));
    return finishChrono(s, g, cands, cursor);
  }
  const cands = await chronoCandidates(s, g, {
    authors: [user.id],
    repostersOf: tab === "media" ? undefined : [user.id],
    includeReplies: tab === "with_replies" ? "all" : tab === "media" ? "all" : "self",
    before: cursor ? new Date(cursor.t) : null,
    take: PAGE * 2,
    mediaOnly: tab === "media",
    applyFeedFilters: false,
  });
  const page = await finishChrono(s, g, cands, cursor);
  // Pinned post first on the first page of Posts.
  if (tab === "posts" && !cursor && user.pinnedPostId) {
    const map = await serializePosts(s.tx, s.ctx, g, [user.pinnedPostId]);
    const pinned = map.get(user.pinnedPostId);
    if (isPost(pinned)) {
      page.entries = page.entries.filter((e) => !(e.postId === pinned.id && !e.context));
      page.entries.unshift({ key: `pin:${pinned.id}`, postId: pinned.id, context: { type: "pinned" }, sortAt: pinned.createdAt });
      if (!page.posts.some((p) => p.id === pinned.id)) page.posts.push(pinned);
    }
  }
  return page;
}

// ------------------------------- lists ------------------------------------------

export async function listTimeline(s: Scope, listId: string, cursorStr?: string | null): Promise<TimelinePage> {
  const g = await loadViewerGraph(s.tx, s.ctx);
  const list = await s.tx.query.list.findFirst({
    where: and(eq(t.list.workspaceId, s.ctx.workspace.id), eq(t.list.id, listId)),
    with: { members: { columns: { userId: true } }, owner: userCard },
  });
  if (!list || (list.isPrivate && list.ownerId !== g.id)) throw notFound("That circle");
  if (list.ownerId !== g.id && (g.blockedBy.has(list.ownerId) || g.blocking.has(list.ownerId))) throw notFound("That circle");
  const cursor = decode<ChronoCursor>(cursorStr);
  const members = list.members.map((m) => m.userId);
  if (!members.length) return { entries: [], posts: [], nextCursor: null };
  const cands = await chronoCandidates(s, g, {
    authors: members,
    repostersOf: members,
    includeReplies: "among",
    before: cursor ? new Date(cursor.t) : null,
    take: PAGE * 3,
    applyFeedFilters: true,
  });
  return finishChrono(s, g, cands, cursor);
}

// ------------------------------- topics -----------------------------------------

export async function topicTimeline(s: Scope, slug: string, cursorStr?: string | null): Promise<TimelinePage> {
  const g = await loadViewerGraph(s.tx, s.ctx);
  const [topic] = await s.tx.select().from(t.topic).where(and(eq(t.topic.workspaceId, s.ctx.workspace.id), eq(t.topic.slug, slug))).limit(1);
  if (!topic) throw notFound("That interest");
  const cursor = decode<ChronoCursor>(cursorStr);
  const keywords = topic.keywords ?? [];
  const rows = await s.tx.query.post.findMany({
    where: and(
      eq(t.post.workspaceId, s.ctx.workspace.id),
      isNull(t.post.deletedAt),
      isNull(t.post.replyToId),
      cursor ? lte(t.post.createdAt, new Date(cursor.t)) : undefined,
      or(...keywords.map((k) => contains(t.post.textLower, k.toLowerCase())), keywords.length ? overlaps(t.post.hashtags, keywords) : sql`false`),
    ),
    orderBy: [desc(t.post.createdAt), desc(t.post.id)],
    limit: PAGE * 2,
    with: withAuthor,
  });
  const cands = rows.filter((p) => postAccess(g, p) === "ok" && !filteredFromFeeds(g, p)).map((p) => ({ key: `p:${p.id}`, postId: p.id, at: p.createdAt }));
  return finishChrono(s, g, cands, cursor);
}

// ------------------------------- bookmarks --------------------------------------

export async function bookmarksTimeline(s: Scope, cursorStr?: string | null): Promise<TimelinePage & { unavailable: number }> {
  const g = await loadViewerGraph(s.tx, s.ctx);
  const cursor = decode<ChronoCursor>(cursorStr);
  const rows = await s.tx.query.bookmark.findMany({
    where: and(eq(t.bookmark.workspaceId, s.ctx.workspace.id), eq(t.bookmark.userId, g.id), cursor ? lte(t.bookmark.createdAt, new Date(cursor.t)) : undefined),
    orderBy: [desc(t.bookmark.createdAt), desc(t.bookmark.postId)],
    limit: PAGE * 2,
    with: { post: { with: withAuthor } },
  });
  // Deleted or newly inaccessible bookmarks are skipped (no content leaks) and counted.
  let unavailable = 0;
  const cands: Cand[] = [];
  for (const r of rows) {
    if (postAccess(g, r.post) !== "ok") {
      unavailable++;
      continue;
    }
    cands.push({ key: `b:${r.postId}`, postId: r.postId, at: r.createdAt });
  }
  const page = await finishChrono(s, g, cands, cursor);
  return { ...page, unavailable };
}
