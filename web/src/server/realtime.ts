/**
 * Realtime fan-out, through one of two transports:
 *
 * Ably (when ABLY_API_KEY is set — e.g. on Vercel, where functions can't hold connections):
 *   each member's browser subscribes to its own private channel "isc:<workspace>:<user id>"
 *   with a short-lived token that allows subscribing to that channel only (/api/realtime/token).
 *   The server publishes over Ably's REST API after the response is sent — i.e. after the
 *   write committed — so a recipient's refetch always finds the new data.
 *
 * PostgreSQL LISTEN/NOTIFY → per-process subscribers → SSE (self-hosted and local):
 *
 * - Writers call `publish(tx, event)` inside their transaction; PostgreSQL delivers
 *   the notification only on commit, so clients never hear about rolled-back writes.
 * - Each server process keeps one dedicated LISTEN connection (reconnects with backoff)
 *   and dispatches to in-memory subscribers keyed by user id. Works across processes
 *   and instances because delivery goes through the database.
 * - Events carry ids only. Clients re-fetch through the normal authorized API, so the
 *   stream can't leak content (and a stale subscription after an actor switch can only
 *   trigger a refetch that is authorized as the current actor).
 */
import { Client } from "pg";
import { after } from "next/server";
import { runtimeDatabaseUrl } from "./database/db-url";
import type { Db } from "./database/db";
import { log } from "./log";

export const CHANNEL = "isc_events";

export type RealtimeEvent =
  | { type: "message"; ws: string; users: string[]; conversationId: string }
  | { type: "conversation"; ws: string; users: string[]; conversationId: string }
  | { type: "read"; ws: string; users: string[]; conversationId: string }
  | { type: "typing"; ws: string; users: string[]; conversationId: string; from: string }
  | { type: "notification"; ws: string; users: string[] };

/** "ably" (hosted, works on serverless), "sse" (LISTEN/NOTIFY + EventSource) or "off" (polling only). */
export function realtimeTransport(): "ably" | "sse" | "off" {
  if (process.env.ABLY_API_KEY?.trim()) return "ably";
  return process.env.REALTIME === "off" ? "off" : "sse";
}

/** The private channel a member's browser listens on. */
export const ablyChannel = (ws: string, userId: string) => `isc:${ws}:${userId}`;

/** What a browser receives: ids only, never content. */
function wirePayload(e: RealtimeEvent): Record<string, string> {
  if (e.type === "notification") return {};
  if (e.type === "typing") return { conversationId: e.conversationId, from: e.from };
  return { conversationId: e.conversationId };
}

let ablyRest: Promise<import("ably").Rest> | null = null;
function ably() {
  ablyRest ??= import("ably").then(({ Rest }) => new Rest({ key: process.env.ABLY_API_KEY! }));
  return ablyRest;
}

async function publishToAbly(e: RealtimeEvent) {
  try {
    await (await ably()).batchPublish({
      channels: e.users.map((u) => ablyChannel(e.ws, u)),
      messages: [{ name: e.type, data: JSON.stringify(wirePayload(e)) }],
    });
  } catch (err) {
    log("warn", "realtime_ably_publish_failed", { type: e.type, error: err instanceof Error ? err.message : String(err) });
  }
}

/** A token request letting this member subscribe to their own channel only (1 hour). */
export async function ablyTokenRequest(ws: string, userId: string) {
  return (await ably()).auth.createTokenRequest({
    clientId: userId,
    capability: { [ablyChannel(ws, userId)]: ["subscribe"] },
    ttl: 60 * 60 * 1000,
  });
}

/** Runs after the response is sent (so after the request's writes committed); immediately outside a request. */
function afterResponse(fn: () => Promise<void>) {
  try {
    after(fn);
  } catch {
    void fn();
  }
}

