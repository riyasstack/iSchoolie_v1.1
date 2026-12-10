/**
 * Direct messages. Ported from web/src/server/services/messages.ts; same rules:
 *
 * Acceptance: a new conversation lands in the recipient's inbox if they follow the sender;
 * otherwise it becomes a message request if they accept messages from everyone; if they only
 * accept messages from people they follow, sending is refused. Blocks prevent messaging in both
 * directions. Groups: any active member may add people and rename the group; only admins (the
 * creator) may remove members. Leaving is permanent for that conversation. Deleting a message
 * removes it for the current viewer only. Read receipts show only when both people allow them.
 */
import { randomUUID } from "node:crypto";
import { and, asc, count, desc, eq, gt, ilike, inArray, isNull, lt, ne, or, sql, type SQL } from "drizzle-orm";
import * as t from "../db/schema";
import type { Tx } from "../db/tx";
import { ApiError, forbidden, invalid, notFound } from "../common/api-error";
import type { ConversationDTO, MessageDTO } from "@ischoolie/shared/types";
import { loadViewerGraph, toUserDTO, userCard, userColumns, userWith } from "./graph";
import { inIds, mediaColumns, serializePosts, toMediaDTO } from "./serialize";
import { publish } from "./realtime";
import type { Scope } from "./scope";

const rid = () => randomUUID().replace(/-/g, "");
const notIn = (col: typeof t.message.id, ids: string[]) => (ids.length ? sql`${col} NOT IN (${sql.join(ids.map((i) => sql`${i}`), sql`, `)})` : undefined);

/** Tells the other active participants (ids only) that something changed. */
async function announce(s: Scope, conversationId: string, type: "message" | "conversation" | "read", includeSelf = false) {
  const parts = await s.tx.select({ userId: t.participant.userId }).from(t.participant).where(and(eq(t.participant.conversationId, conversationId), isNull(t.participant.leftAt)));
  const users = parts.map((p) => p.userId).filter((u) => includeSelf || u !== s.ctx.actor.id);
  await publish({ type, ws: s.ctx.workspace.id, users, conversationId });
}

/** "…is typing": tells the other active members, nothing is stored. */
export async function typing(s: Scope, conversationId: string) {
  await s.limit(`typing:${s.ctx.actor.id}`, 60, 60);
  const parts = await s.tx.select({ userId: t.participant.userId }).from(t.participant).where(and(eq(t.participant.conversationId, conversationId), isNull(t.participant.leftAt)));
  if (!parts.some((p) => p.userId === s.ctx.actor.id)) throw notFound("Conversation");
  const users = parts.map((p) => p.userId).filter((u) => u !== s.ctx.actor.id);
  await publish({ type: "typing", ws: s.ctx.workspace.id, users, conversationId, from: s.ctx.actor.id });
  return { ok: true };
}

async function membership(s: Scope, conversationId: string) {
  const p = await s.tx.query.participant.findFirst({
    where: and(eq(t.participant.conversationId, conversationId), eq(t.participant.userId, s.ctx.actor.id)),
    with: { conversation: true },
  });
  if (!p || p.workspaceId !== s.ctx.workspace.id || p.leftAt) throw notFound("That conversation");
  return p;
}

/** Messages before this instant are not shown to the participant (removed history, or before joining a group). */
function lowerBound(p: { hiddenBefore: Date | null; joinedAt: Date }, kind: "DIRECT" | "GROUP"): Date {
  const hidden = p.hiddenBefore ?? new Date(0);
  const joined = kind === "GROUP" ? new Date(p.joinedAt.getTime() - 1) : new Date(0);
  return hidden > joined ? hidden : joined;
}

