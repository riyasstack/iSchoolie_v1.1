/**
 * One-time setup of an empty database, after migrations: creates the live workspace (the one
 * network everyone signs in to) when there isn't one. A database restored from the old app
 * already has one, and this changes nothing there. Runs as the owner role, like migrations.
 *
 *   pnpm --filter @ischoolie/api db:bootstrap
 */
import { Client } from "pg";

async function main() {
  const url = process.env.MIGRATION_DATABASE_URL;
  if (!url) {
    console.error("Set MIGRATION_DATABASE_URL (the owner role). Run pnpm setup for local development.");
    process.exit(1);
  }
  const client = new Client({ connectionString: url, application_name: "ischoolie-bootstrap" });
  try {
    await client.connect();
    const { rows } = await client.query<{ id: string }>("SELECT rls.ensure_live_workspace() AS id");
    console.log(`Live workspace ready: ${rows[0]?.id}`);
  } catch (e) {
    // Never print the URL: it contains the owner's password.
    console.error(`Bootstrap failed: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  } finally {
    await client.end().catch(() => undefined);
  }
}

void main();
