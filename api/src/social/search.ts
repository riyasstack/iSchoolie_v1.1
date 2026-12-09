/**
 * Search (posts and people), typeahead, recent and saved searches, and trends. Ported from
 * web/src/server/services/search.ts; same query language (shared/search-query) and answers.
 */
import { and, asc, count, desc, eq, ilike, inArray, isNotNull, isNull, or, sql, type SQL } from "drizzle-orm";
import * as t from "../db/schema";
import { invalid } from "../common/api-error";
import { parseSearchQuery } from "@ischoolie/shared/search-query";
import type { TimelinePage, TrendDTO, UserListItem } from "@ischoolie/shared/types";
import { postAccess } from "./policy";
import { loadViewerGraph, relationshipsFor, toUserDTO, userCard, userColumns, userWith } from "./graph";
import { inIds, isPost, serializePosts } from "./serialize";
import { likeEscape } from "./messages";
import { rid } from "./posts";
import { CURATED_TRENDS } from "./curated-trends";
import type { Scope } from "./scope";

const PAGE = 20;

export type SearchTab = "top" | "live" | "user" | "image" | "video";

const has = (s: string) => sql`${t.post.textLower} LIKE ${`%${likeEscape(s)}%`}`;
const withMediaKind = (kinds: ("IMAGE" | "GIF" | "VIDEO")[] | null) =>
  kinds
    ? sql`EXISTS (SELECT 1 FROM ${t.postMedia} pm JOIN ${t.mediaAsset} ma ON ma.id = pm."mediaId" WHERE pm."postId" = ${t.post.id} AND ma.kind::text IN (${sql.join(kinds.map((k) => sql`${k}`), sql`, `)}))`
    : sql`EXISTS (SELECT 1 FROM ${t.postMedia} pm WHERE pm."postId" = ${t.post.id})`;

/** The post filter a parsed query describes (the old postWhere). */
function postWhere(ws: string, q: ReturnType<typeof parseSearchQuery>, userIds: Map<string, string>): SQL[] {
  const all: SQL[] = [eq(t.post.workspaceId, ws), isNull(t.post.deletedAt)];
  for (const w of q.all) all.push(has(w));
  for (const p of q.phrases) all.push(has(p));
  if (q.any.length) all.push(or(...q.any.map(has))!);
  for (const n of q.none) all.push(sql`NOT (${has(n)})`);
  for (const h of q.hashtags) all.push(sql`${h} = ANY(${t.post.hashtags})`);
  const idOf = (h: string) => userIds.get(h) ?? "__none__";
  if (q.from.length) all.push(inArray(t.post.authorId, q.from.map(idOf)));
  if (q.to.length)
    all.push(sql`EXISTS (SELECT 1 FROM ${t.post} rp WHERE rp.id = ${t.post.replyToId} AND rp."authorId" IN (${sql.join(q.to.map((h) => sql`${idOf(h)}`), sql`, `)}))`);
  for (const m of q.mentions) all.push(sql`EXISTS (SELECT 1 FROM ${t.mention} mn WHERE mn."postId" = ${t.post.id} AND mn."userId" = ${idOf(m)})`);
  if (q.since) all.push(sql`${t.post.createdAt} >= ${new Date(`${q.since}T00:00:00Z`)}`);
  if (q.until) all.push(sql`${t.post.createdAt} < ${new Date(`${q.until}T00:00:00Z`)}`);
  if (q.filters.has("replies")) all.push(isNotNull(t.post.replyToId));
  if (q.excludeReplies) all.push(isNull(t.post.replyToId));
  if (q.filters.has("media")) all.push(withMediaKind(null));
  if (q.filters.has("images")) all.push(withMediaKind(["IMAGE", "GIF"]));
  if (q.filters.has("videos")) all.push(withMediaKind(["VIDEO"]));
  if (q.filters.has("links")) all.push(or(has("http://"), has("https://"))!);
  if (q.lang) all.push(eq(t.post.lang, q.lang));
  return all;
}


