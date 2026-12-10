/**
 * Lists ("circles"), topics ("interests") and moments ("stories"). Ported from
 * web/src/server/services/collections.ts; all reuse the central visibility policy and serializer.
 *
 * Lists the old queries returned in no defined order (subscribed, discover, a person's lists) are
 * newest first here, so they're stable.
 */
import { and, asc, count, desc, eq, inArray, isNotNull, ne, sql, type SQL } from "drizzle-orm";
import * as t from "../db/schema";
import { ApiError, forbidden, invalid, notFound } from "../common/api-error";
import type { ListDTO, MomentDTO, TopicDTO, UserListItem } from "@ischoolie/shared/types";
import { authorAccess, postAccess } from "./policy";
import { loadViewerGraph, mediaUrl, relationshipsFor, toUserDTO, userColumns, userRows, userWith, type UserRow } from "./graph";
import { inIds, isPost, serializePosts } from "./serialize";
import { rid } from "./posts";
import type { Scope } from "./scope";

// ================================ Lists =========================================

type ListBase = typeof t.list.$inferSelect;
type ListRow = ListBase & { owner: UserRow; members: number; subscriptions: number };

/** List rows with their owner card and member/subscriber counts (the old listInclude). */
async function withListExtras(s: Scope, rows: ListBase[]): Promise<ListRow[]> {
  const ids = rows.map((r) => r.id);
  const owners = new Map((await userRows(s.tx, s.ctx.workspace.id, [...new Set(rows.map((r) => r.ownerId))])).map((u) => [u.id, u]));
  const countOf = async (table: typeof t.listMember | typeof t.listSubscription) =>
    new Map((await s.tx.select({ k: table.listId, n: count() }).from(table as typeof t.listMember).where(inIds(table.listId, ids)).groupBy(table.listId)).map((r) => [r.k, Number(r.n)]));
  const members = await countOf(t.listMember);
  const subs = await countOf(t.listSubscription);
  return rows.map((r) => ({ ...r, owner: owners.get(r.ownerId)!, members: members.get(r.id) ?? 0, subscriptions: subs.get(r.id) ?? 0 }));
}

async function listsWhere(s: Scope, where: SQL | undefined, orderBy?: SQL[], limit?: number) {
  let q = s.tx.select().from(t.list).where(where).$dynamic();
  if (orderBy) q = q.orderBy(...orderBy);
  if (limit) q = q.limit(limit);
  return withListExtras(s, await q);
}

async function loadList(s: Scope, id: string) {
  return (await listsWhere(s, and(eq(t.list.workspaceId, s.ctx.workspace.id), eq(t.list.id, id))))[0];
}

async function visibleList(s: Scope, id: string) {
  const l = await loadList(s, id);
  const g = await loadViewerGraph(s.tx, s.ctx);
  // Private lists are visible only to their owner; blocked parties can't see each other's lists.
  if (!l || (l.isPrivate && l.ownerId !== s.ctx.actor.id) || (l.ownerId !== s.ctx.actor.id && authorAccess(g, { ...l.owner, isProtected: false }) !== "ok")) throw notFound("That circle");
  return l;
}

async function listDTOs(s: Scope, rows: ListRow[]): Promise<ListDTO[]> {
  const ids = rows.map((r) => r.id);
  const me = s.ctx.actor.id;
  const ws = s.ctx.workspace.id;
  const subs = await s.tx.select({ listId: t.listSubscription.listId }).from(t.listSubscription).where(and(eq(t.listSubscription.workspaceId, ws), eq(t.listSubscription.userId, me), inIds(t.listSubscription.listId, ids)));
  const pins = await s.tx.select({ listId: t.listPin.listId }).from(t.listPin).where(and(eq(t.listPin.workspaceId, ws), eq(t.listPin.userId, me), inIds(t.listPin.listId, ids)));
  const sub = new Set(subs.map((x) => x.listId));
  const pin = new Set(pins.map((x) => x.listId));
  return rows.map((l) => ({
    id: l.id,
    name: l.name,
    description: l.description,
    isPrivate: l.isPrivate,
    bannerUrl: mediaUrl(l.bannerMediaId),
    bannerMediaId: l.bannerMediaId,
    owner: toUserDTO(l.owner),
    memberCount: l.members,
    subscriberCount: l.subscriptions,
    viewer: { isOwner: l.ownerId === me, subscribed: sub.has(l.id), pinned: pin.has(l.id) },
    createdAt: l.createdAt.toISOString(),
  }));
}

