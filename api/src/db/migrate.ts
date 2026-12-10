/**
 * Applies pending migrations from api/drizzle/, as the owner role and never as anything else.
 *
 *   pnpm --filter @ischoolie/api db:migrate          (development, reads ../.env)
 *   pnpm --filter @ischoolie/api db:migrate:demo     the demo database (DEMO_MIGRATION_DATABASE_URL)
 *   node dist/db/migrate.js                           (servers, after a backup: Phase 9)
 *
 * Needs MIGRATION_DATABASE_URL (the ischoolie_owner role) and DATABASE_OWNER_ROLE. All pending
 * migrations run in one transaction: either all of them apply or none does. A lock stops two
 * deploys from migrating at the same time. The API itself never runs migrations.
 */
import { join } from "node:path";
import { Client } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

export const MIGRATIONS_FOLDER = join(__dirname, "..", "..", "drizzle");
const LOCK_KEY = "ischoolie-migrations";

export async function runMigrations(url: string, ownerRole: string): Promise<string[]> {
  const client = new Client({ connectionString: url, application_name: "ischoolie-migrate" });
  await client.connect();
  try {
    const who = await client.query<{ role: string }>("SELECT current_user AS role");
    if (who.rows[0]?.role !== ownerRole) {
      throw new Error(`Migrations must run as ${ownerRole}, not ${who.rows[0]?.role ?? "unknown"}.`);
    }
    await client.query("SELECT pg_advisory_lock(hashtext($1))", [LOCK_KEY]);
    try {
      const before = await appliedMigrations(client);
      await migrate(drizzle({ client }), { migrationsFolder: MIGRATIONS_FOLDER, migrationsSchema: "drizzle", migrationsTable: "__drizzle_migrations" });
      const after = await appliedMigrations(client);
      return after.slice(before.length);
    } finally {
      await client.query("SELECT pg_advisory_unlock(hashtext($1))", [LOCK_KEY]);
    }
  } finally {
    await client.end();
  }
}

/** Hashes of applied migrations, oldest first (empty before the first run). */
async function appliedMigrations(client: Client): Promise<string[]> {
  const exists = await client.query("SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS ok");
  if (!exists.rows[0]?.ok) return [];
  const { rows } = await client.query<{ hash: string }>('SELECT hash FROM drizzle."__drizzle_migrations" ORDER BY created_at');
  return rows.map((r) => r.hash);
}

async function main() {
  // --demo: the demo database (same migrations, its own URL), for demo mode.
  const demo = process.argv.includes("--demo");
  const name = demo ? "DEMO_MIGRATION_DATABASE_URL" : "MIGRATION_DATABASE_URL";
  const url = process.env[name];
  const owner = process.env.DATABASE_OWNER_ROLE;
  if (!url || !owner) {
    console.error(`Set ${name} (the owner role) and DATABASE_OWNER_ROLE. Run pnpm setup for local development.`);
    process.exit(1);
  }
  try {
    const applied = await runMigrations(url, owner);
    console.log(applied.length ? `Applied ${applied.length} migration(s).` : "Nothing to apply: the database is up to date.");
  } catch (e) {
    // Never print the URL: it contains the owner's password. The database's own error (the
    // "cause") says what went wrong; Drizzle's message only shows the failing SQL.
    const cause = e instanceof Error && e.cause instanceof Error ? e.cause.message : null;
    console.error(`Migration failed: ${cause ?? (e instanceof Error ? e.message : String(e))}`);
    process.exit(1);
  }
}

if (require.main === module) void main();