export async function searchPosts(s: Scope, query: string, tab: SearchTab, cursor?: string | null): Promise<TimelinePage> {
  await s.limit(`search:${s.ctx.actor.id}`, 120, 60, "Too many searches. Wait a moment.");
  const q = parseSearchQuery(query.slice(0, 500));
  const empty = !q.all.length && !q.phrases.length && !q.any.length && !q.hashtags.length && !q.from.length && !q.to.length && !q.mentions.length && !q.filters.size && !q.since && !q.until;
  if (empty) return { entries: [], posts: [], nextCursor: null };
  const ws = s.ctx.workspace.id;
  const g = await loadViewerGraph(s.tx, s.ctx);
  const handles = [...q.from, ...q.to, ...q.mentions];
  const users = handles.length
    ? await s.tx.select({ id: t.user.id, handleLower: t.user.handleLower }).from(t.user).where(and(eq(t.user.workspaceId, ws), inArray(t.user.handleLower, handles)))
    : [];
  const where = postWhere(ws, q, new Map(users.map((u) => [u.handleLower, u.id])));
  if (tab === "image") where.push(withMediaKind(["IMAGE", "GIF"]));
  if (tab === "video") where.push(withMediaKind(["VIDEO"]));
  const found = await s.tx.query.post.findMany({
    where: and(...where),
    with: { author: userCard },
    orderBy: [desc(t.post.createdAt), desc(t.post.id)],
    limit: 500,
  });
  const ids = found.map((p) => p.id);
  const counts = async (table: typeof t.like | typeof t.repost) =>
    new Map(
      (await s.tx.select({ k: table.postId, n: count() }).from(table as typeof t.like).where(inIds(table.postId, ids)).groupBy(table.postId)).map((r) => [r.k, Number(r.n)]),
    );
  const L = await counts(t.like);
  const R = await counts(t.repost);
  const Rp = new Map(
    (await s.tx.select({ k: t.post.replyToId, n: count() }).from(t.post).where(inIds(t.post.replyToId, ids)).groupBy(t.post.replyToId)).map((r) => [r.k as string, Number(r.n)]),
  );
  const rows = found.map((p) => ({ ...p, likes: L.get(p.id) ?? 0, reposts: R.get(p.id) ?? 0, replies: Rp.get(p.id) ?? 0 }));
  const [prefs] = await s.tx.select().from(t.preferences).where(eq(t.preferences.userId, s.ctx.actor.id)).limit(1);
  // Search respects visibility; muted accounts (and blocked) are excluded. Muted words apply to Home only.
  let visible = rows.filter((p) => postAccess(g, p) === "ok" && !(p.authorId !== g.id && g.muting.has(p.authorId)));
  if (prefs?.searchHideSensitive) visible = visible.filter((p) => !p.sensitive);
  visible = visible.filter((p) => p.likes >= q.minFaves && p.replies >= q.minReplies && p.reposts >= q.minReposts);
  if (tab === "top") {
    const now = Date.now();
    const score = (p: (typeof rows)[number]) => (p.likes + 2 * p.reposts + p.replies + 1) * Math.pow(0.5, (now - p.createdAt.getTime()) / (72 * 3600_000));
    visible.sort((a, b) => score(b) - score(a) || b.createdAt.getTime() - a.createdAt.getTime());
  }
  const offset = cursor ? parseInt(cursor, 10) || 0 : 0;
  const page = visible.slice(offset, offset + PAGE);
  const map = await serializePosts(s.tx, s.ctx, g, page.map((p) => p.id));
  const posts = page.map((p) => map.get(p.id)).filter(isPost);
  return {
    entries: posts.map((p) => ({ key: `s:${p.id}`, postId: p.id, sortAt: p.createdAt })),
    posts,
    nextCursor: offset + PAGE < visible.length ? String(offset + PAGE) : null,
  };
}

