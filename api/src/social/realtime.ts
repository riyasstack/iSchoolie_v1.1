/**
 * Live updates ("you have a new message"). The old app sent these through Ably or Postgres
 * NOTIFY; the new API gets Socket.IO in Phase 6. Until then this records nothing and the apps
 * keep polling, as the phone app already does.
 */
export type RealtimeEvent =
  | { type: "notification"; ws: string; users: string[] }
  | { type: "message" | "conversation" | "read"; ws: string; users: string[]; conversationId: string }
  | { type: "typing"; ws: string; users: string[]; conversationId: string; from: string };

export async function publish(_event: RealtimeEvent): Promise<void> {
  // Phase 6: Socket.IO, ids only.
}
