/**
 * Builds the Expo app (../mobile) for the browser and puts it in public/app, so the website
 * serves it at /app on its own address. Same address = the app can use the site's sign-in
 * cookie and call /api directly. next.config.ts sends every /app page to public/app/index.html.
 *
 * Runs in `npm run vercel-build`. On Vercel the Root Directory is "web", and the build can
 * read ../mobile because "Include files outside the root directory" is on (Vercel's default).
 */
import { spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const mobile = path.resolve(web, "../mobile");
const out = path.join(web, "public/app");

function run(cmd, args, cwd) {
  console.log(`> ${cmd} ${args.join(" ")}  (in ${path.relative(web, cwd) || "."})`);
  // Windows runs npm/npx through the shell; the arguments here are fixed, never user input.
  const r = process.platform === "win32" ? spawnSync([cmd, ...args].map((a) => `"${a}"`).join(" "), { cwd, stdio: "inherit", shell: true }) : spawnSync(cmd, args, { cwd, stdio: "inherit" });
  if (r.status !== 0) process.exit(r.status ?? 1);
}

if (!existsSync(path.join(mobile, "package.json"))) {
  console.error(`The Expo app was not found at ${mobile}. On Vercel, turn on "Include files outside the root directory in the Build Step" (Project Settings > Build and Deployment).`);
  process.exit(1);
}
if (!existsSync(path.join(mobile, "node_modules/expo"))) run("npm", ["ci", "--no-audit", "--no-fund"], mobile);

rmSync(out, { recursive: true, force: true });
run("npx", ["expo", "export", "--platform", "web", "--output-dir", out], mobile);