export async function searchPeople(s: Scope, query: string, cursor?: string | null): Promise<{ items: UserListItem[]; nextCursor: string | null }> {
  const ws = s.ctx.workspace.id;
  const g = await loadViewerGraph(s.tx, s.ctx);
  const term = query.trim().replace(/^@/, "").toLowerCase();
  if (!term) return { items: [], nextCursor: null };
  const offset = cursor ? parseInt(cursor, 10) || 0 : 0;
  const like = `%${likeEscape(term)}%`;
  const rows = await s.tx.query.user.findMany({
    where: and(eq(t.user.workspaceId, ws), eq(t.user.suspended, false), or(sql`${t.user.handleLower} LIKE ${like}`, ilike(t.user.displayName, like), ilike(t.user.bio, like))),
    columns: { ...userColumns, bio: true },
    with: userWith,
    limit: 200,
  });
  const visible = rows
    .filter((u) => !g.blockedBy.has(u.id) && !g.muting.has(u.id))
    .sort(
      (a, b) =>
        Number(b.handle.toLowerCase().startsWith(term)) - Number(a.handle.toLowerCase().startsWith(term)) ||
        Number(g.following.has(b.id)) - Number(g.following.has(a.id)) ||
        a.handle.localeCompare(b.handle),
    );
  const page = visible.slice(offset, offset + 30);
  const rel = await relationshipsFor(s.tx, s.ctx, g, page.map((u) => u.id));
  return {
    items: page.map((u) => ({ user: toUserDTO(u), bio: u.bio, relationship: rel.get(u.id)!, isSelf: u.id === g.id })),
    nextCursor: offset + 30 < visible.length ? String(offset + 30) : null,
  };
}

