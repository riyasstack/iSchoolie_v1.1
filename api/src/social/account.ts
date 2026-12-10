/**
 * The session summary, unread badges, preferences, muted words and reports. Ported from
 * web/src/server/services/account.ts.
 */
import { and, count, desc, eq, sql } from "drizzle-orm";
import * as t from "../db/schema";
import { invalid, notFound } from "../common/api-error";
import type { PreferencesDTO, SessionDTO } from "@ischoolie/shared/types";
import { loadViewerGraph, toUserDTO, userColumns, userWith } from "./graph";
import { unreadNotificationCount } from "./notifications";
import { unreadConversationCount } from "./messages";
import type { Scope } from "./scope";

/** Live mode reports the old DEMO_RETENTION_DAYS default, as the old API did. */
const RETENTION_DAYS = 7;

export const DEFAULT_PREFERENCES: PreferencesDTO = {
  theme: "DEFAULT", accent: "brand", fontScale: 100, reducedMotion: false, autoplay: true, dataSaver: false,
  showSensitiveMedia: false, altTextReminder: false, timelineMode: "home", notifyLikes: true, notifyReposts: true,
  notifyReplies: true, notifyMentions: true, notifyFollows: true, notifyQuotes: true, filterNotFollowing: false,
  filterNoAvatar: false, showReadReceipts: true, searchHideSensitive: true,
};

async function preferencesRow(s: Scope) {
  const [row] = await s.tx
    .insert(t.preferences)
    .values({ userId: s.ctx.actor.id, workspaceId: s.ctx.workspace.id, updatedAt: new Date() })
    .onConflictDoNothing()
    .returning();
  if (row) return row;
  const [existing] = await s.tx.select().from(t.preferences).where(eq(t.preferences.userId, s.ctx.actor.id)).limit(1);
  return existing!;
}

export async function getPreferences(s: Scope): Promise<PreferencesDTO> {
  // Guests and people without full access have no profile row to use: defaults, no writes.
  if (!s.ctx.member) return { ...DEFAULT_PREFERENCES };
  const p = await preferencesRow(s);
  return {
    theme: p.theme,
    accent: p.accent,
    fontScale: p.fontScale,
    reducedMotion: p.reducedMotion,
    autoplay: p.autoplay,
    dataSaver: p.dataSaver,
    showSensitiveMedia: p.showSensitiveMedia,
    altTextReminder: p.altTextReminder,
    timelineMode: p.timelineMode === "latest" ? "latest" : "home",
    notifyLikes: p.notifyLikes,
    notifyReposts: p.notifyReposts,
    notifyReplies: p.notifyReplies,
    notifyMentions: p.notifyMentions,
    notifyFollows: p.notifyFollows,
    notifyQuotes: p.notifyQuotes,
    filterNotFollowing: p.filterNotFollowing,
    filterNoAvatar: p.filterNoAvatar,
    showReadReceipts: p.showReadReceipts,
    searchHideSensitive: p.searchHideSensitive,
  };
}

export async function updatePreferences(s: Scope, patch: Partial<PreferencesDTO>) {
  await preferencesRow(s);
  await s.tx.update(t.preferences).set({ ...patch, updatedAt: new Date() }).where(eq(t.preferences.userId, s.ctx.actor.id));
  return getPreferences(s);
}

export async function getSession(s: Scope): Promise<SessionDTO> {
  const demo = s.ctx.demo;
  const [ws] = demo ? [demo.workspace] : await s.tx.select({ createdAt: t.demoWorkspace.createdAt }).from(t.demoWorkspace).where(eq(t.demoWorkspace.id, s.ctx.workspace.id)).limit(1);
  const common = {
    mode: s.ctx.mode,
    viewer: s.ctx.viewer as SessionDTO["viewer"],
    account: s.ctx.session ? { email: s.ctx.session.email, emailVerified: s.ctx.session.emailVerified } : null,
    authEnabled: s.ctx.mode === "live",
    realtime: "off" as const,
    workspace: {
      id: s.ctx.workspace.id,
      createdAt: (ws?.createdAt ?? new Date(0)).toISOString(),
      expiresAt: demo?.workspace.expiresAt?.toISOString() ?? null,
      retentionDays: demo?.retentionDays ?? RETENTION_DAYS,
    },
    capabilities: { switchActor: !!demo, resetWorkspace: !!demo },
  };
  if (!s.ctx.member) {
    const p = s.ctx.profile;
    return {
      ...common,
      actor: {
        id: p?.id ?? s.ctx.actor.id,
        handle: p?.handle ?? "",
        displayName: p ? p.displayName : s.ctx.viewer === "onboarding" ? "New account" : "Guest",
        avatarUrl: null,
        isProtected: false,
        demoTeamBadge: false,
        institution: null,
        dmPolicy: "EVERYONE",
      },
      preferences: { ...DEFAULT_PREFERENCES },
      badges: { notifications: 0, messages: 0, followRequests: 0 },
    };
  }
  const g = await loadViewerGraph(s.tx, s.ctx);
  const user = await s.tx.query.user.findFirst({ where: eq(t.user.id, s.ctx.actor.id), columns: { ...userColumns, dmPolicy: true }, with: userWith });
  const prefs = await getPreferences(s);
  const notifications = await unreadNotificationCount(s, g);
  const messages = await unreadConversationCount(s);
  const followRequests = await followRequestCount(s);
  return {
    ...common,
    actor: { ...toUserDTO(user!), isProtected: user!.isProtected, dmPolicy: user!.dmPolicy },
    preferences: prefs,
    badges: { notifications, messages, followRequests },
  };
}

