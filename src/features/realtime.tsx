"use client";
/**
 * Browser side of realtime. The server says which transport it uses (session.realtime):
 *  - "ably": a websocket to Ably, subscribed to this member's private channel only (token from
 *    /api/realtime/token, renewed automatically). Works on Vercel.
 *  - "sse":  one EventSource per tab on /api/stream (self-hosted, LISTEN/NOTIFY).
 *  - "off":  nothing; screens poll.
 * Events carry ids only; they invalidate cached queries (which re-fetch through the authorized
 * API) and are re-broadcast as a window event for screens that hold local state (open chats,
 * typing indicators). While disconnected, screens fall back to their polling intervals.
 */
import { useEffect, useSyncExternalStore } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { get } from "@/lib/api";
import { useSession } from "@/components/providers";

export const REALTIME_EVENT = "isc:realtime";
export type RealtimeDetail = { type: string; conversationId?: string; from?: string };

let connected = false;
const listeners = new Set<() => void>();
function setConnected(v: boolean) {
  if (connected === v) return;
  connected = v;
  if (typeof document !== "undefined") document.documentElement.dataset.realtime = v ? "connected" : "disconnected";
  listeners.forEach((l) => l());
}
function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function useRealtimeConnected(): boolean {
  return useSyncExternalStore(subscribe, () => connected, () => false);
}

function dispatch(qc: QueryClient, type: string, raw: unknown) {
  let data: { conversationId?: string; from?: string } = {};
  try {
    data = typeof raw === "string" ? JSON.parse(raw || "{}") : ((raw as typeof data) ?? {});
  } catch {
    /* ignore malformed */
  }
  window.dispatchEvent(new CustomEvent<RealtimeDetail>(REALTIME_EVENT, { detail: { type, ...data } }));
  if (type === "typing") return;
  qc.invalidateQueries({ queryKey: ["badges"] });
  if (type === "notification") {
    qc.invalidateQueries({ queryKey: ["notifications"] });
    qc.invalidateQueries({ queryKey: ["follow-requests"] });
    return;
  }
  qc.invalidateQueries({ queryKey: ["conversations"] });
  if (data.conversationId) qc.invalidateQueries({ queryKey: ["conversation", data.conversationId] });
}

const TYPES = ["message", "conversation", "read", "typing", "notification"] as const;

export function RealtimeBridge() {
  const qc = useQueryClient();
  const s = useSession();
  const transport = s.realtime;
  const channel = `isc:${s.workspace.id}:${s.actor.id}`;

  useEffect(() => {
    if (transport !== "sse" || typeof EventSource === "undefined") return;
    const es = new EventSource("/api/stream");
    es.addEventListener("ready", () => setConnected(true));
    es.addEventListener("error", () => setConnected(false));
    const handlers = TYPES.map((t) => [t, (ev: MessageEvent) => dispatch(qc, t, ev.data)] as const);
    for (const [t, h] of handlers) es.addEventListener(t, h as EventListener);
    return () => {
      for (const [t, h] of handlers) es.removeEventListener(t, h as EventListener);
      es.close();
      setConnected(false);
    };
  }, [qc, transport]);

  useEffect(() => {
    if (transport !== "ably") return;
    let closed = false;
    let client: import("ably").Realtime | null = null;
    void import("ably").then(({ Realtime }) => {
      if (closed) return;
      client = new Realtime({
        authCallback: (_params, cb) => {
          get<import("ably").TokenRequest>("/realtime/token")
            .then((tr) => cb(null, tr))
            .catch((e) => cb(e instanceof Error ? e.message : "token request failed", null));
        },
        echoMessages: false,
        closeOnUnload: true,
      });
      client.connection.on((change) => setConnected(change.current === "connected"));
      void client.channels.get(channel).subscribe((msg) => {
        if (msg.name && (TYPES as readonly string[]).includes(msg.name)) dispatch(qc, msg.name, msg.data);
      });
    });
    return () => {
      closed = true;
      client?.close();
      setConnected(false);
    };
  }, [qc, transport, channel]);

  return null;
}
