/**
 * Scratch databases for tests and tooling. Each one is created by the superuser and prepared with
 * docker/postgres/database.sql, exactly like the real database, then dropped afterwards.
 */
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "pg";

const repo = join(__dirname, "..", "..", "..");
/** The old app's migration history: what the database looks like today. */
export const LEGACY_MIGRATIONS_DIR = join(repo, "web", "prisma", "migrations");
export const DATABASE_SQL = join(repo, "docker", "postgres", "database.sql");

export function legacyMigrations(): { name: string; sql: string }[] {
  return readdirSync(LEGACY_MIGRATIONS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort()
    .map((name) => ({ name, sql: readFileSync(join(LEGACY_MIGRATIONS_DIR, name, "migration.sql"), "utf8") }));
}

/** The same server and credentials, another database. */
export function onDatabase(url: string, database: string): string {
  const u = new URL(url);
  u.pathname = `/${database}`;
  return u.toString();
}

export async function runSql(url: string, sql: string): Promise<void> {
  const c = new Client({ connectionString: url });
  await c.connect();
  try {
    await c.query(sql);
  } finally {
    await c.end();
  }
}

/** Creates an empty database prepared like the real one. Returns its name. */
export async function createScratchDatabase(superuserUrl: string, prefix = "scratch"): Promise<string> {
  const name = `${prefix}_${randomBytes(5).toString("hex")}`;
  await runSql(superuserUrl, `CREATE DATABASE ${name}`);
  await runSql(onDatabase(superuserUrl, name), readFileSync(DATABASE_SQL, "utf8"));
  return name;
}

export async function dropScratchDatabase(superuserUrl: string, name: string): Promise<void> {
  if (!/^[a-z0-9_]+$/.test(name)) throw new Error("unexpected database name");
  await runSql(superuserUrl, `DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
}

/** Applies the old app's migrations in order, as the given role (the owner, like production). */
export async function applyLegacyMigrations(url: string): Promise<void> {
  for (const m of legacyMigrations()) {
    try {
      await runSql(url, m.sql);
    } catch (e) {
      throw new Error(`legacy migration ${m.name} failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}