async function sendRestriction(s: Scope, convId: string, kind: "DIRECT" | "GROUP"): Promise<string | null> {
  if (kind === "GROUP") return null;
  const others = await s.tx.query.participant.findMany({
    where: and(eq(t.participant.conversationId, convId), ne(t.participant.userId, s.ctx.actor.id)),
    with: { user: true },
  });
  const other = others[0];
  if (!other) return null;
  const me = s.ctx.actor.id;
  const [block] = await s.tx
    .select({ blockerId: t.block.blockerId })
    .from(t.block)
    .where(
      and(
        eq(t.block.workspaceId, s.ctx.workspace.id),
        or(and(eq(t.block.blockerId, me), eq(t.block.blockedId, other.userId)), and(eq(t.block.blockerId, other.userId), eq(t.block.blockedId, me))),
      ),
    )
    .limit(1);
  if (block) return block.blockerId === me ? "You blocked this account. Unblock to send messages." : "You can’t send messages to this account.";
  if (other.user.suspended) return "This account is suspended.";
  if (other.leftAt) return "This person deleted the conversation.";
  return null;
}

export async function listConversations(s: Scope, box: "inbox" | "requests"): Promise<ConversationDTO[]> {
  const ws = s.ctx.workspace.id;
  const mine = await s.tx
    .select({ conversationId: t.participant.conversationId, hiddenBefore: t.participant.hiddenBefore, lastMessageAt: t.conversation.lastMessageAt })
    .from(t.participant)
    .innerJoin(t.conversation, eq(t.conversation.id, t.participant.conversationId))
    .where(and(eq(t.participant.workspaceId, ws), eq(t.participant.userId, s.ctx.actor.id), isNull(t.participant.leftAt), eq(t.participant.status, box === "inbox" ? "ACCEPTED" : "REQUEST")))
    .orderBy(desc(t.conversation.lastMessageAt))
    .limit(100);
  const visible = mine.filter((p) => !p.hiddenBefore || p.lastMessageAt > p.hiddenBefore);
  const out: ConversationDTO[] = [];
  for (const p of visible) out.push(await conversationDTO(s, p.conversationId));
  return out;
}

/** Ids of messages in a conversation that this person deleted for themself. */
async function hiddenIn(s: Scope, conversationId: string): Promise<string[]> {
  const rows = await s.tx
    .select({ messageId: t.messageHidden.messageId })
    .from(t.messageHidden)
    .innerJoin(t.message, eq(t.message.id, t.messageHidden.messageId))
    .where(and(eq(t.messageHidden.workspaceId, s.ctx.workspace.id), eq(t.messageHidden.userId, s.ctx.actor.id), eq(t.message.conversationId, conversationId)));
  return rows.map((r) => r.messageId);
}

