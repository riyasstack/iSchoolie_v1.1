/**
 * Rebuilds the Drizzle schema from today's database design without touching any real database:
 * a scratch database gets the old app's 11 migrations (web/prisma/migrations) as the owner role,
 * then drizzle-kit pull reads it. Used once in Phase 2; kept so the result can be reproduced.
 *
 *   TEST_SUPERUSER_DATABASE_URL=… TEST_OWNER_DATABASE_URL=… pnpm exec tsx scripts/pull-legacy-schema.ts <relative-out-dir>
 *
 * Then by hand, as done in Phase 2: empty-string defaults come out as .default(') (a drizzle-kit
 * bug) and need fixing to .default(''); bytea needs the custom type; every table needs
 * .enableRLS(); and relations.ts must not be used (its composite keys are wrong).
 */
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { applyLegacyMigrations, createScratchDatabase, dropScratchDatabase, onDatabase } from "../test/support/databases";

async function main() {
  const superuser = process.env.TEST_SUPERUSER_DATABASE_URL;
  const owner = process.env.TEST_OWNER_DATABASE_URL;
  const out = process.argv[2];
  if (!superuser || !owner || !out) throw new Error("Set TEST_SUPERUSER_DATABASE_URL and TEST_OWNER_DATABASE_URL, and pass an output folder.");

  const name = await createScratchDatabase(superuser, "legacy_copy");
  try {
    const ownerUrl = onDatabase(owner, name);
    await applyLegacyMigrations(ownerUrl);
    // Node runs drizzle-kit directly: no shell, so nothing in the URL is ever interpreted.
    const bin = join(__dirname, "..", "node_modules", "drizzle-kit", "bin.cjs");
    const r = spawnSync(process.execPath, [bin, "pull", "--dialect=postgresql", `--url=${ownerUrl}`, `--out=${out}`, "--schemaFilters=public", "--breakpoints"], {
      stdio: "inherit",
      cwd: join(__dirname, ".."),
    });
    if (r.status !== 0) throw new Error(`drizzle-kit pull failed (${r.status})`);
  } finally {
    await dropScratchDatabase(superuser, name);
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
