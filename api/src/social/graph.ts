/**
 * The viewer's social graph, user cards and relationships. Ported from
 * web/src/server/services/graph.ts; same results, Drizzle instead of Prisma.
 */
import { and, eq, gt, inArray, isNull, or } from "drizzle-orm";
import * as t from "../db/schema";
import type { Tx } from "../db/tx";
import type { Ctx } from "../auth/access";
import type { RelationshipDTO, UserDTO } from "@ischoolie/shared/types";
import type { ViewerGraph } from "./policy";

/** Loads the viewer's social graph once per request. */
export async function loadViewerGraph(db: Tx, ctx: Ctx): Promise<ViewerGraph> {
  const ws = ctx.workspace.id;
  const me = ctx.actor.id;
  const now = new Date();
  const [following, followers, blocking, blockedBy, muting, requested, words, topics] = await Promise.all([
    db.select({ id: t.follow.followeeId }).from(t.follow).where(and(eq(t.follow.workspaceId, ws), eq(t.follow.followerId, me))),
    db.select({ id: t.follow.followerId }).from(t.follow).where(and(eq(t.follow.workspaceId, ws), eq(t.follow.followeeId, me))),
    db.select({ id: t.block.blockedId }).from(t.block).where(and(eq(t.block.workspaceId, ws), eq(t.block.blockerId, me))),
    db.select({ id: t.block.blockerId }).from(t.block).where(and(eq(t.block.workspaceId, ws), eq(t.block.blockedId, me))),
    db.select({ id: t.mute.mutedId }).from(t.mute).where(and(eq(t.mute.workspaceId, ws), eq(t.mute.muterId, me))),
    db.select({ id: t.followRequest.targetId }).from(t.followRequest).where(and(eq(t.followRequest.workspaceId, ws), eq(t.followRequest.requesterId, me))),
    db
      .select({ phraseLower: t.mutedWord.phraseLower, inHome: t.mutedWord.inHome, inNotifications: t.mutedWord.inNotifications })
      .from(t.mutedWord)
      .where(and(eq(t.mutedWord.workspaceId, ws), eq(t.mutedWord.userId, me), or(isNull(t.mutedWord.expiresAt), gt(t.mutedWord.expiresAt, now)))),
    db.select({ id: t.topicFollow.topicId }).from(t.topicFollow).where(and(eq(t.topicFollow.workspaceId, ws), eq(t.topicFollow.userId, me))),
  ]);
  const ids = (rows: { id: string }[]) => new Set(rows.map((r) => r.id));
  return {
    id: me,
    following: ids(following),
    followers: ids(followers),
    blocking: ids(blocking),
    blockedBy: ids(blockedBy),
    muting: ids(muting),
    requested: ids(requested),
    mutedWords: words,
    topicIds: ids(topics),
  };
}

/** The columns of a user card (the old `userSelect`), for db.query … { columns, with }. */
export const userColumns = {
  id: true,
  handle: true,
  displayName: true,
  avatarMediaId: true,
  isProtected: true,
  demoTeamBadge: true,
  suspended: true,
} as const;
export const userWith = { officialInstitution: { columns: { slug: true, name: true, status: true } } } as const;
/** { columns, with } for a user card. */
export const userCard = { columns: userColumns, with: userWith } as const;

export type UserRow = {
  id: string;
  handle: string;
  displayName: string;
  avatarMediaId: string | null;
  isProtected: boolean;
  demoTeamBadge: boolean;
  suspended: boolean;
  officialInstitution: { slug: string; name: string; status: string } | null;
};

/** User cards by id, in one query (the old `findMany({ select: userSelect })`). */
export async function userRows(db: Tx, ws: string, ids: string[]): Promise<UserRow[]> {
  if (!ids.length) return [];
  return db.query.user.findMany({ where: and(eq(t.user.workspaceId, ws), inArray(t.user.id, ids)), ...userCard });
}

export function mediaUrl(id: string | null | undefined, variant?: "thumb"): string | null {
  if (!id) return null;
  return `/v1/media/${id}${variant ? `?v=${variant}` : ""}`;
}

export function toUserDTO(u: UserRow): UserDTO {
  return {
    id: u.id,
    handle: u.handle,
    displayName: u.displayName,
    avatarUrl: mediaUrl(u.avatarMediaId),
    isProtected: u.isProtected,
    demoTeamBadge: u.demoTeamBadge,
    // Read from the current status, so a suspended or revoked institution loses its badge at once.
    institution: u.officialInstitution?.status === "VERIFIED" ? { slug: u.officialInstitution.slug, name: u.officialInstitution.name } : null,
  };
}

export async function relationshipsFor(db: Tx, ctx: Ctx, g: ViewerGraph, ids: string[]): Promise<Map<string, RelationshipDTO>> {
  const out = new Map<string, RelationshipDTO>();
  if (!ids.length) return out;
  const ws = ctx.workspace.id;
  const [notifyRows, incoming] = await Promise.all([
    db
      .select({ id: t.follow.followeeId })
      .from(t.follow)
      .where(and(eq(t.follow.workspaceId, ws), eq(t.follow.followerId, g.id), inArray(t.follow.followeeId, ids), eq(t.follow.notify, true))),
    db
      .select({ id: t.followRequest.requesterId })
      .from(t.followRequest)
      .where(and(eq(t.followRequest.workspaceId, ws), eq(t.followRequest.targetId, g.id), inArray(t.followRequest.requesterId, ids))),
  ]);
  const notify = new Set(notifyRows.map((r) => r.id));
  const inc = new Set(incoming.map((r) => r.id));
  for (const id of ids) {
    out.set(id, {
      following: g.following.has(id),
      followedBy: g.followers.has(id),
      requested: g.requested.has(id),
      incomingRequest: inc.has(id),
      blocking: g.blocking.has(id),
      blockedBy: g.blockedBy.has(id),
      muting: g.muting.has(id),
      notify: notify.has(id),
    });
  }
  return out;
}