export async function conversationDTO(s: Scope, conversationId: string): Promise<ConversationDTO> {
  const ws = s.ctx.workspace.id;
  const me = await membership(s, conversationId);
  const conv = me.conversation;
  // The old API listed people in storage order; the admin first, then by joining, is the same in practice and stable.
  const parts = await s.tx.query.participant.findMany({
    where: eq(t.participant.conversationId, conversationId),
    with: { user: userCard },
    orderBy: [sql`${t.participant.role} = 'ADMIN' DESC`, asc(t.participant.joinedAt), asc(t.participant.userId)],
  });
  const hiddenIds = await hiddenIn(s, conversationId);
  const lower = lowerBound(me, conv.kind);
  const last = await s.tx.query.message.findFirst({
    where: and(eq(t.message.workspaceId, ws), eq(t.message.conversationId, conversationId), notIn(t.message.id, hiddenIds), gt(t.message.createdAt, lower)),
    orderBy: [desc(t.message.createdAt)],
    with: { attachments: { columns: { mediaId: true } } },
  });
  const readFrom = me.lastReadAt > lower ? me.lastReadAt : lower;
  const [{ n: unread }] = (await s.tx
    .select({ n: count() })
    .from(t.message)
    .where(
      and(eq(t.message.workspaceId, ws), eq(t.message.conversationId, conversationId), ne(t.message.senderId, s.ctx.actor.id), gt(t.message.createdAt, readFrom), notIn(t.message.id, hiddenIds)),
    )) as [{ n: number }];
  const prefs = await s.tx
    .select({ userId: t.preferences.userId, showReadReceipts: t.preferences.showReadReceipts })
    .from(t.preferences)
    .where(inIds(t.preferences.userId, parts.map((p) => p.userId)));
  const receipts = new Map(prefs.map((p) => [p.userId, p.showReadReceipts]));
  const viewerAllows = receipts.get(s.ctx.actor.id) ?? true;
  const restriction = await sendRestriction(s, conversationId, conv.kind);
  return {
    id: conv.id,
    kind: conv.kind,
    name: conv.name,
    participants: parts.map((p) => ({ ...toUserDTO(p.user), role: p.role, active: !p.leftAt })),
    lastMessage: last
      ? { id: last.id, text: last.text, senderId: last.senderId, createdAt: last.createdAt.toISOString(), kind: last.kind, hasMedia: last.attachments.length > 0 || !!last.sharedPostId }
      : null,
    unreadCount: me.status === "ACCEPTED" ? Number(unread) : 0,
    muted: me.muted,
    status: me.status,
    viewerRole: me.role,
    viewerActive: !me.leftAt,
    draft: me.draft,
    lastMessageAt: conv.lastMessageAt.toISOString(),
    readBy: viewerAllows
      ? parts
          .filter((p) => p.userId !== s.ctx.actor.id && !p.leftAt && (receipts.get(p.userId) ?? true))
          .map((p) => ({ userId: p.userId, lastReadAt: p.lastReadAt.toISOString() }))
      : [],
    canSend: !restriction,
    sendRestriction: restriction,
  };
}

export async function unreadConversationCount(s: Scope) {
  const list = await listConversations(s, "inbox");
  return list.filter((c) => c.unreadCount > 0 && !c.muted).length;
}

export async function listMessages(s: Scope, conversationId: string, opts: { before?: string | null; after?: string | null }) {
  const me = await membership(s, conversationId);
  const ws = s.ctx.workspace.id;
  const hidden = await hiddenIn(s, conversationId);
  const lower = lowerBound(me, me.conversation.kind);
  const PAGE = 30;
  let from = lower;
  if (opts.after) from = new Date(Math.max(lower.getTime(), new Date(opts.after).getTime()));
  const conds: (SQL | undefined)[] = [eq(t.message.workspaceId, ws), eq(t.message.conversationId, conversationId), notIn(t.message.id, hidden), gt(t.message.createdAt, from)];
  if (opts.before) conds.push(lt(t.message.createdAt, new Date(opts.before)));
  const rows = await s.tx.query.message.findMany({
    where: and(...conds),
    orderBy: [opts.after ? asc(t.message.createdAt) : desc(t.message.createdAt)],
    limit: PAGE + 1,
    with: {
      sender: userCard,
      attachments: { with: { media: { columns: mediaColumns } } },
      reactions: { with: { user: { columns: { handle: true } } } },
    },
  });
  const page = rows.slice(0, PAGE);
  const g = await loadViewerGraph(s.tx, s.ctx);
  const shared = await serializePosts(s.tx, s.ctx, g, page.map((m) => m.sharedPostId).filter((x): x is string => !!x));
  const items: MessageDTO[] = page.map((m) => ({
    id: m.id,
    clientKey: m.clientKey,
    conversationId,
    sender: toUserDTO(m.sender),
    kind: m.kind,
    text: m.text,
    createdAt: m.createdAt.toISOString(),
    media: m.attachments.map((a) => toMediaDTO(a.media)),
    sharedPost: m.sharedPostId ? (shared.get(m.sharedPostId) ?? { id: m.sharedPostId, unavailable: "not_found" }) : null,
    reactions: m.reactions.map((r) => ({ emoji: r.emoji, userId: r.userId, handle: r.user.handle })),
  }));
  if (!opts.after) items.reverse();
  return { items, hasMore: rows.length > PAGE };
}