const newest = [desc(t.list.createdAt), desc(t.list.id)];
const subscribedBy = (me: string) => sql`EXISTS (SELECT 1 FROM ${t.listSubscription} ls WHERE ls."listId" = ${t.list.id} AND ls."userId" = ${me})`;

export async function myLists(s: Scope) {
  const ws = s.ctx.workspace.id;
  const me = s.ctx.actor.id;
  const g = await loadViewerGraph(s.tx, s.ctx);
  const owned = await listsWhere(s, and(eq(t.list.workspaceId, ws), eq(t.list.ownerId, me)), [desc(t.list.createdAt)]);
  const subscribed = await listsWhere(s, and(eq(t.list.workspaceId, ws), eq(t.list.isPrivate, false), subscribedBy(me)), newest);
  const pinnedRows = await s.tx.select({ listId: t.listPin.listId }).from(t.listPin).where(and(eq(t.listPin.workspaceId, ws), eq(t.listPin.userId, me))).orderBy(asc(t.listPin.createdAt));
  const discover = await listsWhere(s, and(eq(t.list.workspaceId, ws), eq(t.list.isPrivate, false), ne(t.list.ownerId, me), sql`NOT ${subscribedBy(me)}`), newest, 10);
  const ok = (l: ListRow) => l.ownerId === g.id || (!g.blockedBy.has(l.ownerId) && !g.blocking.has(l.ownerId) && !l.owner.suspended);
  const all = await listDTOs(s, [...owned, ...subscribed.filter(ok), ...discover.filter(ok)]);
  const byId = new Map(all.map((l) => [l.id, l]));
  return {
    pinned: pinnedRows.map((p) => byId.get(p.listId)).filter((x): x is ListDTO => !!x),
    yours: [...owned, ...subscribed.filter(ok)].map((l) => byId.get(l.id)!).filter(Boolean),
    discover: discover.filter(ok).map((l) => byId.get(l.id)!).filter(Boolean),
  };
}

export async function getList(s: Scope, id: string): Promise<ListDTO> {
  const l = await visibleList(s, id);
  return (await listDTOs(s, [l]))[0]!;
}

async function checkMedia(s: Scope, mediaId: string | null, scope: "LIST" | "MOMENT", message: string) {
  if (!mediaId) return;
  const [m] = await s.tx.select().from(t.mediaAsset).where(and(eq(t.mediaAsset.workspaceId, s.ctx.workspace.id), eq(t.mediaAsset.id, mediaId))).limit(1);
  if (!m || m.ownerId !== s.ctx.actor.id || m.kind !== "IMAGE" || m.status !== "READY" || m.scope !== scope) throw invalid(message);
}

type ListInput = { name: string; description: string; isPrivate: boolean; bannerMediaId: string | null };

export async function createList(s: Scope, data: ListInput) {
  await s.limit(`list:${s.ctx.actor.id}`, 30, 3600);
  await checkMedia(s, data.bannerMediaId, "LIST", "That cover image isn’t available.");
  const [{ n }] = (await s.tx.select({ n: count() }).from(t.list).where(and(eq(t.list.workspaceId, s.ctx.workspace.id), eq(t.list.ownerId, s.ctx.actor.id)))) as [{ n: number }];
  if (Number(n) >= 100) throw invalid("You can own up to 100 lists in the demo.");
  const id = rid();
  await s.tx.insert(t.list).values({ id, workspaceId: s.ctx.workspace.id, ownerId: s.ctx.actor.id, ...data });
  return getList(s, id);
}

async function ownedList(s: Scope, id: string) {
  const [l] = await s.tx.select().from(t.list).where(and(eq(t.list.workspaceId, s.ctx.workspace.id), eq(t.list.id, id))).limit(1);
  if (!l || (l.isPrivate && l.ownerId !== s.ctx.actor.id)) throw notFound("That circle");
  if (l.ownerId !== s.ctx.actor.id) throw forbidden("Only the circle owner can do that.");
  return l;
}

