// Creates .env for local development, with a fresh random password for every service.
// Usage: pnpm setup
//
// It never overwrites an existing .env: the passwords in it are already baked into your local
// database. To start over, stop the services (pnpm db:down), delete the Docker volumes yourself
// (docker volume rm ischoolie_pgdata ischoolie_valkeydata) and .env, then run this again.
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const target = join(root, process.argv[2] ?? ".env");

if (existsSync(target)) {
  console.log(`${target} already exists, so nothing was changed.`);
  process.exit(0);
}

// 32 random bytes, URL-safe, so they can go straight into connection URLs.
const secret = () => randomBytes(32).toString("base64url");
const pg = { superuser: secret(), owner: secret(), app: secret() };
const valkey = secret();
const pgPort = process.env.POSTGRES_PORT ?? "5432";
const valkeyPort = process.env.VALKEY_PORT ?? "6379";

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
`;

writeFileSync(target, text, { encoding: "utf8", flag: "wx" });
try {
  chmodSync(target, 0o600);
} catch {
  // Windows has no Unix permissions; the file stays private to your user folder.
}
console.log(`Created ${target} with new random passwords.`);
console.log('Next: "pnpm db:up" to start PostgreSQL and Valkey.');
