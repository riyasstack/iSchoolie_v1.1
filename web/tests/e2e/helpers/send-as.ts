/**
 * Sends a direct message — or, with the text "--typing", a typing signal — as a seeded account
 * from outside the browser (used by the realtime browser tests).
 * Usage: tsx tests/e2e/helpers/send-as.ts <workspaceId> <conversationId> <handle> <text|--typing>
 */
import "dotenv/config";
import { prisma } from "../../../src/server/database/db";
import { sendMessage, typing } from "../../../src/server/services/messages";

async function main() {
  const [workspaceId, conversationId, handle, text] = process.argv.slice(2);
  const u = await prisma.user.findUniqueOrThrow({ where: { workspaceId_handleLower: { workspaceId, handleLower: handle.toLowerCase() } } });
  const ctx = { mode: "demo" as const, actor: { id: u.id, handle: u.handle }, workspace: { id: workspaceId, kind: "DEMO" as const, createdAt: new Date(), expiresAt: null }, capabilities: { switchActor: false, resetWorkspace: false } };
  if (text === "--typing") await typing(ctx, conversationId);
  else await sendMessage(ctx, conversationId, { text, mediaIds: [], sharedPostId: null, clientKey: `e2e${Date.now()}${Math.random().toString(36).slice(2, 8)}` });
  await prisma.$disconnect();
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
