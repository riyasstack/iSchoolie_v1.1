/**
 * drizzle-kit settings. Schema changes: edit src/db/schema.ts, then
 *   pnpm --filter @ischoolie/api db:generate --name=<what-changed>
 * which writes a new SQL file in drizzle/. Apply with db:migrate (as the owner role).
 * Migrations only add or are reversible: never drop or rename a column in the same release as the
 * code that stops using it.
 */
import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema.ts",
  out: "./drizzle",
  schemaFilter: ["public"],
  breakpoints: true,
  strict: true,
  verbose: true,
  // Only for commands that talk to a database (generate doesn't). Always the owner role.
  dbCredentials: { url: process.env.MIGRATION_DATABASE_URL ?? "" },
});
