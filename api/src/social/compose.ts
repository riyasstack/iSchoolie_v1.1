/**
 * Drafts and scheduled posts. Ported from web/src/server/services/compose.ts.
 *
 * Scheduling queues a Job (uniqueKey "publish:<scheduledId>:<epochMs>") in the same Job table the
 * old worker reads, so the old worker keeps publishing scheduled posts until Phase 5 moves jobs
 * to pg-boss. Publication itself (publishScheduled) stays in the old worker until then.
 */
import { and, asc, count, desc, eq, inArray, sql } from "drizzle-orm";
import * as t from "../db/schema";
import type { Tx } from "../db/tx";
import { ApiError, invalid, notFound } from "../common/api-error";
import type { ComposePayload, DraftDTO, ScheduledDTO } from "@ischoolie/shared/types";
import { mediaColumns, toMediaDTO } from "./serialize";
import { rid } from "./posts";
import type { Scope } from "./scope";

async function mediaFor(s: Scope, payload: ComposePayload) {
  const ids = payload.items.flatMap((i) => i.mediaIds);
  if (!ids.length) return [];
  const rows = await s.tx.query.mediaAsset.findMany({
    where: and(eq(t.mediaAsset.workspaceId, s.ctx.workspace.id), eq(t.mediaAsset.ownerId, s.ctx.actor.id), inArray(t.mediaAsset.id, ids)),
    columns: mediaColumns,
  });
  return rows.map(toMediaDTO);
}

async function assertOwnMedia(s: Scope, payload: ComposePayload) {
  const ids = payload.items.flatMap((i) => i.mediaIds);
  if (!ids.length) return;
  const [{ n }] = (await s.tx
    .select({ n: count() })
    .from(t.mediaAsset)
    .where(and(eq(t.mediaAsset.workspaceId, s.ctx.workspace.id), eq(t.mediaAsset.ownerId, s.ctx.actor.id), inArray(t.mediaAsset.id, ids)))) as [{ n: number }];
  if (Number(n) !== new Set(ids).size) throw invalid("One of the attachments isn’t available.");
}

// --------------------------------- drafts ---------------------------------------

export async function listDrafts(s: Scope): Promise<DraftDTO[]> {
  const rows = await s.tx
    .select()
    .from(t.draft)
    .where(and(eq(t.draft.workspaceId, s.ctx.workspace.id), eq(t.draft.userId, s.ctx.actor.id)))
    .orderBy(desc(t.draft.updatedAt))
    .limit(100);
  const out: DraftDTO[] = [];
  for (const d of rows) {
    const payload = d.payload as unknown as ComposePayload;
    out.push({ id: d.id, payload, media: await mediaFor(s, payload), updatedAt: d.updatedAt.toISOString() });
  }
  return out;
}

export async function saveDraft(s: Scope, id: string | null, payload: ComposePayload): Promise<DraftDTO> {
  await s.limit(`draft:${s.ctx.actor.id}`, 600, 600);
  await assertOwnMedia(s, payload);
  const ws = s.ctx.workspace.id;
  let row;
  if (id) {
    const [existing] = await s.tx.select().from(t.draft).where(and(eq(t.draft.workspaceId, ws), eq(t.draft.id, id), eq(t.draft.userId, s.ctx.actor.id))).limit(1);
    if (!existing) throw notFound("That draft");
    [row] = await s.tx.update(t.draft).set({ payload, updatedAt: new Date() }).where(eq(t.draft.id, id)).returning();
  } else {
    const [{ n }] = (await s.tx.select({ n: count() }).from(t.draft).where(and(eq(t.draft.workspaceId, ws), eq(t.draft.userId, s.ctx.actor.id)))) as [{ n: number }];
    if (Number(n) >= 100) throw invalid("You have too many drafts. Delete some first.");
    [row] = await s.tx.insert(t.draft).values({ id: rid(), workspaceId: ws, userId: s.ctx.actor.id, payload, updatedAt: new Date() }).returning();
  }
  return { id: row!.id, payload, media: await mediaFor(s, payload), updatedAt: row!.updatedAt.toISOString() };
}

export async function deleteDraft(s: Scope, id: string) {
  await s.tx.delete(t.draft).where(and(eq(t.draft.workspaceId, s.ctx.workspace.id), eq(t.draft.id, id), eq(t.draft.userId, s.ctx.actor.id)));
  return { deleted: true };
}

// ------------------------------- scheduled --------------------------------------

type ScheduledRow = typeof t.scheduledPost.$inferSelect;

function toScheduledDTO(r: ScheduledRow, media: ScheduledDTO["media"]): ScheduledDTO {
  return {
    id: r.id,
    payload: r.payload as unknown as ComposePayload,
    media,
    scheduledFor: r.scheduledFor.toISOString(),
    timezone: r.timezone,
    status: r.status,
    publishedPostId: r.publishedPostId,
    lastError: r.lastError,
  };
}

