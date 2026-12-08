/**
 * Gives or removes iSchoolie platform staff access (institution verification) for a live account.
 * There is deliberately no way to do this from the app.
 *
 *   npm run platform:grant -- <handle> reviewer|admin|none
 */
import "dotenv/config";
import { prisma } from "../src/server/database/db";

async function main() {
  const [handle, role] = [process.argv[2]?.replace(/^@/, "").toLowerCase(), process.argv[3]?.toLowerCase()];
  if (!handle || !["reviewer", "admin", "none"].includes(role ?? "")) throw new Error("Usage: npm run platform:grant -- <handle> reviewer|admin|none");
  const user = await prisma.user.findFirst({ where: { handleLower: handle, workspace: { kind: "LIVE" } } });
  if (!user) throw new Error(`No live account @${handle}.`);
  if (role === "none") await prisma.platformGrant.deleteMany({ where: { userId: user.id } });
  else {
    const r = role === "admin" ? "ADMIN" : "REVIEWER";
    await prisma.platformGrant.upsert({ where: { userId: user.id }, create: { workspaceId: user.workspaceId, userId: user.id, role: r }, update: { role: r } });
  }
  await prisma.auditEvent.create({ data: { workspaceId: user.workspaceId, actorId: "system", action: "platform.grant", targetType: "user", targetId: user.id, summary: `Platform role set to ${role}` } });
  console.log(`@${user.handle}: ${role}`);
}

main()
  .catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
