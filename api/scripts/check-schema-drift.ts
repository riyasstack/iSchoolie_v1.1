/**
 * Fails when src/db/schema.ts and the migrations in drizzle/ disagree, i.e. someone changed the
 * schema without generating a migration (or the other way round). No database needed: it runs
 * drizzle-kit generate on a throwaway copy of drizzle/ and checks that nothing new comes out.
 *
 *   pnpm --filter @ischoolie/api db:check
 */
import { spawnSync } from "node:child_process";
import { cpSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const api = join(__dirname, "..");
const copy = ".drizzle-drift"; // relative: drizzle-kit mishandles absolute Windows paths
const sqlFiles = () => readdirSync(join(api, copy)).filter((f) => f.endsWith(".sql")).length;

rmSync(join(api, copy), { recursive: true, force: true });
cpSync(join(api, "drizzle"), join(api, copy), { recursive: true });
try {
  const before = sqlFiles();
  const bin = join(api, "node_modules", "drizzle-kit", "bin.cjs");
  const r = spawnSync(process.execPath, [bin, "generate", "--dialect=postgresql", "--schema=./src/db/schema.ts", `--out=./${copy}`, "--name=drift"], {
    cwd: api,
    encoding: "utf8",
  });
  if (r.status !== 0) {
    // A fixed format string: drizzle-kit's output is printed as data, never read as a format.
    console.error("drizzle-kit generate failed:\n%s\n%s", r.stdout, r.stderr);
    process.exit(1);
  }
  if (sqlFiles() !== before) {
    console.error("src/db/schema.ts and drizzle/ disagree. Generate a migration: pnpm --filter @ischoolie/api db:generate --name=<what-changed>");
    process.exit(1);
  }
  console.log("Schema and migrations agree.");
} finally {
  rmSync(join(api, copy), { recursive: true, force: true });
}
