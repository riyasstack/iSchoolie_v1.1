/**
 * In-app notifications. Ported from web/src/server/services/notifications.ts: respects the
 * recipient's per-type preference when created, never notifies across a block, and is idempotent
 * via the dedupe key. Lists group likes/reposts by post and follows by day.
 */
import { and, desc, eq, inArray, isNull, lt, lte, or, sql } from "drizzle-orm";
import * as t from "../db/schema";
import type { Tx } from "../db/tx";
import type { NotificationGroupDTO, NotificationKind } from "@ischoolie/shared/types";
import { filteredFromNotifications, type ViewerGraph } from "./policy";
import { loadViewerGraph, toUserDTO, userCard } from "./graph";
import { serializePosts } from "./serialize";
import { publish } from "./realtime";
import type { Scope } from "./scope";

/** Dedupe keys: one notification per (event, actor, target), so retries never duplicate. */
export const dedupeKeys = {
  like: (actor: string, post: string) => `like:${actor}:${post}`,
  repost: (actor: string, post: string) => `repost:${actor}:${post}`,
  reply: (post: string, recipient: string) => `reply:${post}:${recipient}`,
  mention: (post: string, recipient: string) => `mention:${post}:${recipient}`,
  quote: (post: string) => `quote:${post}`,
  follow: (actor: string, recipient: string) => `follow:${actor}:${recipient}`,
  followRequest: (actor: string, recipient: string) => `freq:${actor}:${recipient}`,
  followAccepted: (actor: string, recipient: string) => `facc:${actor}:${recipient}`,
  subscribed: (post: string, recipient: string) => `sub:${post}:${recipient}`,
};

type PrefKey = "notifyLikes" | "notifyReposts" | "notifyReplies" | "notifyMentions" | "notifyFollows" | "notifyQuotes";
const PREF_FOR: Partial<Record<NotificationKind, PrefKey>> = {
  LIKE: "notifyLikes",
  REPOST: "notifyReposts",
  REPLY: "notifyReplies",
  MENTION: "notifyMentions",
  FOLLOW: "notifyFollows",
  QUOTE: "notifyQuotes",
};

/** Records an in-app notification for someone else (see the policy notes above). */
export async function notify(
  db: Tx,
  ws: string,
  n: { recipientId: string; actorId: string; type: NotificationKind; postId?: string | null; dedupeKey: string },
) {
  if (n.recipientId === n.actorId) return;
  const [prefs] = await db.select().from(t.preferences).where(eq(t.preferences.userId, n.recipientId)).limit(1);
  const [block] = await db
    .select({ blockerId: t.block.blockerId })
    .from(t.block)
    .where(
      and(
        eq(t.block.workspaceId, ws),
        or(and(eq(t.block.blockerId, n.recipientId), eq(t.block.blockedId, n.actorId)), and(eq(t.block.blockerId, n.actorId), eq(t.block.blockedId, n.recipientId))),
      ),
    )
    .limit(1);
  if (block) return;
  const pref = PREF_FOR[n.type];
  if (pref && prefs && prefs[pref] === false) return;
  // No RETURNING: the row is the recipient's, so the person acting can create it but not read it back.
  const created = await db
    .insert(t.notification)
    .values({ id: newNotificationId(), workspaceId: ws, recipientId: n.recipientId, actorId: n.actorId, type: n.type, postId: n.postId ?? null, dedupeKey: n.dedupeKey })
    .onConflictDoNothing();
  // Only announce genuinely new events (retries hit the dedupe key and create nothing).
  if (created.rowCount) await publish({ type: "notification", ws, users: [n.recipientId] });
}

const newNotificationId = () => crypto.randomUUID().replace(/-/g, "");

/**
 * Takes back a notification this person's action caused (an unlike, an unfollow). The row is the
 * recipient's, so a database function does it: only notifications whose actor is the person asking.
 */
export async function retractNotification(db: Tx, _ws: string, dedupeKey: string) {
  await db.execute(sql`SELECT rls.retract_notification(${dedupeKey})`);
}

const GROUPABLE = new Set<NotificationKind>(["LIKE", "REPOST", "FOLLOW"]);

