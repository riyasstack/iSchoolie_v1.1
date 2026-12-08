// Runs a second dev server in live mode on port 3001, with its own build directory so it can run
// beside the demo server on :3000. Variables already set in the environment take precedence
// over .env, so APP_MODE here wins.
//
// Sign-in uses WorkOS (WORKOS_* in .env). With --fake-workos — as the Playwright "live" project
// runs it — or when WORKOS_CLIENT_ID isn't set, it uses a local WorkOS stand-in instead
// (scripts/fake-workos.mjs on :4455, accounts kept in memory), so no real accounts are created.
import "dotenv/config";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { startFakeWorkOS } from "./fake-workos.mjs";

const port = process.env.PORT ?? "3001";
const env = { ...process.env, APP_MODE: "live", NEXT_DIST_DIR: process.env.NEXT_DIST_DIR ?? ".next-live" };
if (process.argv.includes("--fake-workos") || !process.env.WORKOS_CLIENT_ID) {
  const workos = await startFakeWorkOS({
    port: Number(process.env.FAKE_WORKOS_PORT ?? 4455),
    signOutUri: `http://localhost:${port}/home`,
    appUrl: `http://localhost:${port}/home`,
    accessTtlSeconds: Number(process.env.FAKE_WORKOS_ACCESS_TTL ?? 300),
  });
  Object.assign(env, workos.env, {
    // A fresh secret per run: sessions from an earlier run simply end.
    WORKOS_COOKIE_PASSWORD: randomBytes(32).toString("base64url"),
    NEXT_PUBLIC_WORKOS_REDIRECT_URI: `http://localhost:${port}/auth/callback`,
  });
  console.log(`[dev-live] sign-in goes to the local WorkOS stand-in at ${workos.url} — not WorkOS`);
}
const child = spawn("npx", ["next", "dev", "--port", port], { stdio: "inherit", shell: process.platform === "win32", env });
child.on("exit", (code) => process.exit(code ?? 0));