const myRow = (s: Scope, conversationId: string) => and(eq(t.participant.conversationId, conversationId), eq(t.participant.userId, s.ctx.actor.id));

export async function markRead(s: Scope, conversationId: string) {
  const me = await membership(s, conversationId);
  if (me.status !== "ACCEPTED") return { ok: true };
  await s.tx.update(t.participant).set({ lastReadAt: new Date() }).where(myRow(s, conversationId));
  await announce(s, conversationId, "read");
  return { ok: true };
}

async function attachMedia(tx: Tx, s: Scope, messageId: string, mediaIds: string[]) {
  for (const mid of mediaIds) {
    const m = await tx.query.mediaAsset.findFirst({
      where: and(eq(t.mediaAsset.workspaceId, s.ctx.workspace.id), eq(t.mediaAsset.id, mid)),
      with: { postLinks: { columns: { postId: true } }, messageLinks: { columns: { messageId: true } } },
    });
    if (!m || m.ownerId !== s.ctx.actor.id) throw invalid("That attachment isn’t available.");
    if (m.scope !== "MESSAGE") throw invalid("That file can’t be sent in a message.");
    if (m.status !== "READY") throw invalid("The attachment is still processing.");
    if (m.postLinks.length || m.messageLinks.length) throw invalid("That attachment was already sent.");
    await tx.insert(t.messageAttachment).values({ workspaceId: s.ctx.workspace.id, messageId, mediaId: mid });
  }
}

const byClientKey = (s: Scope, clientKey: string) =>
  s.tx.query.message.findFirst({ where: and(eq(t.message.senderId, s.ctx.actor.id), eq(t.message.clientKey, clientKey)) });

export async function sendMessage(s: Scope, conversationId: string, input: { text: string; mediaIds: string[]; sharedPostId: string | null; clientKey: string }): Promise<MessageDTO> {
  await s.limit(`dm:${s.ctx.actor.id}`, 120, 600, "You’re sending messages too quickly.");
  const ws = s.ctx.workspace.id;
  // Idempotency: a retry with the same client key returns the stored message.
  const existing = await byClientKey(s, input.clientKey);
  if (existing) {
    if (existing.conversationId !== conversationId) throw invalid("Duplicate message key.");
    return (await messageById(s, existing.id))!;
  }
  const me = await membership(s, conversationId);
  if (!input.text.trim() && !input.mediaIds.length && !input.sharedPostId) throw invalid("Write a message or attach something.");
  const restriction = await sendRestriction(s, conversationId, me.conversation.kind);
  if (restriction) throw forbidden(restriction);
  if (input.sharedPostId) {
    const g = await loadViewerGraph(s.tx, s.ctx);
    const map = await serializePosts(s.tx, s.ctx, g, [input.sharedPostId]);
    const p = map.get(input.sharedPostId);
    if (!p || "unavailable" in p) throw invalid("That post can’t be shared.");
  }
  const id = rid();
  try {
    await s.tx.transaction(async (tx) => {
      const now = new Date();
      await tx.insert(t.message).values({ id, workspaceId: ws, conversationId, senderId: s.ctx.actor.id, text: input.text, sharedPostId: input.sharedPostId, clientKey: input.clientKey, createdAt: now });
      await attachMedia(tx, s, id, input.mediaIds);
      await tx.update(t.conversation).set({ lastMessageAt: now }).where(eq(t.conversation.id, conversationId));
      // Sending implies the sender accepted (e.g. replying to a request) and has read up to now.
      await tx.update(t.participant).set({ status: "ACCEPTED", lastReadAt: now, draft: "" }).where(myRow(s, conversationId));
    });
    await announce(s, conversationId, "message");
  } catch (e) {
    if (isUnique(e)) {
      const again = await byClientKey(s, input.clientKey);
      if (again) return (await messageById(s, again.id))!;
    }
    throw e;
  }
  return (await messageById(s, id))!;
}

