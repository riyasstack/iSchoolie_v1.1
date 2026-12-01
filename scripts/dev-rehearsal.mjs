// Live-mode server on :3002 against the migration rehearsal's target database
// (npm run migrate:rehearse), for tests/e2e/migration-rehearsal.spec.ts. Sign-in goes to the
// local WorkOS stand-in holding the accounts the rehearsal imported (.data/rehearsal/workos.json),
// on :4456. Own build directory so it runs beside the demo (:3000) and live (:3001) servers.
//
//   node scripts/dev-rehearsal.mjs          next dev
//   node scripts/dev-rehearsal.mjs --prod   next build, then next start (no hot reload; the
//                                           same build path as production)
import "dotenv/config";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { startFakeWorkOS } from "./fake-workos.mjs";

const prod = process.argv.includes("--prod");
const base = new URL(process.env.DATABASE_URL ?? "postgresql://ischoolie:ischoolie@127.0.0.1:54329/ischoolie");
base.pathname = "/ischoolie_rehearsal_target";
const port = process.env.REHEARSAL_PORT ?? "3002";
const workos = await startFakeWorkOS({
  port: 4456,
  stateFile: ".data/rehearsal/workos.json",
  signOutUri: `http://localhost:${port}/home`,
  appUrl: `http://localhost:${port}/home`,
});
const env = {
  ...process.env,
  ...workos.env,
  APP_MODE: "live",
  DATABASE_URL: base.toString(),
  NEXT_DIST_DIR: prod ? ".next-rehearsal-prod" : ".next-rehearsal",
  WORKOS_COOKIE_PASSWORD: randomBytes(32).toString("base64url"),
  // NEXT_PUBLIC_* values are fixed at build time, so build and start use the same one.
  NEXT_PUBLIC_WORKOS_REDIRECT_URI: `http://localhost:${port}/auth/callback`,
  STORAGE_DRIVER: "db",
};
const run = (args) =>
  new Promise((resolve) => {
    const child = spawn("npx", ["next", ...args], { stdio: "inherit", shell: process.platform === "win32", env });
    child.on("exit", (code) => resolve(code ?? 0));
  });
if (prod) {
  const built = await run(["build"]);
  if (built !== 0) process.exit(built);
  process.exit(await run(["start", "--port", port]));
}
process.exit(await run(["dev", "--port", port]));
