// Creates .env for local development, with a fresh random password for every service, and
// .env.demo, the few settings that turn the API into demo mode (pnpm --filter @ischoolie/api dev:demo).
// Usage: pnpm setup
//
// It never changes what an existing .env says: the passwords in it are already baked into your
// local database. An .env from before demo mode (Phase 4) only gets the demo lines added. To start
// over, stop the services (pnpm db:down), delete the Docker volumes yourself
// (docker volume rm ischoolie_pgdata ischoolie_valkeydata) and .env, then run this again.
import { randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const target = join(root, process.argv[2] ?? ".env");
const demoTarget = `${target}.demo`;

// 32 random bytes, URL-safe, so they can go straight into connection URLs.
const secret = () => randomBytes(32).toString("base64url");
const pgPort = process.env.POSTGRES_PORT ?? "5432";
const valkeyPort = process.env.VALKEY_PORT ?? "6379";

const privateFile = (file) => {
  try {
    chmodSync(file, 0o600);
  } catch {
    // Windows has no Unix permissions; the file stays private to your user folder.
  }
};

const demoLines = (demoSeed, owner, port) => `
# ---- demo mode (Phase 4): fictional demo workspaces in their own database, ischoolie_demo
# ischoolie_demo_seed fills and deletes them; it can connect to the demo database only.
DEMO_SEED_DB_PASSWORD=${demoSeed}
DEMO_MIGRATION_DATABASE_URL=postgresql://ischoolie_owner:${owner}@127.0.0.1:${port}/ischoolie_demo
`;

/** .env.demo: read after .env by "dev:demo", so these win. */
function writeDemoFile(env) {
  if (existsSync(demoTarget)) return;
  const v = (name) => env.split(/\r?\n/).find((line) => line.startsWith(`${name}=`))?.slice(name.length + 1) ?? "";
  const port = v("POSTGRES_PORT") || pgPort;
  writeFileSync(
    demoTarget,
    `# Demo mode settings, read after .env by "pnpm --filter @ischoolie/api dev:demo". Never commit this file.
APP_MODE=demo
PORT=3001
DATABASE_URL=postgresql://ischoolie_app:${v("APP_DB_PASSWORD")}@127.0.0.1:${port}/ischoolie_demo
DEMO_SEED_DATABASE_URL=postgresql://ischoolie_demo_seed:${v("DEMO_SEED_DB_PASSWORD")}@127.0.0.1:${port}/ischoolie_demo
`,
    { encoding: "utf8", flag: "wx" },
  );
  privateFile(demoTarget);
  console.log(`Created ${demoTarget}.`);
}

if (existsSync(target)) {
  const env = readFileSync(target, "utf8");
  if (/^DEMO_SEED_DB_PASSWORD=/m.test(env)) {
    console.log(`${target} already exists, so nothing was changed.`);
  } else {
    const owner = /^OWNER_DB_PASSWORD=(.*)$/m.exec(env)?.[1] ?? "";
    const port = /^POSTGRES_PORT=(.*)$/m.exec(env)?.[1] ?? pgPort;
    appendFileSync(target, demoLines(secret(), owner, port));
    console.log(`Added the demo mode settings to ${target} (nothing else changed).`);
    console.log("Your local database was made before demo mode: see api/README.md, \"Demo mode\", to add it.");
  }
  writeDemoFile(readFileSync(target, "utf8"));
  process.exit(0);
}

const pg = { superuser: secret(), owner: secret(), app: secret() };
const valkey = secret();

const text = `# Local development settings, made by "pnpm setup" on ${new Date().toISOString().slice(0, 10)}.
# Never commit this file. Each password is random and only works on this computer.

# ---- docker-compose.yml (PostgreSQL and Valkey)
POSTGRES_PASSWORD=${pg.superuser}
OWNER_DB_PASSWORD=${pg.owner}
APP_DB_PASSWORD=${pg.app}
VALKEY_PASSWORD=${valkey}
POSTGRES_PORT=${pgPort}
VALKEY_PORT=${valkeyPort}

# ---- api/ (pnpm --filter @ischoolie/api dev)
NODE_ENV=development
HOST=127.0.0.1
PORT=3000
# The API connects as the restricted app role, never as the owner.
DATABASE_URL=postgresql://ischoolie_app:${pg.app}@127.0.0.1:${pgPort}/ischoolie
DATABASE_OWNER_ROLE=ischoolie_owner
# Migrations only (Phase 2): the role that owns the tables.
MIGRATION_DATABASE_URL=postgresql://ischoolie_owner:${pg.owner}@127.0.0.1:${pgPort}/ischoolie
VALKEY_URL=redis://default:${valkey}@127.0.0.1:${valkeyPort}
# Web addresses allowed to call the API from a browser (the Expo web dev server).
CORS_ORIGINS=http://localhost:8081

# ---- sign-in (Phase 3): WorkOS AuthKit, staging environment
# Copy these two from the WorkOS dashboard (Staging > API Keys). The API won't start until you do.
WORKOS_CLIENT_ID=replace-with-your-workos-staging-client-id
WORKOS_API_KEY=replace-with-your-workos-staging-api-key
# Add this exact address to the WorkOS dashboard (Staging > Redirects).
WORKOS_REDIRECT_URI=http://localhost:3000/v1/auth/callback
# Where people land after signing in on the web (must be one of CORS_ORIGINS).
WEB_APP_URL=http://localhost:8081
# The only addresses an app sign-in may return to (comma-separated, exact).
APP_REDIRECT_URIS=ischoolie://auth,http://localhost:8081/auth/app
# Only on a server behind Cloudflare: take visitors' addresses from CF-Connecting-IP.
TRUST_CLOUDFLARE=false
${demoLines(secret(), pg.owner, pgPort)}`;

writeFileSync(target, text, { encoding: "utf8", flag: "wx" });
privateFile(target);
console.log(`Created ${target} with new random passwords.`);
writeDemoFile(text);
console.log('Next: "pnpm db:up" to start PostgreSQL and Valkey.');