export async function updateList(s: Scope, id: string, data: ListInput) {
  await ownedList(s, id);
  await checkMedia(s, data.bannerMediaId, "LIST", "That cover image isn’t available.");
  await s.tx.update(t.list).set(data).where(eq(t.list.id, id));
  // Making a list private removes its subscribers (they can no longer see it).
  if (data.isPrivate) {
    await s.tx.delete(t.listSubscription).where(eq(t.listSubscription.listId, id));
    await s.tx.delete(t.listPin).where(and(eq(t.listPin.listId, id), ne(t.listPin.userId, s.ctx.actor.id)));
  }
  return getList(s, id);
}

export async function deleteList(s: Scope, id: string) {
  await ownedList(s, id);
  await s.tx.delete(t.list).where(eq(t.list.id, id));
  return { deleted: true };
}

const byHandle = async (s: Scope, handle: string) =>
  (await s.tx.select().from(t.user).where(and(eq(t.user.workspaceId, s.ctx.workspace.id), eq(t.user.handleLower, handle.toLowerCase()))).limit(1))[0];

export async function setListMember(s: Scope, id: string, handle: string, on: boolean) {
  await ownedList(s, id);
  const ws = s.ctx.workspace.id;
  const u = await byHandle(s, handle);
  if (!u) throw notFound("That account");
  if (on) {
    const g = await loadViewerGraph(s.tx, s.ctx);
    if (g.blockedBy.has(u.id)) throw forbidden("You can’t add this account to lists.");
    if (g.blocking.has(u.id)) throw forbidden("Unblock this account to add it to a circle.");
    if (u.suspended) throw forbidden("This account is suspended.");
    const [{ n }] = (await s.tx.select({ n: count() }).from(t.listMember).where(eq(t.listMember.listId, id))) as [{ n: number }];
    if (Number(n) >= 500) throw invalid("Lists can have up to 500 members in the demo.");
    await s.tx.insert(t.listMember).values({ workspaceId: ws, listId: id, userId: u.id }).onConflictDoNothing();
  } else {
    await s.tx.delete(t.listMember).where(and(eq(t.listMember.workspaceId, ws), eq(t.listMember.listId, id), eq(t.listMember.userId, u.id)));
  }
  return getList(s, id);
}

export async function setListSubscription(s: Scope, id: string, on: boolean) {
  const l = await visibleList(s, id);
  if (l.ownerId === s.ctx.actor.id) throw invalid("You own this circle.");
  if (on) await s.tx.insert(t.listSubscription).values({ workspaceId: s.ctx.workspace.id, listId: id, userId: s.ctx.actor.id }).onConflictDoNothing();
  else {
    await s.tx.delete(t.listSubscription).where(and(eq(t.listSubscription.listId, id), eq(t.listSubscription.userId, s.ctx.actor.id)));
    await s.tx.delete(t.listPin).where(and(eq(t.listPin.listId, id), eq(t.listPin.userId, s.ctx.actor.id)));
  }
  return getList(s, id);
}

export async function setListPin(s: Scope, id: string, on: boolean) {
  await visibleList(s, id);
  if (on) {
    const [{ n }] = (await s.tx.select({ n: count() }).from(t.listPin).where(and(eq(t.listPin.workspaceId, s.ctx.workspace.id), eq(t.listPin.userId, s.ctx.actor.id)))) as [{ n: number }];
    if (Number(n) >= 5) throw invalid("You can pin up to 5 lists.");
    await s.tx.insert(t.listPin).values({ workspaceId: s.ctx.workspace.id, listId: id, userId: s.ctx.actor.id }).onConflictDoNothing();
  } else await s.tx.delete(t.listPin).where(and(eq(t.listPin.listId, id), eq(t.listPin.userId, s.ctx.actor.id)));
  return getList(s, id);
}

const withBio = { columns: { ...userColumns, bio: true }, with: userWith } as const;