/** Postgres unique violation (possibly wrapped by Drizzle). */
export function isUnique(e: unknown): boolean {
  for (let x = e as { code?: string; cause?: unknown } | undefined, i = 0; x && i < 5; x = x.cause as typeof x, i++) if (x.code === "23505") return true;
  return false;
}

async function messageById(s: Scope, id: string): Promise<MessageDTO | null> {
  const m = await s.tx.query.message.findFirst({ where: and(eq(t.message.workspaceId, s.ctx.workspace.id), eq(t.message.id, id)), columns: { conversationId: true, createdAt: true } });
  if (!m) return null;
  const { items } = await listMessages(s, m.conversationId, { after: new Date(m.createdAt.getTime() - 1).toISOString() });
  return items.find((x) => x.id === id) ?? null;
}

const systemMessage = (s: Scope, conversationId: string, text: string) => ({
  id: rid(),
  workspaceId: s.ctx.workspace.id,
  conversationId,
  senderId: s.ctx.actor.id,
  kind: "SYSTEM" as const,
  text,
  clientKey: `sys-${rid()}`,
});

/** Start (or reuse) a conversation with one or more recipients. */
export async function startConversation(s: Scope, handles: string[], name?: string | null): Promise<ConversationDTO> {
  const ws = s.ctx.workspace.id;
  const me = s.ctx.actor.id;
  const uniq = Array.from(new Set(handles.map((h) => h.toLowerCase())));
  if (!uniq.length) throw invalid("Choose at least one person.");
  if (uniq.length > 49) throw invalid("Groups can have up to 50 people.");
  const users = await s.tx.select().from(t.user).where(and(eq(t.user.workspaceId, ws), inArray(t.user.handleLower, uniq)));
  if (users.length !== uniq.length) throw invalid("Some of those accounts don’t exist.");
  const recipients = users.filter((u) => u.id !== me);
  if (!recipients.length) throw invalid("Choose someone other than yourself.");
  const rIds = recipients.map((r) => r.id);
  const blocks = await s.tx
    .select({ blockerId: t.block.blockerId })
    .from(t.block)
    .where(and(eq(t.block.workspaceId, ws), or(and(eq(t.block.blockerId, me), inArray(t.block.blockedId, rIds)), and(eq(t.block.blockedId, me), inArray(t.block.blockerId, rIds)))));
  if (blocks.length) throw forbidden("You can’t message one of these accounts.");
  if (recipients.some((r) => r.suspended)) throw forbidden("One of these accounts is suspended.");
  // Who follows me (decides inbox vs request).
  const followsMe = new Set(
    (await s.tx.select({ id: t.follow.followerId }).from(t.follow).where(and(eq(t.follow.workspaceId, ws), eq(t.follow.followeeId, me), inArray(t.follow.followerId, rIds)))).map((f) => f.id),
  );
  for (const r of recipients) {
    if (!followsMe.has(r.id) && r.dmPolicy === "FOLLOWING") throw forbidden(`@${r.handle} only accepts messages from people they follow.`);
  }
  if (recipients.length === 1) {
    const other = recipients[0]!;
    const directKey = [me, other.id].sort().join(":");
    const findDirect = () => s.tx.query.conversation.findFirst({ where: and(eq(t.conversation.workspaceId, ws), eq(t.conversation.directKey, directKey)) });
    const existing = await findDirect();
    if (existing) {
      // Rejoin if the viewer had removed it.
      await s.tx.update(t.participant).set({ leftAt: null, status: "ACCEPTED" }).where(and(eq(t.participant.conversationId, existing.id), eq(t.participant.userId, me)));
      return conversationDTO(s, existing.id);
    }
    const cid = rid();
    try {
      await s.tx.transaction(async (tx) => {
        await tx.insert(t.conversation).values({ id: cid, workspaceId: ws, kind: "DIRECT", directKey, createdById: me });
        await tx.insert(t.participant).values([
          { workspaceId: ws, conversationId: cid, userId: me, role: "ADMIN", status: "ACCEPTED" },
          { workspaceId: ws, conversationId: cid, userId: other.id, role: "MEMBER", status: followsMe.has(other.id) ? "ACCEPTED" : "REQUEST", lastReadAt: new Date(0) },
        ]);
      });
    } catch (e) {
      if (isUnique(e)) {
        const again = await findDirect();
        if (again) return conversationDTO(s, again.id);
      }
      throw e;
    }
    await announce(s, cid, "conversation");
    return conversationDTO(s, cid);
  }
  const cid = rid();
  await s.tx.transaction(async (tx) => {
    await tx.insert(t.conversation).values({ id: cid, workspaceId: ws, kind: "GROUP", name: name?.trim() || null, createdById: me });
    await tx.insert(t.participant).values([
      { workspaceId: ws, conversationId: cid, userId: me, role: "ADMIN", status: "ACCEPTED" },
      ...recipients.map((r) => ({
        workspaceId: ws,
        conversationId: cid,
        userId: r.id,
        role: "MEMBER" as const,
        status: followsMe.has(r.id) ? ("ACCEPTED" as const) : ("REQUEST" as const),
        lastReadAt: new Date(0),
      })),
    ]);
    await tx.insert(t.message).values(systemMessage(s, cid, "created the group"));
  });
  await announce(s, cid, "message");
  return conversationDTO(s, cid);
}