export async function publish(db: Db, event: RealtimeEvent) {
  if (!event.users.length) return;
  if (realtimeTransport() === "ably") {
    afterResponse(() => publishToAbly(event));
    return;
  }
  if (realtimeTransport() === "off") return;
  const payload = JSON.stringify(event);
  if (payload.length > 7500) {
    // pg_notify payloads are limited to 8000 bytes; split recipients if ever needed.
    const half = Math.ceil(event.users.length / 2);
    await publish(db, { ...event, users: event.users.slice(0, half) } as RealtimeEvent);
    await publish(db, { ...event, users: event.users.slice(half) } as RealtimeEvent);
    return;
  }
  await db.$executeRaw`SELECT pg_notify(${CHANNEL}, ${payload})`;
}

type Listener = (e: RealtimeEvent) => void;

class Hub {
  private subs = new Map<string, Set<Listener>>();
  private client: Client | null = null;
  private connecting: Promise<void> | null = null;
  private retry = 0;

  subscribe(userId: string, fn: Listener): () => void {
    let set = this.subs.get(userId);
    if (!set) this.subs.set(userId, (set = new Set()));
    set.add(fn);
    void this.ensure();
    return () => {
      set!.delete(fn);
      if (!set!.size) this.subs.delete(userId);
    };
  }

  get size() {
    let n = 0;
    for (const s of this.subs.values()) n += s.size;
    return n;
  }

  /** Resolves once the LISTEN connection is active. */
  ensure(): Promise<void> {
    if (this.client) return Promise.resolve();
    if (this.connecting) return this.connecting;
    this.connecting = (async () => {
      const client = new Client({ connectionString: runtimeDatabaseUrl(), options: "-c timezone=UTC" });
      client.on("notification", (msg) => {
        if (msg.channel !== CHANNEL || !msg.payload) return;
        let e: RealtimeEvent;
        try {
          e = JSON.parse(msg.payload) as RealtimeEvent;
        } catch {
          return;
        }
        for (const uid of e.users) for (const fn of this.subs.get(uid) ?? []) fn(e);
      });
      client.on("error", (err) => {
        log("warn", "realtime_listener_error", { error: err.message });
        this.reset();
      });
      client.on("end", () => this.reset());
      try {
        await client.connect();
        await client.query(`LISTEN ${CHANNEL}`);
        this.client = client;
        this.retry = 0;
      } catch (err) {
        log("warn", "realtime_listener_connect_failed", { error: (err as Error).message });
        client.end().catch(() => {});
        this.scheduleReconnect();
      } finally {
        this.connecting = null;
      }
    })();
    return this.connecting;
  }

  private reset() {
    if (this.client) this.client.end().catch(() => {});
    this.client = null;
    if (this.subs.size) this.scheduleReconnect();
  }

  private scheduleReconnect() {
    const delay = Math.min(30_000, 500 * 2 ** this.retry++);
    setTimeout(() => {
      if (this.subs.size) void this.ensure();
    }, delay);
  }
}

const g = globalThis as unknown as { __iscHub?: Hub };
export const hub: Hub = g.__iscHub ?? (g.__iscHub = new Hub());

/** Server-Sent Events response streaming the actor's realtime events. */
export function sseResponse(actorId: string, workspaceId: string, signal: AbortSignal): Response {
  // Serverless hosts can't hold a LISTEN connection or long-lived streams through a
  // transaction pooler. REALTIME=off answers 204, which tells EventSource not to
  // reconnect; the client then relies on its polling fallback.
  if (realtimeTransport() !== "sse") return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
  const enc = new TextEncoder();
  let unsubscribe = () => {};
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (chunk: string) => {
        try {
          controller.enqueue(enc.encode(chunk));
        } catch {
          /* stream closed */
        }
      };
      // Tell EventSource to retry after 3 s if the connection drops.
      send(`retry: 3000\n\n`);
      unsubscribe = hub.subscribe(actorId, (e) => {
        if (e.ws !== workspaceId) return;
        send(`event: ${e.type}\ndata: ${JSON.stringify(wirePayload(e))}\n\n`);
      });
      await hub.ensure();
      send(`event: ready\ndata: {}\n\n`);
      heartbeat = setInterval(() => send(`: keep-alive\n\n`), 25_000);
      signal.addEventListener("abort", () => {
        clearInterval(heartbeat);
        unsubscribe();
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      });
    },
    cancel() {
      clearInterval(heartbeat);
      unsubscribe();
    },
  });
  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "private, no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  });
}