export async function listPeople(s: Scope, id: string, kind: "members" | "followers"): Promise<UserListItem[]> {
  await visibleList(s, id);
  const g = await loadViewerGraph(s.tx, s.ctx);
  const rows =
    kind === "members"
      ? (await s.tx.query.listMember.findMany({ where: eq(t.listMember.listId, id), with: { user: withBio }, orderBy: [desc(t.listMember.addedAt)] })).map((r) => r.user)
      : (await s.tx.query.listSubscription.findMany({ where: eq(t.listSubscription.listId, id), with: { user: withBio }, orderBy: [desc(t.listSubscription.createdAt)] })).map((r) => r.user);
  const visible = rows.filter((u) => !u.suspended && !g.blockedBy.has(u.id));
  const rel = await relationshipsFor(s.tx, s.ctx, g, visible.map((u) => u.id));
  return visible.map((u) => ({ user: toUserDTO(u), bio: u.bio, relationship: rel.get(u.id)!, isSelf: u.id === g.id }));
}

/** Lists a user is a member of (public lists, plus the viewer's own private lists). */
export async function listsContaining(s: Scope, handle: string) {
  const u = await byHandle(s, handle);
  if (!u) throw notFound("That account");
  const rows = await listsWhere(
    s,
    and(
      eq(t.list.workspaceId, s.ctx.workspace.id),
      sql`EXISTS (SELECT 1 FROM ${t.listMember} lm WHERE lm."listId" = ${t.list.id} AND lm."userId" = ${u.id})`,
      sql`(${t.list.isPrivate} = false OR ${t.list.ownerId} = ${s.ctx.actor.id})`,
    ),
    newest,
  );
  return listDTOs(s, rows);
}

/** Lists owned by a user (public ones, or all if it's the viewer). */
export async function listsOwnedBy(s: Scope, handle: string) {
  const u = await byHandle(s, handle);
  if (!u) throw notFound("That account");
  const rows = await listsWhere(s, and(eq(t.list.workspaceId, s.ctx.workspace.id), eq(t.list.ownerId, u.id), u.id === s.ctx.actor.id ? undefined : eq(t.list.isPrivate, false)), newest);
  return listDTOs(s, rows);
}

/** For the membership selector: the viewer's own lists and whether `handle` is in each. */
export async function membershipFor(s: Scope, handle: string) {
  const u = await byHandle(s, handle);
  if (!u) throw notFound("That account");
  const rows = await listsWhere(s, and(eq(t.list.workspaceId, s.ctx.workspace.id), eq(t.list.ownerId, s.ctx.actor.id)), [asc(t.list.name)]);
  const members = new Set(
    (await s.tx.select({ listId: t.listMember.listId }).from(t.listMember).where(and(eq(t.listMember.userId, u.id), inIds(t.listMember.listId, rows.map((r) => r.id))))).map((m) => m.listId),
  );
  const dtos = await listDTOs(s, rows);
  return dtos.map((l) => ({ list: l, isMember: members.has(l.id) }));
}

// ================================ Topics ========================================

async function topicDTOs(s: Scope, rows: (typeof t.topic.$inferSelect)[]): Promise<TopicDTO[]> {
  const ids = rows.map((r) => r.id);
  const counts = new Map(
    (await s.tx.select({ k: t.topicFollow.topicId, n: count() }).from(t.topicFollow).where(inIds(t.topicFollow.topicId, ids)).groupBy(t.topicFollow.topicId)).map((r) => [r.k, Number(r.n)]),
  );
  const mine = new Set(
    (await s.tx.select({ k: t.topicFollow.topicId }).from(t.topicFollow).where(and(inIds(t.topicFollow.topicId, ids), eq(t.topicFollow.userId, s.ctx.actor.id)))).map((r) => r.k),
  );
  return rows.map((tp) => ({ id: tp.id, slug: tp.slug, name: tp.name, category: tp.category, description: tp.description, following: mine.has(tp.id), followerCount: counts.get(tp.id) ?? 0 }));
}

export async function topics(s: Scope): Promise<{ followed: TopicDTO[]; suggested: TopicDTO[] }> {
  const rows = await s.tx.select().from(t.topic).where(eq(t.topic.workspaceId, s.ctx.workspace.id)).orderBy(asc(t.topic.name));
  const dto = await topicDTOs(s, rows);
  return { followed: dto.filter((tp) => tp.following), suggested: dto.filter((tp) => !tp.following) };
}