export async function respondToRequest(s: Scope, conversationId: string, action: "accept" | "delete") {
  const me = await membership(s, conversationId);
  if (me.status !== "REQUEST") throw invalid("This isn’t a message request.");
  if (action === "accept") await s.tx.update(t.participant).set({ status: "ACCEPTED", lastReadAt: new Date() }).where(myRow(s, conversationId));
  else await s.tx.update(t.participant).set({ hiddenBefore: new Date() }).where(myRow(s, conversationId));
  return { ok: true };
}

export async function updateConversation(s: Scope, conversationId: string, patch: { name?: string | null; muted?: boolean; draft?: string }) {
  const me = await membership(s, conversationId);
  if (patch.name !== undefined) {
    if (me.conversation.kind !== "GROUP") throw invalid("Only groups have names.");
    const name = patch.name?.trim() || null;
    if (name && Array.from(name).length > 50) throw invalid("Group names are limited to 50 characters.");
    await s.tx.update(t.conversation).set({ name }).where(eq(t.conversation.id, conversationId));
    await s.tx.insert(t.message).values(systemMessage(s, conversationId, name ? `renamed the group to “${name}”` : "removed the group name"));
    await announce(s, conversationId, "message");
  }
  if (patch.muted !== undefined || patch.draft !== undefined) {
    await s.tx
      .update(t.participant)
      .set({ ...(patch.muted !== undefined ? { muted: patch.muted } : {}), ...(patch.draft !== undefined ? { draft: patch.draft.slice(0, 10000) } : {}) })
      .where(myRow(s, conversationId));
  }
  return conversationDTO(s, conversationId);
}