export async function listScheduled(s: Scope): Promise<ScheduledDTO[]> {
  const rows = await s.tx
    .select()
    .from(t.scheduledPost)
    .where(and(eq(t.scheduledPost.workspaceId, s.ctx.workspace.id), eq(t.scheduledPost.userId, s.ctx.actor.id), inArray(t.scheduledPost.status, ["PENDING", "FAILED", "PUBLISHED"])))
    .orderBy(asc(t.scheduledPost.status), asc(t.scheduledPost.scheduledFor))
    .limit(100);
  const out: ScheduledDTO[] = [];
  for (const r of rows) out.push(toScheduledDTO(r, await mediaFor(s, r.payload as unknown as ComposePayload)));
  return out;
}

function validateTime(scheduledFor: Date) {
  const now = Date.now();
  if (Number.isNaN(scheduledFor.getTime())) throw invalid("Choose a valid date and time.");
  if (scheduledFor.getTime() < now + 60_000) throw invalid("Choose a time at least 1 minute in the future.");
  if (scheduledFor.getTime() > now + 548 * 86400_000) throw invalid("Posts can be scheduled up to 18 months ahead.");
}

async function enqueue(tx: Tx, scheduledId: string, scheduledFor: Date) {
  const uniqueKey = `publish:${scheduledId}:${scheduledFor.getTime()}`;
  await tx
    .insert(t.job)
    .values({ id: rid(), type: "publish_scheduled", uniqueKey, runAt: scheduledFor, payload: { scheduledPostId: scheduledId, scheduledFor: scheduledFor.toISOString() } })
    .onConflictDoNothing();
}

type ScheduleInput = { payload: ComposePayload; scheduledFor: string; timezone: string };

export async function schedulePost(s: Scope, input: ScheduleInput): Promise<ScheduledDTO> {
  await s.limit(`schedule:${s.ctx.actor.id}`, 60, 3600);
  const when = new Date(input.scheduledFor);
  validateTime(when);
  await assertOwnMedia(s, input.payload);
  const ws = s.ctx.workspace.id;
  const [{ n }] = (await s.tx
    .select({ n: count() })
    .from(t.scheduledPost)
    .where(and(eq(t.scheduledPost.workspaceId, ws), eq(t.scheduledPost.userId, s.ctx.actor.id), eq(t.scheduledPost.status, "PENDING")))) as [{ n: number }];
  if (Number(n) >= 50) throw invalid("You can have up to 50 scheduled posts in the demo.");
  const [row] = await s.tx
    .insert(t.scheduledPost)
    .values({ id: rid(), workspaceId: ws, userId: s.ctx.actor.id, payload: input.payload, scheduledFor: when, timezone: input.timezone, updatedAt: new Date() })
    .returning();
  await enqueue(s.tx, row!.id, when);
  return toScheduledDTO(row!, await mediaFor(s, input.payload));
}

async function lockOwn(s: Scope, id: string) {
  const rows = (await s.tx.execute(sql`SELECT "status", "userId", "workspaceId" FROM ${t.scheduledPost} WHERE "id" = ${id} FOR UPDATE`)).rows as {
    status: string;
    userId: string;
    workspaceId: string;
  }[];
  const locked = rows[0];
  if (!locked || locked.workspaceId !== s.ctx.workspace.id || locked.userId !== s.ctx.actor.id) throw notFound("That scheduled post");
  return locked;
}

export async function updateScheduled(s: Scope, id: string, input: ScheduleInput): Promise<ScheduledDTO> {
  const when = new Date(input.scheduledFor);
  validateTime(when);
  await assertOwnMedia(s, input.payload);
  const locked = await lockOwn(s, id);
  if (locked.status !== "PENDING") throw new ApiError("CONFLICT", "This post was already published or canceled.");
  const [row] = await s.tx
    .update(t.scheduledPost)
    .set({ payload: input.payload, scheduledFor: when, timezone: input.timezone, lastError: null, updatedAt: new Date() })
    .where(eq(t.scheduledPost.id, id))
    .returning();
  await enqueue(s.tx, id, when);
  return toScheduledDTO(row!, await mediaFor(s, input.payload));
}

export async function cancelScheduled(s: Scope, id: string) {
  const locked = await lockOwn(s, id);
  if (locked.status === "PUBLISHED") throw new ApiError("CONFLICT", "This post was already published.");
  await s.tx.update(t.scheduledPost).set({ status: "CANCELED", updatedAt: new Date() }).where(eq(t.scheduledPost.id, id));
  return { canceled: true };
}