export async function getTopic(s: Scope, slug: string): Promise<TopicDTO> {
  const [tp] = await s.tx.select().from(t.topic).where(and(eq(t.topic.workspaceId, s.ctx.workspace.id), eq(t.topic.slug, slug))).limit(1);
  if (!tp) throw notFound("That interest");
  return (await topicDTOs(s, [tp]))[0]!;
}

export async function setTopicFollow(s: Scope, slug: string, on: boolean) {
  const tp = await getTopic(s, slug);
  if (on) await s.tx.insert(t.topicFollow).values({ workspaceId: s.ctx.workspace.id, topicId: tp.id, userId: s.ctx.actor.id }).onConflictDoNothing();
  else await s.tx.delete(t.topicFollow).where(and(eq(t.topicFollow.topicId, tp.id), eq(t.topicFollow.userId, s.ctx.actor.id)));
  return getTopic(s, slug);
}

// ================================ Moments =======================================

type MomentBase = typeof t.moment.$inferSelect;
type MomentRow = MomentBase & { owner: UserRow; items: number };

async function momentsWhere(s: Scope, where: SQL | undefined, orderBy: SQL[], limit?: number): Promise<MomentRow[]> {
  let q = s.tx.select().from(t.moment).where(where).orderBy(...orderBy).$dynamic();
  if (limit) q = q.limit(limit);
  const rows = await q;
  const owners = new Map((await userRows(s.tx, s.ctx.workspace.id, [...new Set(rows.map((r) => r.ownerId))])).map((u) => [u.id, u]));
  const counts = new Map(
    (await s.tx.select({ k: t.momentItem.momentId, n: count() }).from(t.momentItem).where(inIds(t.momentItem.momentId, rows.map((r) => r.id))).groupBy(t.momentItem.momentId)).map((r) => [r.k, Number(r.n)]),
  );
  return rows.map((m) => ({ ...m, owner: owners.get(m.ownerId)!, items: counts.get(m.id) ?? 0 }));
}

function momentDTO(s: Scope, m: MomentRow): MomentDTO {
  return {
    id: m.id,
    title: m.title,
    description: m.description,
    coverUrl: mediaUrl(m.coverMediaId),
    coverMediaId: m.coverMediaId,
    owner: toUserDTO(m.owner),
    publishedAt: m.publishedAt?.toISOString() ?? null,
    createdAt: m.createdAt.toISOString(),
    updatedAt: m.updatedAt.toISOString(),
    itemCount: m.items,
    isOwner: m.ownerId === s.ctx.actor.id,
  };
}

export async function moments(s: Scope) {
  const ws = s.ctx.workspace.id;
  const me = s.ctx.actor.id;
  const g = await loadViewerGraph(s.tx, s.ctx);
  const mine = await momentsWhere(s, and(eq(t.moment.workspaceId, ws), eq(t.moment.ownerId, me)), [desc(t.moment.updatedAt)]);
  const published = await momentsWhere(s, and(eq(t.moment.workspaceId, ws), isNotNull(t.moment.publishedAt), ne(t.moment.ownerId, me)), [desc(t.moment.publishedAt)], 30);
  return {
    mine: mine.map((m) => momentDTO(s, m)),
    discover: published.filter((m) => authorAccess(g, { ...m.owner, isProtected: false }) === "ok").map((m) => momentDTO(s, m)),
  };
}

export async function getMoment(s: Scope, id: string) {
  const ws = s.ctx.workspace.id;
  const g = await loadViewerGraph(s.tx, s.ctx);
  const [m] = await momentsWhere(s, and(eq(t.moment.workspaceId, ws), eq(t.moment.id, id)), []);
  if (!m || (!m.publishedAt && m.ownerId !== s.ctx.actor.id)) throw notFound("That story");
  if (m.ownerId !== s.ctx.actor.id && authorAccess(g, { ...m.owner, isProtected: false }) !== "ok") throw notFound("That story");
  const items = await s.tx.select({ postId: t.momentItem.postId }).from(t.momentItem).where(eq(t.momentItem.momentId, id)).orderBy(asc(t.momentItem.position));
  // Visibility is re-checked for every post at render time: curation never exposes protected content.
  const map = await serializePosts(s.tx, s.ctx, g, items.map((i) => i.postId));
  const posts = items.map((i) => map.get(i.postId)!).filter(Boolean);
  return { moment: momentDTO(s, m), items: posts.map((p) => (isPost(p) ? { post: p } : { unavailable: p })), posts: posts.filter(isPost) };
}