export async function addMembers(s: Scope, conversationId: string, handles: string[]) {
  const me = await membership(s, conversationId);
  if (me.conversation.kind !== "GROUP") throw invalid("People can only be added to groups.");
  const ws = s.ctx.workspace.id;
  const users = await s.tx
    .select()
    .from(t.user)
    .where(and(eq(t.user.workspaceId, ws), inIds(t.user.handleLower, handles.map((h) => h.toLowerCase())), eq(t.user.suspended, false)));
  const [{ n }] = (await s.tx.select({ n: count() }).from(t.participant).where(and(eq(t.participant.conversationId, conversationId), isNull(t.participant.leftAt)))) as [{ n: number }];
  if (Number(n) + users.length > 50) throw invalid("Groups can have up to 50 people.");
  const ids = users.map((u) => u.id);
  const blocks = await s.tx
    .select({ blockerId: t.block.blockerId })
    .from(t.block)
    .where(and(eq(t.block.workspaceId, ws), or(and(eq(t.block.blockerId, s.ctx.actor.id), inIds(t.block.blockedId, ids)), and(eq(t.block.blockedId, s.ctx.actor.id), inIds(t.block.blockerId, ids)))));
  if (blocks.length) throw forbidden("You can’t add one of these accounts.");
  for (const u of users) {
    const row = and(eq(t.participant.conversationId, conversationId), eq(t.participant.userId, u.id));
    const [existing] = await s.tx.select().from(t.participant).where(row).limit(1);
    if (existing && !existing.leftAt) continue;
    if (existing) await s.tx.update(t.participant).set({ leftAt: null, joinedAt: new Date(), status: "ACCEPTED", role: "MEMBER" }).where(row);
    else await s.tx.insert(t.participant).values({ workspaceId: ws, conversationId, userId: u.id, role: "MEMBER", status: "ACCEPTED", lastReadAt: new Date(0) });
    await s.tx.insert(t.message).values(systemMessage(s, conversationId, `added @${u.handle}`));
    await announce(s, conversationId, "message");
  }
  return conversationDTO(s, conversationId);
}

export async function removeMember(s: Scope, conversationId: string, handle: string) {
  const me = await membership(s, conversationId);
  if (me.conversation.kind !== "GROUP") throw invalid("Not a group.");
  if (me.role !== "ADMIN") throw forbidden("Only the group admin can remove people.");
  const [u] = await s.tx.select().from(t.user).where(and(eq(t.user.workspaceId, s.ctx.workspace.id), eq(t.user.handleLower, handle.toLowerCase()))).limit(1);
  if (!u || u.id === s.ctx.actor.id) throw invalid("Choose another member.");
  await s.tx.update(t.participant).set({ leftAt: new Date() }).where(and(eq(t.participant.conversationId, conversationId), eq(t.participant.userId, u.id), isNull(t.participant.leftAt)));
  await s.tx.insert(t.message).values(systemMessage(s, conversationId, `removed @${u.handle}`));
  await announce(s, conversationId, "message");
  await publish({ type: "conversation", ws: s.ctx.workspace.id, users: [u.id], conversationId });
  return conversationDTO(s, conversationId);
}

/** Group: leave (others are told). Direct: remove from the viewer's inbox only. */
export async function leaveConversation(s: Scope, conversationId: string) {
  const me = await membership(s, conversationId);
  if (me.conversation.kind === "GROUP") {
    await s.tx.insert(t.message).values(systemMessage(s, conversationId, "left the group"));
    // Hand admin to the longest-standing remaining member if the admin leaves: before leaving,
    // while the database still counts this person as in the group.
    if (me.role === "ADMIN") {
      const [next] = await s.tx
        .select({ userId: t.participant.userId })
        .from(t.participant)
        .where(and(eq(t.participant.conversationId, conversationId), isNull(t.participant.leftAt), ne(t.participant.userId, s.ctx.actor.id)))
        .orderBy(asc(t.participant.joinedAt))
        .limit(1);
      if (next) await s.tx.update(t.participant).set({ role: "ADMIN" }).where(and(eq(t.participant.conversationId, conversationId), eq(t.participant.userId, next.userId)));
    }
    await s.tx.update(t.participant).set({ leftAt: new Date() }).where(myRow(s, conversationId));
    await announce(s, conversationId, "message");
  } else {
    await s.tx.update(t.participant).set({ hiddenBefore: new Date() }).where(myRow(s, conversationId));
  }
  return { ok: true };
}

async function findMessage(s: Scope, messageId: string) {
  const [m] = await s.tx.select().from(t.message).where(and(eq(t.message.workspaceId, s.ctx.workspace.id), eq(t.message.id, messageId))).limit(1);
  if (!m) throw notFound("That message");
  return m;
}