async function followRequestCount(s: Scope) {
  const [{ n }] = (await s.tx
    .select({ n: count() })
    .from(t.followRequest)
    .where(and(eq(t.followRequest.workspaceId, s.ctx.workspace.id), eq(t.followRequest.targetId, s.ctx.actor.id)))) as [{ n: number }];
  return Number(n);
}

export async function badges(s: Scope) {
  if (!s.ctx.member) return { notifications: 0, messages: 0, followRequests: 0 };
  const g = await loadViewerGraph(s.tx, s.ctx);
  const notifications = await unreadNotificationCount(s, g);
  const messages = await unreadConversationCount(s);
  const followRequests = await followRequestCount(s);
  return { notifications, messages, followRequests };
}

// ------------------------------ muted words -------------------------------------

export async function listMutedWords(s: Scope) {
  const rows = await s.tx
    .select()
    .from(t.mutedWord)
    .where(and(eq(t.mutedWord.workspaceId, s.ctx.workspace.id), eq(t.mutedWord.userId, s.ctx.actor.id)))
    .orderBy(desc(t.mutedWord.createdAt));
  const now = Date.now();
  return rows.map((r) => ({
    id: r.id,
    phrase: r.phrase,
    inHome: r.inHome,
    inNotifications: r.inNotifications,
    expiresAt: r.expiresAt?.toISOString() ?? null,
    expired: !!r.expiresAt && r.expiresAt.getTime() <= now,
  }));
}

export async function addMutedWord(s: Scope, d: { phrase: string; inHome: boolean; inNotifications: boolean; durationHours: number | null }) {
  if (!d.inHome && !d.inNotifications) throw invalid("Choose at least one place to mute this in.");
  const [{ n }] = (await s.tx.select({ n: count() }).from(t.mutedWord).where(eq(t.mutedWord.userId, s.ctx.actor.id))) as [{ n: number }];
  if (Number(n) >= 200) throw invalid("You can mute up to 200 words in the demo.");
  const expiresAt = d.durationHours ? new Date(Date.now() + d.durationHours * 3600_000) : null;
  await s.tx
    .insert(t.mutedWord)
    .values({
      id: crypto.randomUUID().replace(/-/g, ""),
      workspaceId: s.ctx.workspace.id,
      userId: s.ctx.actor.id,
      phrase: d.phrase,
      phraseLower: d.phrase.toLowerCase(),
      inHome: d.inHome,
      inNotifications: d.inNotifications,
      expiresAt,
    })
    .onConflictDoUpdate({ target: [t.mutedWord.userId, t.mutedWord.phraseLower], set: { inHome: d.inHome, inNotifications: d.inNotifications, expiresAt } });
  return listMutedWords(s);
}

export async function removeMutedWord(s: Scope, id: string) {
  const r = await s.tx
    .delete(t.mutedWord)
    .where(and(eq(t.mutedWord.workspaceId, s.ctx.workspace.id), eq(t.mutedWord.userId, s.ctx.actor.id), eq(t.mutedWord.id, id)))
    .returning({ id: t.mutedWord.id });
  if (!r.length) throw notFound("That muted word");
  return listMutedWords(s);
}

// ------------------------------ reports -----------------------------------------

/** Persists a report and returns a truthful receipt. No automated moderation decision is made, and none is claimed. */
export async function createReport(s: Scope, d: { targetType: "POST" | "USER" | "MESSAGE" | "LIST"; targetId: string; category: string; details: string }) {
  await s.limit(`report:${s.ctx.actor.id}`, 30, 3600);
  const ws = s.ctx.workspace.id;
  const exists = async (table: typeof t.post | typeof t.user | typeof t.list) =>
    (await s.tx.select({ id: table.id }).from(table as typeof t.post).where(and(eq(table.workspaceId, ws), eq(table.id, d.targetId))).limit(1)).length > 0;
  const found =
    d.targetType === "POST"
      ? await exists(t.post)
      : d.targetType === "USER"
        ? await exists(t.user)
        : d.targetType === "LIST"
          ? await exists(t.list)
          : (
              await s.tx
                .select({ id: t.message.id })
                .from(t.message)
                .where(
                  and(
                    eq(t.message.workspaceId, ws),
                    eq(t.message.id, d.targetId),
                    sql`EXISTS (SELECT 1 FROM ${t.participant} p WHERE p."conversationId" = ${t.message.conversationId} AND p."userId" = ${s.ctx.actor.id})`,
                  ),
                )
                .limit(1)
            ).length > 0;
  if (!found) throw notFound("The reported item");
  const [r] = await s.tx
    .insert(t.report)
    .values({ id: crypto.randomUUID().replace(/-/g, ""), workspaceId: ws, reporterId: s.ctx.actor.id, targetType: d.targetType, targetId: d.targetId, category: d.category, details: d.details })
    .returning();
  return { id: r!.id, status: "received" as const, createdAt: r!.createdAt.toISOString() };
}

export async function myReports(s: Scope) {
  const rows = await s.tx
    .select()
    .from(t.report)
    .where(and(eq(t.report.workspaceId, s.ctx.workspace.id), eq(t.report.reporterId, s.ctx.actor.id)))
    .orderBy(desc(t.report.createdAt))
    .limit(50);
  return rows.map((r) => ({ id: r.id, targetType: r.targetType, category: r.category, status: r.status, createdAt: r.createdAt.toISOString() }));
}