async function validateMomentPosts(s: Scope, postIds: string[]) {
  const g = await loadViewerGraph(s.tx, s.ctx);
  const rows = postIds.length
    ? await s.tx.query.post.findMany({ where: and(eq(t.post.workspaceId, s.ctx.workspace.id), inArray(t.post.id, postIds)), with: { author: { columns: userColumns, with: userWith } } })
    : [];
  if (rows.length !== new Set(postIds).size) throw invalid("Some posts don’t exist.");
  for (const r of rows) {
    if (postAccess(g, r) !== "ok") throw invalid("You can only add posts you can see.");
    if (r.author.isProtected) throw invalid("Posts from protected accounts can’t be added to Moments.");
  }
}

type MomentInput = { title: string; description: string; coverMediaId: string | null; postIds: string[] };
const itemsFor = (s: Scope, momentId: string, postIds: string[]) =>
  Array.from(new Set(postIds)).map((postId, position) => ({ workspaceId: s.ctx.workspace.id, momentId, postId, position }));

export async function createMoment(s: Scope, data: MomentInput) {
  await s.limit(`moment:${s.ctx.actor.id}`, 30, 3600);
  await validateMomentPosts(s, data.postIds);
  await checkMedia(s, data.coverMediaId, "MOMENT", "That cover image isn’t available.");
  const id = rid();
  await s.tx.insert(t.moment).values({ id, workspaceId: s.ctx.workspace.id, ownerId: s.ctx.actor.id, title: data.title, description: data.description, coverMediaId: data.coverMediaId, updatedAt: new Date() });
  const items = itemsFor(s, id, data.postIds);
  if (items.length) await s.tx.insert(t.momentItem).values(items);
  return getMoment(s, id);
}

async function ownedMoment(s: Scope, id: string) {
  const [m] = await s.tx.select().from(t.moment).where(and(eq(t.moment.workspaceId, s.ctx.workspace.id), eq(t.moment.id, id))).limit(1);
  if (!m || (!m.publishedAt && m.ownerId !== s.ctx.actor.id)) throw notFound("That story");
  if (m.ownerId !== s.ctx.actor.id) throw forbidden("Only the creator can edit this story.");
  return m;
}

export async function updateMoment(s: Scope, id: string, data: MomentInput) {
  await ownedMoment(s, id);
  await validateMomentPosts(s, data.postIds);
  await checkMedia(s, data.coverMediaId, "MOMENT", "That cover image isn’t available.");
  await s.tx.update(t.moment).set({ title: data.title, description: data.description, coverMediaId: data.coverMediaId, updatedAt: new Date() }).where(eq(t.moment.id, id));
  await s.tx.delete(t.momentItem).where(eq(t.momentItem.momentId, id));
  const items = itemsFor(s, id, data.postIds);
  if (items.length) await s.tx.insert(t.momentItem).values(items);
  return getMoment(s, id);
}

export async function publishMoment(s: Scope, id: string, publish: boolean) {
  const m = await ownedMoment(s, id);
  if (publish) {
    const [{ n }] = (await s.tx.select({ n: count() }).from(t.momentItem).where(eq(t.momentItem.momentId, id))) as [{ n: number }];
    if (!Number(n)) throw invalid("Add at least one post before publishing.");
  }
  await s.tx.update(t.moment).set({ publishedAt: publish ? (m.publishedAt ?? new Date()) : null, updatedAt: new Date() }).where(eq(t.moment.id, id));
  return getMoment(s, id);
}

export async function deleteMoment(s: Scope, id: string) {
  await ownedMoment(s, id);
  await s.tx.delete(t.moment).where(eq(t.moment.id, id));
  return { deleted: true };
}

export { ApiError };