async function visibleRows(s: Scope, g: ViewerGraph, where: { mentions?: boolean; before?: Date; take: number; unreadOnly?: boolean }) {
  const ws = s.ctx.workspace.id;
  const [prefs] = await s.tx.select().from(t.preferences).where(eq(t.preferences.userId, s.ctx.actor.id)).limit(1);
  const rows = await s.tx.query.notification.findMany({
    where: and(
      eq(t.notification.workspaceId, ws),
      eq(t.notification.recipientId, s.ctx.actor.id),
      where.mentions ? inArray(t.notification.type, ["MENTION", "REPLY"]) : undefined,
      where.before ? lt(t.notification.createdAt, where.before) : undefined,
      where.unreadOnly ? isNull(t.notification.readAt) : undefined,
    ),
    orderBy: [desc(t.notification.createdAt), desc(t.notification.id)],
    limit: where.take,
    with: {
      actor: userCard,
      post: { columns: { textLower: true, deletedAt: true, authorId: true } },
    },
  });
  return {
    fetched: rows.length,
    last: rows.at(-1)?.createdAt ?? null,
    rows: rows.filter((r) => {
      // Access and safeguarding notices aren't social: mutes, blocks and filters don't hide them.
      if (r.type === "INSTITUTION") return true;
      if (r.actor.suspended) return false;
      if (filteredFromNotifications(g, r.actorId, r.post?.textLower ?? null)) return false;
      if (prefs?.filterNotFollowing && !g.following.has(r.actorId)) return false;
      if (prefs?.filterNoAvatar && !r.actor.avatarMediaId) return false;
      return true;
    }),
  };
}

export async function listNotifications(s: Scope, opts: { tab: "all" | "mentions"; cursor?: string | null }) {
  const g = await loadViewerGraph(s.tx, s.ctx);
  const before = opts.cursor ? new Date(opts.cursor) : undefined;
  const PAGE = 60;
  const { rows, fetched, last } = await visibleRows(s, g, { mentions: opts.tab === "mentions", before, take: PAGE });
  const groups: NotificationGroupDTO[] = [];
  const index = new Map<string, NotificationGroupDTO>();
  for (const r of rows) {
    const day = r.createdAt.toISOString().slice(0, 10);
    const gk = GROUPABLE.has(r.type) ? `${r.type}:${r.postId ?? day}` : `${r.type}:${r.id}`;
    let grp = index.get(gk);
    if (!grp) {
      grp = {
        key: gk,
        type: r.type,
        actors: [],
        actorCount: 0,
        postId: r.postId,
        post: null,
        createdAt: r.createdAt.toISOString(),
        unread: false,
        ids: [],
        notice: r.type === "INSTITUTION" ? { text: r.text ?? "", href: r.href ?? "/workspace" } : null,
      };
      index.set(gk, grp);
      groups.push(grp);
    }
    grp.ids.push(r.id);
    if (!r.readAt) grp.unread = true;
    // Institution notices come from the institution or iSchoolie, not from whoever clicked.
    if (r.type !== "INSTITUTION" && !grp.actors.some((a) => a.id === r.actorId)) {
      grp.actorCount++;
      if (grp.actors.length < 8) grp.actors.push(toUserDTO(r.actor));
    }
  }
  const postIds = groups.map((x) => x.postId).filter((x): x is string => !!x);
  const posts = await serializePosts(s.tx, s.ctx, g, postIds);
  for (const grp of groups) if (grp.postId) grp.post = posts.get(grp.postId) ?? { id: grp.postId, unavailable: "not_found" };
  return { items: groups, nextCursor: fetched === PAGE && last ? last.toISOString() : null };
}

export async function unreadNotificationCount(s: Scope, g?: ViewerGraph) {
  const graph = g ?? (await loadViewerGraph(s.tx, s.ctx));
  const { rows } = await visibleRows(s, graph, { take: 100, unreadOnly: true });
  return rows.length;
}

export async function markNotificationsRead(s: Scope, upTo?: string) {
  await s.tx
    .update(t.notification)
    .set({ readAt: new Date() })
    .where(
      and(
        eq(t.notification.workspaceId, s.ctx.workspace.id),
        eq(t.notification.recipientId, s.ctx.actor.id),
        isNull(t.notification.readAt),
        upTo ? lte(t.notification.createdAt, new Date(upTo)) : undefined,
      ),
    );
}
