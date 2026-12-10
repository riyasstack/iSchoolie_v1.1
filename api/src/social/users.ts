/**
 * Profiles, follows, follow requests, blocks, mutes, connection lists, suggestions and account
 * settings. Ported from web/src/server/services/users.ts; same rules and answers.
 */
import { and, asc, count, desc, eq, ilike, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import * as t from "../db/schema";
import { ApiError, forbidden, invalid, notFound } from "../common/api-error";
import { validateHandle } from "@ischoolie/shared/text";
import type { ProfileDTO, UserListItem } from "@ischoolie/shared/types";
import { authorAccess, canViewProfileContent, type ViewerGraph } from "./policy";
import { loadViewerGraph, mediaUrl, relationshipsFor, toUserDTO, userColumns, userWith, type UserRow } from "./graph";
import { dedupeKeys, notify, retractNotification } from "./notifications";
import { likeEscape } from "./messages";
import { rid } from "./posts";
import type { Scope } from "./scope";

const n = async (q: Promise<{ n: number }[]>) => Number((await q)[0]?.n ?? 0);

async function findByHandle(s: Scope, handle: string) {
  const u = await s.tx.query.user.findFirst({
    where: and(eq(t.user.workspaceId, s.ctx.workspace.id), eq(t.user.handleLower, handle.toLowerCase())),
    with: userWith,
  });
  if (!u) throw notFound("That account");
  return u;
}

export async function getProfile(s: Scope, handle: string): Promise<ProfileDTO> {
  const ws = s.ctx.workspace.id;
  const g = await loadViewerGraph(s.tx, s.ctx);
  const u = await findByHandle(s, handle);
  const access = authorAccess(g, u);
  const canView = access === "ok";
  const followersCount = await n(s.tx.select({ n: count() }).from(t.follow).where(and(eq(t.follow.workspaceId, ws), eq(t.follow.followeeId, u.id))));
  const followingCount = await n(s.tx.select({ n: count() }).from(t.follow).where(and(eq(t.follow.workspaceId, ws), eq(t.follow.followerId, u.id))));
  const postsCount = await n(s.tx.select({ n: count() }).from(t.post).where(and(eq(t.post.workspaceId, ws), eq(t.post.authorId, u.id), isNull(t.post.deletedAt))));
  const likesCount = canView
    ? await n(
        s.tx
          .select({ n: count() })
          .from(t.like)
          .innerJoin(t.post, eq(t.post.id, t.like.postId))
          .where(and(eq(t.like.workspaceId, ws), eq(t.like.userId, u.id), isNull(t.post.deletedAt))),
      )
    : 0;
  const mediaCount = canView
    ? await n(
        s.tx
          .select({ n: count() })
          .from(t.post)
          .where(and(eq(t.post.workspaceId, ws), eq(t.post.authorId, u.id), isNull(t.post.deletedAt), sql`EXISTS (SELECT 1 FROM ${t.postMedia} pm WHERE pm."postId" = ${t.post.id})`)),
      )
    : 0;
  const listedCount = await n(
    s.tx
      .select({ n: count() })
      .from(t.listMember)
      .innerJoin(t.list, eq(t.list.id, t.listMember.listId))
      .where(and(eq(t.listMember.workspaceId, ws), eq(t.listMember.userId, u.id), eq(t.list.isPrivate, false))),
  );
  const rel = await relationshipsFor(s.tx, s.ctx, g, [u.id]);
  const relationship = rel.get(u.id)!;
  const isSelf = u.id === g.id;
  let canMessage = !isSelf && !relationship.blocking && !relationship.blockedBy && !u.suspended;
  if (canMessage && u.dmPolicy === "FOLLOWING" && !g.followers.has(u.id)) canMessage = false;
  return {
    ...toUserDTO(u),
    bio: access === "suspended" ? "" : u.bio,
    location: access === "suspended" ? "" : u.location,
    website: access === "suspended" ? "" : u.website,
    bannerUrl: access === "suspended" ? null : mediaUrl(u.bannerMediaId),
    avatarMediaId: u.avatarMediaId,
    bannerMediaId: u.bannerMediaId,
    createdAt: u.createdAt.toISOString(),
    followersCount,
    followingCount,
    postsCount,
    likesCount,
    mediaCount,
    listedCount,
    pinnedPostId: canView ? u.pinnedPostId : null,
    isSelf,
    suspended: u.suspended,
    canViewContent: canView,
    relationship,
    dmPolicy: u.dmPolicy,
    canMessage,
  };
}

const blockBetween = (ws: string, a: string, b: string) =>
  and(eq(t.block.workspaceId, ws), or(and(eq(t.block.blockerId, a), eq(t.block.blockedId, b)), and(eq(t.block.blockerId, b), eq(t.block.blockedId, a))));

export async function follow(s: Scope, handle: string) {
  await s.limit(`follow:${s.ctx.actor.id}`, 200, 3600);
  const ws = s.ctx.workspace.id;
  const me = s.ctx.actor.id;
  const target = await findByHandle(s, handle);
  if (target.id === me) throw invalid("You can’t follow yourself.");
  if (target.suspended) throw forbidden("This account is suspended.");
  const [block] = await s.tx.select({ blockerId: t.block.blockerId }).from(t.block).where(blockBetween(ws, me, target.id)).limit(1);
  if (block) throw new ApiError("BLOCKED", block.blockerId === me ? "Unblock this account to follow it." : "You can’t follow this account.");
  if (target.isProtected) {
    const [already] = await s.tx.select({ x: t.follow.followerId }).from(t.follow).where(and(eq(t.follow.followerId, me), eq(t.follow.followeeId, target.id))).limit(1);
    if (!already) {
      await s.tx.insert(t.followRequest).values({ id: rid(), workspaceId: ws, requesterId: me, targetId: target.id }).onConflictDoNothing();
      await notify(s.tx, ws, { recipientId: target.id, actorId: me, type: "FOLLOW_REQUEST", dedupeKey: dedupeKeys.followRequest(me, target.id) });
      return getProfile(s, handle);
    }
  } else {
    await s.tx.insert(t.follow).values({ workspaceId: ws, followerId: me, followeeId: target.id }).onConflictDoNothing();
    await notify(s.tx, ws, { recipientId: target.id, actorId: me, type: "FOLLOW", dedupeKey: dedupeKeys.follow(me, target.id) });
  }
  return getProfile(s, handle);
}

export async function unfollow(s: Scope, handle: string) {
  const ws = s.ctx.workspace.id;
  const me = s.ctx.actor.id;
  const target = await findByHandle(s, handle);
  await s.tx.delete(t.follow).where(and(eq(t.follow.workspaceId, ws), eq(t.follow.followerId, me), eq(t.follow.followeeId, target.id)));
  // Cancels a pending request too.
  await s.tx.delete(t.followRequest).where(and(eq(t.followRequest.workspaceId, ws), eq(t.followRequest.requesterId, me), eq(t.followRequest.targetId, target.id)));
  await retractNotification(s.tx, ws, dedupeKeys.followRequest(me, target.id));
  return getProfile(s, handle);
}

export async function setProfileNotify(s: Scope, handle: string, on: boolean) {
  const target = await findByHandle(s, handle);
  const r = await s.tx
    .update(t.follow)
    .set({ notify: on })
    .where(and(eq(t.follow.workspaceId, s.ctx.workspace.id), eq(t.follow.followerId, s.ctx.actor.id), eq(t.follow.followeeId, target.id)));
  if (!r.rowCount) throw invalid("Follow this account to get alerts for its posts.");
  return getProfile(s, handle);
}

const withBio = { columns: { ...userColumns, bio: true }, with: userWith } as const;

export async function listFollowRequests(s: Scope) {
  const ws = s.ctx.workspace.id;
  const g = await loadViewerGraph(s.tx, s.ctx);
  const incoming = await s.tx.query.followRequest.findMany({
    where: and(eq(t.followRequest.workspaceId, ws), eq(t.followRequest.targetId, s.ctx.actor.id)),
    orderBy: [desc(t.followRequest.createdAt)],
    with: { requester: withBio },
  });
  const outgoing = await s.tx.query.followRequest.findMany({
    where: and(eq(t.followRequest.workspaceId, ws), eq(t.followRequest.requesterId, s.ctx.actor.id)),
    orderBy: [desc(t.followRequest.createdAt)],
    with: { target: withBio },
  });
  const rel = await relationshipsFor(s.tx, s.ctx, g, [...incoming.map((r) => r.requesterId), ...outgoing.map((r) => r.targetId)]);
  return {
    incoming: incoming.map((r) => ({ id: r.id, createdAt: r.createdAt.toISOString(), user: toUserDTO(r.requester), bio: r.requester.bio, relationship: rel.get(r.requesterId)!, isSelf: false })),
    outgoing: outgoing.map((r) => ({ id: r.id, createdAt: r.createdAt.toISOString(), user: toUserDTO(r.target), bio: r.target.bio, relationship: rel.get(r.targetId)!, isSelf: false })),
  };
}

export async function respondToFollowRequest(s: Scope, handle: string, accept: boolean) {
  const ws = s.ctx.workspace.id;
  const me = s.ctx.actor.id;
  const requester = await findByHandle(s, handle);
  const [req] = await s.tx.select().from(t.followRequest).where(and(eq(t.followRequest.requesterId, requester.id), eq(t.followRequest.targetId, me))).limit(1);
  if (!req || req.workspaceId !== ws) throw notFound("That follow request");
  // The follow first: the database lets me add a follower only while their request exists.
  if (accept) await s.tx.insert(t.follow).values({ workspaceId: ws, followerId: requester.id, followeeId: me }).onConflictDoNothing();
  await s.tx.delete(t.followRequest).where(eq(t.followRequest.id, req.id));
  // The request notification is mine (I'm its recipient), so I can delete it directly.
  await s.tx.delete(t.notification).where(and(eq(t.notification.workspaceId, ws), eq(t.notification.dedupeKey, dedupeKeys.followRequest(requester.id, me))));
  if (accept) await notify(s.tx, ws, { recipientId: requester.id, actorId: me, type: "FOLLOW_ACCEPTED", dedupeKey: dedupeKeys.followAccepted(me, requester.id) });
  return { accepted: accept };
}

export async function setBlock(s: Scope, handle: string, on: boolean) {
  const ws = s.ctx.workspace.id;
  const me = s.ctx.actor.id;
  const target = await findByHandle(s, handle);
  if (target.id === me) throw invalid("You can’t block yourself.");
  if (on) {
    await s.tx.insert(t.block).values({ workspaceId: ws, blockerId: me, blockedId: target.id }).onConflictDoNothing();
    // Blocking removes follows and pending requests in both directions, and the blocked person
    // from the blocker's lists.
    await s.tx
      .delete(t.follow)
      .where(and(eq(t.follow.workspaceId, ws), or(and(eq(t.follow.followerId, me), eq(t.follow.followeeId, target.id)), and(eq(t.follow.followerId, target.id), eq(t.follow.followeeId, me)))));
    await s.tx
      .delete(t.followRequest)
      .where(
        and(
          eq(t.followRequest.workspaceId, ws),
          or(and(eq(t.followRequest.requesterId, me), eq(t.followRequest.targetId, target.id)), and(eq(t.followRequest.requesterId, target.id), eq(t.followRequest.targetId, me))),
        ),
      );
    const myLists = sql`(SELECT l.id FROM ${t.list} l WHERE l."ownerId" = ${me})`;
    await s.tx.delete(t.listMember).where(and(eq(t.listMember.workspaceId, ws), eq(t.listMember.userId, target.id), sql`${t.listMember.listId} IN ${myLists}`));
    await s.tx.delete(t.listSubscription).where(and(eq(t.listSubscription.workspaceId, ws), eq(t.listSubscription.userId, target.id), sql`${t.listSubscription.listId} IN ${myLists}`));
  } else {
    await s.tx.delete(t.block).where(and(eq(t.block.workspaceId, ws), eq(t.block.blockerId, me), eq(t.block.blockedId, target.id)));
  }
  return getProfile(s, handle);
}

export async function setMute(s: Scope, handle: string, on: boolean) {
  const ws = s.ctx.workspace.id;
  const target = await findByHandle(s, handle);
  if (target.id === s.ctx.actor.id) throw invalid("You can’t mute yourself.");
  if (on) await s.tx.insert(t.mute).values({ workspaceId: ws, muterId: s.ctx.actor.id, mutedId: target.id }).onConflictDoNothing();
  else await s.tx.delete(t.mute).where(and(eq(t.mute.workspaceId, ws), eq(t.mute.muterId, s.ctx.actor.id), eq(t.mute.mutedId, target.id)));
  return getProfile(s, handle);
}

async function userItems(s: Scope, g: ViewerGraph, users: (UserRow & { bio: string })[]): Promise<UserListItem[]> {
  const visible = users.filter((u) => !u.suspended && !g.blockedBy.has(u.id));
  const rel = await relationshipsFor(s.tx, s.ctx, g, visible.map((u) => u.id));
  return visible.map((u) => ({ user: toUserDTO(u), bio: u.bio, relationship: rel.get(u.id)!, isSelf: u.id === g.id }));
}

/** Matches a search term against a user's handle or name (Prisma's contains / insensitive). */
const userMatches = (alias: "u", q: string): SQL =>
  sql`(${sql.raw(`${alias}."handleLower"`)} LIKE ${`%${likeEscape(q)}%`} OR ${sql.raw(`${alias}."displayName"`)} ILIKE ${`%${likeEscape(q)}%`})`;

export async function connections(s: Scope, handle: string, kind: "followers" | "following", opts: { cursor?: string | null; q?: string }) {
  const ws = s.ctx.workspace.id;
  const g = await loadViewerGraph(s.tx, s.ctx);
  const u = await findByHandle(s, handle);
  if (!canViewProfileContent(g, u)) throw new ApiError(u.isProtected ? "PROTECTED" : "FORBIDDEN", "This list isn’t available.");
  const offset = opts.cursor ? parseInt(opts.cursor, 10) || 0 : 0;
  const PAGE = 30;
  const q = opts.q?.trim().toLowerCase();
  const other = kind === "followers" ? t.follow.followerId : t.follow.followeeId;
  const filter = q ? sql`EXISTS (SELECT 1 FROM ${t.user} u WHERE u.id = ${other} AND ${userMatches("u", q)})` : undefined;
  const rows =
    kind === "followers"
      ? (
          await s.tx.query.follow.findMany({
            where: and(eq(t.follow.workspaceId, ws), eq(t.follow.followeeId, u.id), filter),
            orderBy: [desc(t.follow.createdAt)],
            offset,
            limit: PAGE + 1,
            with: { follower: withBio },
          })
        ).map((r) => r.follower)
      : (
          await s.tx.query.follow.findMany({
            where: and(eq(t.follow.workspaceId, ws), eq(t.follow.followerId, u.id), filter),
            orderBy: [desc(t.follow.createdAt)],
            offset,
            limit: PAGE + 1,
            with: { followee: withBio },
          })
        ).map((r) => r.followee);
  return { items: await userItems(s, g, rows.slice(0, PAGE)), nextCursor: rows.length > PAGE ? String(offset + PAGE) : null };
}

/**
 * Suggestions ("Who to follow"): accounts followed by people you follow, ranked by how many of
 * them follow it, then those with a bio; excludes you, accounts you follow or requested, blocked
 * either way, muted and suspended.
 */
export async function suggestions(s: Scope, limit = 3) {
  const ws = s.ctx.workspace.id;
  const g = await loadViewerGraph(s.tx, s.ctx);
  const exclude = new Set([g.id, ...g.following, ...g.requested, ...g.blocking, ...g.blockedBy, ...g.muting]);
  const fof = g.following.size
    ? await s.tx
        .select({ id: t.follow.followeeId, n: count() })
        .from(t.follow)
        .where(and(eq(t.follow.workspaceId, ws), inArray(t.follow.followerId, [...g.following])))
        .groupBy(t.follow.followeeId)
    : [];
  const score = new Map<string, number>();
  for (const r of fof) if (!exclude.has(r.id)) score.set(r.id, Number(r.n) * 10);
  const others = await s.tx.query.user.findMany({
    where: and(eq(t.user.workspaceId, ws), eq(t.user.suspended, false), sql`${t.user.id} NOT IN (${sql.join([...exclude].map((x) => sql`${x}`), sql`, `)})`),
    ...withBio,
  });
  for (const u of others) if (!score.has(u.id)) score.set(u.id, u.bio ? 1 : 0);
  const ranked = others.filter((u) => u.avatarMediaId).sort((a, b) => (score.get(b.id) ?? 0) - (score.get(a.id) ?? 0) || a.handle.localeCompare(b.handle));
  return userItems(s, g, ranked.slice(0, limit));
}

export async function blockedAccounts(s: Scope) {
  const g = await loadViewerGraph(s.tx, s.ctx);
  const rows = await s.tx.query.block.findMany({
    where: and(eq(t.block.workspaceId, s.ctx.workspace.id), eq(t.block.blockerId, s.ctx.actor.id)),
    orderBy: [desc(t.block.createdAt)],
    with: { blocked: withBio },
  });
  const rel = await relationshipsFor(s.tx, s.ctx, g, rows.map((r) => r.blockedId));
  return rows.map((r) => ({ user: toUserDTO(r.blocked), bio: r.blocked.bio, relationship: rel.get(r.blockedId)!, isSelf: false }));
}

export async function mutedAccounts(s: Scope) {
  const g = await loadViewerGraph(s.tx, s.ctx);
  const rows = await s.tx.query.mute.findMany({
    where: and(eq(t.mute.workspaceId, s.ctx.workspace.id), eq(t.mute.muterId, s.ctx.actor.id)),
    orderBy: [desc(t.mute.createdAt)],
    with: { muted: withBio },
  });
  const rel = await relationshipsFor(s.tx, s.ctx, g, rows.map((r) => r.mutedId));
  return rows.map((r) => ({ user: toUserDTO(r.muted), bio: r.muted.bio, relationship: rel.get(r.mutedId)!, isSelf: false }));
}

export async function updateProfile(
  s: Scope,
  data: { displayName: string; bio: string; location: string; website: string; avatarMediaId: string | null; bannerMediaId: string | null },
) {
  await s.limit(`profile:${s.ctx.actor.id}`, 30, 600);
  const ws = s.ctx.workspace.id;
  for (const mid of [data.avatarMediaId, data.bannerMediaId]) {
    if (!mid) continue;
    const [m] = await s.tx.select().from(t.mediaAsset).where(and(eq(t.mediaAsset.workspaceId, ws), eq(t.mediaAsset.id, mid))).limit(1);
    if (!m || m.ownerId !== s.ctx.actor.id || m.kind !== "IMAGE" || m.status !== "READY") throw invalid("That image isn’t available. Upload it again.");
    if (m.scope !== "PROFILE") throw invalid("That image can’t be used as a profile image.");
  }
  await s.tx
    .update(t.user)
    .set({ displayName: data.displayName, bio: data.bio, location: data.location, website: data.website, avatarMediaId: data.avatarMediaId, bannerMediaId: data.bannerMediaId })
    .where(eq(t.user.id, s.ctx.actor.id));
  return getProfile(s, s.ctx.actor.handle);
}

export async function updateAccount(s: Scope, data: { isProtected?: boolean; dmPolicy?: "EVERYONE" | "FOLLOWING"; handle?: string }) {
  const ws = s.ctx.workspace.id;
  const me = s.ctx.actor.id;
  const patch: { isProtected?: boolean; dmPolicy?: "EVERYONE" | "FOLLOWING"; handle?: string; handleLower?: string } = {};
  if (data.isProtected !== undefined) patch.isProtected = data.isProtected;
  if (data.dmPolicy) patch.dmPolicy = data.dmPolicy;
  if (data.handle !== undefined && data.handle !== s.ctx.actor.handle) {
    const err = validateHandle(data.handle);
    if (err) throw invalid(err);
    const [taken] = await s.tx.select({ id: t.user.id }).from(t.user).where(and(eq(t.user.workspaceId, ws), eq(t.user.handleLower, data.handle.toLowerCase()))).limit(1);
    if (taken && taken.id !== me) throw new ApiError("CONFLICT", "That username has been taken. Please choose another.");
    patch.handle = data.handle;
    patch.handleLower = data.handle.toLowerCase();
  }
  if (Object.keys(patch).length) await s.tx.update(t.user).set(patch).where(eq(t.user.id, me));
  // Unprotecting approves all pending follow requests (legacy behaviour).
  if (data.isProtected === false) {
    const pending = await s.tx.select().from(t.followRequest).where(and(eq(t.followRequest.workspaceId, ws), eq(t.followRequest.targetId, me)));
    if (pending.length) {
      await s.tx.insert(t.follow).values(pending.map((p) => ({ workspaceId: ws, followerId: p.requesterId, followeeId: me }))).onConflictDoNothing();
      await s.tx.delete(t.followRequest).where(and(eq(t.followRequest.workspaceId, ws), eq(t.followRequest.targetId, me)));
    }
  }
  const [u] = await s.tx.select().from(t.user).where(eq(t.user.id, me)).limit(1);
  return { handle: u!.handle, isProtected: u!.isProtected, dmPolicy: u!.dmPolicy };
}

export async function mentionSuggestions(s: Scope, q: string) {
  const ws = s.ctx.workspace.id;
  const g = await loadViewerGraph(s.tx, s.ctx);
  const term = q.replace(/^@/, "").toLowerCase();
  const users = await s.tx.query.user.findMany({
    where: and(
      eq(t.user.workspaceId, ws),
      eq(t.user.suspended, false),
      or(sql`${t.user.handleLower} LIKE ${`${likeEscape(term)}%`}`, ilike(t.user.displayName, `%${likeEscape(term)}%`)),
    ),
    ...withBio,
    // The old API took any 20 matches (no order); the first 20 by username are at least stable.
    orderBy: [asc(t.user.handleLower)],
    limit: 20,
  });
  return users
    .filter((u) => !g.blockedBy.has(u.id) && !g.blocking.has(u.id))
    .sort((a, b) => Number(g.following.has(b.id)) - Number(g.following.has(a.id)) || a.handle.localeCompare(b.handle))
    .slice(0, 6)
    .map(toUserDTO);
}