/** Typeahead: people, hashtags, topics and institutions matching a prefix. */
export async function typeahead(s: Scope, query: string) {
  const ws = s.ctx.workspace.id;
  const term = query.trim().toLowerCase();
  if (!term) return { users: [], hashtags: [], topics: [], institutions: [] };
  const g = await loadViewerGraph(s.tx, s.ctx);
  const bare = term.replace(/^[@#]/, "");
  // The old API took the first few matches in no particular order; these are ordered by name.
  const users = term.startsWith("#")
    ? []
    : await s.tx.query.user.findMany({
        where: and(eq(t.user.workspaceId, ws), eq(t.user.suspended, false), or(sql`${t.user.handleLower} LIKE ${`${likeEscape(bare)}%`}`, ilike(t.user.displayName, `%${likeEscape(bare)}%`))),
        ...userCard,
        orderBy: [asc(t.user.handleLower)],
        limit: 8,
      });
  const tagRows = (
    await s.tx.execute(sql`
      SELECT tag, COUNT(*) AS n FROM (SELECT unnest("hashtags") AS tag FROM ${t.post} WHERE "workspaceId" = ${ws} AND "deletedAt" IS NULL) t
      WHERE tag LIKE ${bare.replace(/[%_\\]/g, "") + "%"} GROUP BY tag ORDER BY n DESC, tag ASC LIMIT 5`)
  ).rows as { tag: string; n: string }[];
  const topics = await s.tx.select().from(t.topic).where(and(eq(t.topic.workspaceId, ws), ilike(t.topic.name, `%${likeEscape(bare)}%`))).orderBy(asc(t.topic.name)).limit(3);
  const institutions =
    term.startsWith("#") || term.startsWith("@")
      ? []
      : await s.tx
          .select({ slug: t.institution.slug, name: t.institution.name, city: t.institution.city })
          .from(t.institution)
          .where(and(eq(t.institution.workspaceId, ws), eq(t.institution.status, "VERIFIED"), sql`${t.institution.nameLower} LIKE ${`%${likeEscape(bare)}%`}`))
          .orderBy(asc(t.institution.nameLower))
          .limit(3);
  return {
    users: users.filter((u) => !g.blockedBy.has(u.id)).slice(0, 5).map(toUserDTO),
    hashtags: tagRows.map((r) => ({ tag: r.tag, count: Number(r.n) })),
    topics: topics.map((tp) => ({ slug: tp.slug, name: tp.name })),
    institutions,
  };
}

export async function recordRecentSearch(s: Scope, query: string) {
  const q = query.trim().slice(0, 200);
  if (!q) return;
  await s.tx
    .insert(t.recentSearch)
    .values({ id: rid(), workspaceId: s.ctx.workspace.id, userId: s.ctx.actor.id, query: q })
    .onConflictDoUpdate({ target: [t.recentSearch.userId, t.recentSearch.query], set: { createdAt: new Date() } });
  const extra = await s.tx.select({ id: t.recentSearch.id }).from(t.recentSearch).where(eq(t.recentSearch.userId, s.ctx.actor.id)).orderBy(desc(t.recentSearch.createdAt)).offset(10);
  if (extra.length) await s.tx.delete(t.recentSearch).where(inArray(t.recentSearch.id, extra.map((e) => e.id)));
}

export async function searchHistory(s: Scope) {
  const recent = await s.tx
    .select()
    .from(t.recentSearch)
    .where(and(eq(t.recentSearch.workspaceId, s.ctx.workspace.id), eq(t.recentSearch.userId, s.ctx.actor.id)))
    .orderBy(desc(t.recentSearch.createdAt))
    .limit(10);
  const saved = await s.tx
    .select()
    .from(t.savedSearch)
    .where(and(eq(t.savedSearch.workspaceId, s.ctx.workspace.id), eq(t.savedSearch.userId, s.ctx.actor.id)))
    .orderBy(desc(t.savedSearch.createdAt));
  return { recent: recent.map((r) => ({ id: r.id, query: r.query })), saved: saved.map((x) => ({ id: x.id, query: x.query })) };
}

export async function clearRecentSearches(s: Scope, id?: string) {
  await s.tx
    .delete(t.recentSearch)
    .where(and(eq(t.recentSearch.workspaceId, s.ctx.workspace.id), eq(t.recentSearch.userId, s.ctx.actor.id), id ? eq(t.recentSearch.id, id) : undefined));
  return searchHistory(s);
}

export async function saveSearch(s: Scope, query: string, on: boolean) {
  const q = query.trim().slice(0, 200);
  if (!q) throw invalid("Nothing to save.");
  if (on) {
    const [{ n }] = (await s.tx.select({ n: count() }).from(t.savedSearch).where(eq(t.savedSearch.userId, s.ctx.actor.id))) as [{ n: number }];
    if (Number(n) >= 25) throw invalid("You can save up to 25 searches.");
    await s.tx.insert(t.savedSearch).values({ id: rid(), workspaceId: s.ctx.workspace.id, userId: s.ctx.actor.id, query: q }).onConflictDoNothing();
  } else {
    await s.tx.delete(t.savedSearch).where(and(eq(t.savedSearch.workspaceId, s.ctx.workspace.id), eq(t.savedSearch.userId, s.ctx.actor.id), eq(t.savedSearch.query, q)));
  }
  return searchHistory(s);
}

/**
 * Trends: "measured" trends are hashtags counted from posts in the last 7 days (2+ distinct
 * authors). "Curated" trends are editorial entries and are labelled as such.
 */
export async function trends(s: Scope, category?: string | null): Promise<TrendDTO[]> {
  const ws = s.ctx.workspace.id;
  const since = new Date(Date.now() - 7 * 86400_000);
  const rows = (
    await s.tx.execute(sql`
      SELECT tag, COUNT(*) AS posts, COUNT(DISTINCT "authorId") AS authors FROM (
        SELECT unnest(p."hashtags") AS tag, p."authorId" FROM ${t.post} p JOIN ${t.user} u ON u."id" = p."authorId"
        WHERE p."workspaceId" = ${ws} AND p."deletedAt" IS NULL AND p."createdAt" >= ${since} AND u."isProtected" = false AND u."suspended" = false
      ) t GROUP BY tag HAVING COUNT(DISTINCT "authorId") >= 2 ORDER BY posts DESC, tag ASC LIMIT 10`)
  ).rows as { tag: string; posts: string }[];
  const measured: TrendDTO[] = rows.map((r) => ({
    key: `m:${r.tag}`,
    label: `#${r.tag}`,
    query: `#${r.tag}`,
    category: "Buzzing in this demo",
    source: "measured",
    postCount: Number(r.posts),
    context: null,
  }));
  const curated: TrendDTO[] = [];
  for (const tr of CURATED_TRENDS) {
    const where = postWhere(ws, parseSearchQuery(tr.query), new Map());
    const [{ n }] = (await s.tx.select({ n: count() }).from(t.post).where(and(...where))) as [{ n: number }];
    curated.push({ key: `c:${tr.label}`, label: tr.label, query: tr.query, category: tr.category, source: "curated", postCount: Number(n), context: tr.context });
  }
  const all = [...measured, ...curated];
  if (!category || category === "for-you") return all;
  if (category === "trending") return measured;
  return curated.filter((tr) => tr.category.toLowerCase() === category.toLowerCase());
}