export async function hideMessageForMe(s: Scope, messageId: string) {
  const m = await findMessage(s, messageId);
  await membership(s, m.conversationId);
  await s.tx.insert(t.messageHidden).values({ workspaceId: s.ctx.workspace.id, messageId, userId: s.ctx.actor.id }).onConflictDoNothing();
  return { ok: true };
}

export async function setReaction(s: Scope, messageId: string, emoji: string | null) {
  const m = await findMessage(s, messageId);
  await membership(s, m.conversationId);
  const allowed = ["😂", "😲", "😢", "❤️", "🔥", "👍", "👎"];
  if (emoji && !allowed.includes(emoji)) throw invalid("Unsupported reaction.");
  if (!emoji) await s.tx.delete(t.messageReaction).where(and(eq(t.messageReaction.messageId, messageId), eq(t.messageReaction.userId, s.ctx.actor.id)));
  else
    await s.tx
      .insert(t.messageReaction)
      .values({ workspaceId: s.ctx.workspace.id, messageId, userId: s.ctx.actor.id, emoji })
      .onConflictDoUpdate({ target: [t.messageReaction.messageId, t.messageReaction.userId], set: { emoji } });
  await announce(s, m.conversationId, "conversation");
  return (await messageById(s, messageId))!;
}

export async function sharedMedia(s: Scope, conversationId: string) {
  const me = await membership(s, conversationId);
  const rows = await s.tx
    .select({ m: t.mediaAsset })
    .from(t.messageAttachment)
    .innerJoin(t.message, eq(t.message.id, t.messageAttachment.messageId))
    .innerJoin(t.mediaAsset, eq(t.mediaAsset.id, t.messageAttachment.mediaId))
    .where(
      and(
        eq(t.messageAttachment.workspaceId, s.ctx.workspace.id),
        eq(t.message.conversationId, conversationId),
        gt(t.message.createdAt, me.hiddenBefore ?? new Date(0)),
        sql`NOT EXISTS (SELECT 1 FROM ${t.messageHidden} h WHERE h."messageId" = ${t.message.id} AND h."userId" = ${s.ctx.actor.id})`,
      ),
    )
    .orderBy(desc(t.message.createdAt))
    .limit(60);
  return rows.map((r) => toMediaDTO(r.m));
}

export async function searchRecipients(s: Scope, q: string) {
  const ws = s.ctx.workspace.id;
  const g = await loadViewerGraph(s.tx, s.ctx);
  const term = q.replace(/^@/, "").trim().toLowerCase();
  const users = await s.tx.query.user.findMany({
    where: and(
      eq(t.user.workspaceId, ws),
      eq(t.user.suspended, false),
      ne(t.user.id, s.ctx.actor.id),
      term ? or(sql`${t.user.handleLower} LIKE ${`%${likeEscape(term)}%`}`, ilike(t.user.displayName, `%${likeEscape(term)}%`)) : inIds(t.user.id, [...g.following]),
    ),
    columns: { ...userColumns, dmPolicy: true },
    with: userWith,
    // The old API took any 20 (no order); the first 20 by username are stable.
    orderBy: [asc(t.user.handleLower)],
    limit: 20,
  });
  return users
    .filter((u) => !g.blockedBy.has(u.id))
    .map((u) => ({
      user: toUserDTO(u),
      canMessage: !g.blocking.has(u.id) && (u.dmPolicy === "EVERYONE" || g.followers.has(u.id)),
      reason: g.blocking.has(u.id) ? "You blocked this account" : u.dmPolicy === "FOLLOWING" && !g.followers.has(u.id) ? "Only accepts messages from people they follow" : null,
    }));
}

/** Prisma's `contains` escapes LIKE wildcards; so do we. */
export const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

export function assertMember(s: Scope, conversationId: string) {
  return membership(s, conversationId)
    .then(() => true)
    .catch(() => {
      throw new ApiError("NOT_FOUND", "That conversation doesn’t exist.");
    });
}
