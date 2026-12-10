/**
 * "Change no tables or data": the new migrations (api/drizzle) must build exactly the tables the
 * old app's 11 migrations (web/prisma/migrations) build. Two scratch databases, one each way,
 * compared column by column, constraint by constraint, index by index. Row-level security,
 * policies and the new guard triggers are expected to differ (that is what Phase 2 adds); none of
 * the old triggers may go missing. New tables (Phase 3 on) are left out of the comparison: they
 * add to the old ones and change none. Needs TEST_SUPERUSER_DATABASE_URL and TEST_OWNER_DATABASE_URL.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";
import { runMigrations } from "../src/db/migrate";
import { applyLegacyMigrations, createScratchDatabase, dropScratchDatabase, onDatabase } from "./support/databases";

const SUPER = process.env.TEST_SUPERUSER_DATABASE_URL;
const OWNER = process.env.TEST_OWNER_DATABASE_URL;

/** Tables the old app never had (added from Phase 3 on). */
const NEW_TABLES = ["ApiSession", "AccountPrivate", "GuardianConsentRequest", "AccountConsent"];
const onNewTable = (row: string) => NEW_TABLES.some((t) => row.startsWith(`${t}.`) || row.startsWith(`${t} `) || row.includes(`ON public."${t}"`));

const QUERIES = {
  columns: `SELECT cl.relname || '.' || a.attname || ' #' || a.attnum || ' ' || format_type(a.atttypid, a.atttypmod)
              || CASE WHEN a.attnotnull THEN ' not null' ELSE '' END || ' storage=' || a.attstorage::text
              || coalesce(' default ' || pg_get_expr(d.adbin, d.adrelid), '') AS x
              FROM pg_attribute a JOIN pg_class cl ON cl.oid = a.attrelid JOIN pg_namespace n ON n.oid = cl.relnamespace
              LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
             WHERE n.nspname = 'public' AND cl.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped`,
  constraints: `SELECT cl.relname || ' ' || con.conname || ' ' || pg_get_constraintdef(con.oid) AS x
                  FROM pg_constraint con JOIN pg_class cl ON cl.oid = con.conrelid JOIN pg_namespace n ON n.oid = cl.relnamespace
                 WHERE n.nspname = 'public'`,
  indexes: `SELECT indexdef AS x FROM pg_indexes WHERE schemaname = 'public'`,
  enums: `SELECT t.typname || ': ' || string_agg(e.enumlabel, ',' ORDER BY e.enumsortorder) AS x
            FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid JOIN pg_namespace n ON n.oid = t.typnamespace
           WHERE n.nspname = 'public' GROUP BY t.typname`,
  extensions: `SELECT extname AS x FROM pg_extension`,
  triggers: `SELECT pg_get_triggerdef(oid) AS x FROM pg_trigger WHERE NOT tgisinternal`,
} as const;

async function fingerprint(url: string): Promise<Record<keyof typeof QUERIES, string[]>> {
  const c = new Client({ connectionString: url });
  await c.connect();
  try {
    const out = {} as Record<keyof typeof QUERIES, string[]>;
    for (const [k, q] of Object.entries(QUERIES) as [keyof typeof QUERIES, string][]) {
      out[k] = (await c.query<{ x: string }>(q)).rows.map((r) => r.x).sort();
    }
    return out;
  } finally {
    await c.end();
  }
}

describe.skipIf(!SUPER || !OWNER)("the new migrations build the same tables as the old ones", () => {
  let legacy = "";
  let current = "";
  let before: Awaited<ReturnType<typeof fingerprint>>;
  let after: Awaited<ReturnType<typeof fingerprint>>;
  let newTables = new Set<string>();

  beforeAll(async () => {
    legacy = await createScratchDatabase(SUPER!, "legacy");
    current = await createScratchDatabase(SUPER!, "current");
    await applyLegacyMigrations(onDatabase(OWNER!, legacy));
    await runMigrations(onDatabase(OWNER!, current), "ischoolie_owner");
    before = await fingerprint(onDatabase(SUPER!, legacy));
    const full = await fingerprint(onDatabase(SUPER!, current));
    newTables = new Set(full.columns.filter(onNewTable).map((c) => c.split(".")[0]!));
    after = Object.fromEntries(Object.entries(full).map(([k, rows]) => [k, rows.filter((r) => !onNewTable(r))])) as typeof full;
  }, 180_000);

  afterAll(async () => {
    if (legacy) await dropScratchDatabase(SUPER!, legacy);
    if (current) await dropScratchDatabase(SUPER!, current);
  });

  it("adds only the new account tables", () => {
    expect([...newTables].sort()).toEqual([...NEW_TABLES].sort());
  });
  it("has the same 72 tables and columns (types, nullability, defaults, storage)", () => {
    expect(new Set(after.columns.map((c) => c.split(".")[0])).size).toBe(72);
    expect(after.columns).toEqual(before.columns);
  });
  it("has the same constraints (keys, cross-institution and guardian-link rules)", () => {
    expect(after.constraints).toEqual(before.constraints);
    expect(after.constraints.some((c) => c.includes("GuardianLink_active_check"))).toBe(true);
    expect(after.constraints.some((c) => c.includes("EnrollmentClaim_approved_check"))).toBe(true);
  });
  it("has the same indexes, including trigram search", () => {
    expect(after.indexes).toEqual(before.indexes);
    expect(after.indexes.some((i) => i.includes("gin_trgm_ops"))).toBe(true);
  });
  it("has the same enums and extensions", () => {
    expect(after.enums).toEqual(before.enums);
    expect(after.extensions).toEqual(before.extensions);
  });
  it("keeps every old trigger", () => {
    expect(before.triggers.filter((t) => !after.triggers.includes(t))).toEqual([]);
  });
});
