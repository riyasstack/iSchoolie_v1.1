/**
 * Moves iSchoolie off Supabase onto any PostgreSQL (see docs/MIGRATION_RUNBOOK.md).
 *
 *   npm run migrate:supabase -- plan                                   (read-only dry run)
 *   npm run migrate:supabase -- copy-data    --confirm=<target db name> [--replace]
 *   npm run migrate:supabase -- import-auth  [--confirm-workos=production]
 *   npm run migrate:supabase -- import-media --confirm=<target db name>
 *   npm run migrate:supabase -- verify       [--app-url=https://staging.example.com]
 *
 * Environment (never printed):
 *   MIGRATION_SOURCE_URL  the Supabase database (role "postgres": reads public + auth).
 *                         Only ever read, inside READ ONLY transactions.
 *   MIGRATION_TARGET_URL  the new database (direct connection, schema owner). Run
 *                         `prisma migrate deploy` against it before copy-data.
 *   WORKOS_API_KEY        the WorkOS environment to create sign-in accounts in (import-auth;
 *                         plan and verify read it when set). An sk_live_ key also needs
 *                         --confirm-workos=production. WORKOS_API_HOSTNAME / _PORT / _HTTPS
 *                         point at a stand-in (scripts/fake-workos.mjs) for rehearsals.
 *                         import-auth only reads MIGRATION_SOURCE_URL and writes to WorkOS, so
 *                         it also works while the data stays in Supabase Postgres.
 *   SOURCE_S3_ENDPOINT / SOURCE_S3_BUCKET / SOURCE_S3_REGION / SOURCE_S3_ACCESS_KEY_ID /
 *   SOURCE_S3_SECRET_ACCESS_KEY / SOURCE_S3_PREFIX   only if import-media finds files that
 *                         live in Supabase Storage instead of the StoredObject table.
 *
 * What moves:
 *   - every app table (public schema), unchanged, ids included — profiles keep their ids,
 *     so posts, follows, messages, media … stay attached to the same people;
 *   - Supabase Auth users → WorkOS users (external_id = the Supabase user id), with the
 *     bcrypt password hash as-is (WorkOS accepts bcrypt imports) and the email marked
 *     verified only if Supabase had confirmed it. Google/GitHub logins need nothing: WorkOS
 *     joins an OAuth sign-in to the user with the same verified email;
 *   - AuthIdentity links stay ("supabase", Supabase id) until the owner's first WorkOS sign-in,
 *     when the app relabels the link to ("workos", WorkOS user id) by matching external_id
 *     (src/server/auth/auth.ts). The old site keeps working until the new version is deployed.
 * Sessions do not move: everyone signs in again after the switch.
 *
 * Logs show table names, counts, hosts and database names only — never row contents,
 * emails, password hashes or connection secrets.
 */
import "dotenv/config";
import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { Client } from "pg";
import { WorkOS, type User as WorkOSUser } from "@workos-inc/node";

// ------------------------------------------------------------------ setup

const args = process.argv.slice(2);
const command = args[0];
const flag = (name: string) => args.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
const flagValue = (name: string) => flag(name)?.split("=").slice(1).join("=") ?? null;

/** Tables that only exist in the new schema (created by the new migrations). */
const NEW_TABLES = new Set(["MediaUpload"]);
const NOT_COPIED = new Set(["_prisma_migrations", ...NEW_TABLES]);
const SUPPORTED_SOCIAL = new Set(["google", "github"]);
const BCRYPT = /^\$2[abxy]\$\d{2}\$[./A-Za-z0-9]{53}$/;

let failures = 0;
const say = (s = "") => console.log(s);
const ok = (s: string) => say(`  ✓ ${s}`);
const warn = (s: string) => say(`  ! ${s}`);
const bad = (s: string) => {
  failures++;
  say(`  ✗ ${s}`);
};

function libpq(url: string): string {
  try {
    const u = new URL(url);
    if (u.searchParams.get("sslmode") === "require" && !u.searchParams.has("uselibpqcompat")) u.searchParams.set("uselibpqcompat", "true");
    return u.toString();
  } catch {
    return url;
  }
}

/** host/database only — enough to tell databases apart, never credentials. */
function where(url: string): string {
  try {
    const u = new URL(url);
    return `${u.hostname}${u.port ? `:${u.port}` : ""}/${u.pathname.replace(/^\//, "")}`;
  } catch {
    return "(unparseable URL)";
  }
}

function dbName(url: string): string {
  try {
    return new URL(url).pathname.replace(/^\//, "");
  } catch {
    return "";
  }
}

function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set.`);
  return v;
}

async function connect(url: string, readOnly: boolean): Promise<Client> {
  const c = new Client({ connectionString: libpq(url), statement_timeout: 600_000, application_name: "ischoolie-migration" });
  // A dropped connection fails the step cleanly (open transactions roll back server-side).
  c.on("error", (e) => {
    console.error(`\n✗ Lost the connection to ${where(url)}: ${e.message}`);
    process.exit(1);
  });
  await c.connect();
  await c.query("SET timezone TO 'UTC'");
  if (readOnly) await c.query("SET default_transaction_read_only = on");
  return c;
}

const q = (ident: string) => `"${ident.replace(/"/g, '""')}"`;

async function tablesOf(c: Client): Promise<string[]> {
  const r = await c.query<{ t: string }>(`SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1`);
  return r.rows.map((x) => x.t);
}

async function columnsOf(c: Client, table: string): Promise<{ name: string; required: boolean; generated: boolean }[]> {
  const r = await c.query<{ column_name: string; is_nullable: string; column_default: string | null; is_generated: string }>(
    `SELECT column_name, is_nullable, column_default, is_generated FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position`,
    [table],
  );
  return r.rows.map((x) => ({ name: x.column_name, required: x.is_nullable === "NO" && x.column_default === null, generated: x.is_generated === "ALWAYS" }));
}

async function countOf(c: Client, table: string): Promise<number> {
  const r = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM public.${q(table)}`);
  return Number(r.rows[0].n);
}

async function hasTable(c: Client, schema: string, table: string): Promise<boolean> {
  const r = await c.query(`SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2`, [schema, table]);
  return (r.rowCount ?? 0) > 0;
}

async function columnSet(c: Client, schema: string, table: string): Promise<Set<string>> {
  const r = await c.query<{ c: string }>(`SELECT column_name AS c FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2`, [schema, table]);
  return new Set(r.rows.map((x) => x.c));
}

function repoMigrations(): string[] {
  const dir = path.resolve("prisma/migrations");
  return readdirSync(dir).filter((d) => statSync(path.join(dir, d)).isDirectory()).sort();
}

async function appliedMigrations(c: Client): Promise<string[] | null> {
  if (!(await hasTable(c, "public", "_prisma_migrations"))) return null;
  const r = await c.query<{ m: string }>(`SELECT migration_name AS m FROM public._prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY 1`);
  return r.rows.map((x) => x.m);
}

function requireConfirm(targetUrl: string) {
  const want = dbName(targetUrl);
  if (flagValue("confirm") !== want) {
    throw new Error(`This writes to ${where(targetUrl)}. Re-run with --confirm=${want} to proceed.`);
  }
}

function sameDatabase(a: string, b: string) {
  return where(a) === where(b);
}

// ------------------------------------------------------------------ Supabase Auth reading

interface SourceUser {
  id: string;
  email: string | null;
  password: string | null;
  verified: boolean;
  createdAt: Date;
  updatedAt: Date;
  name: string | null;
  image: string | null;
  deleted: boolean;
  anonymous: boolean;
  banned: boolean;
}
interface SourceIdentity {
  userId: string;
  provider: string;
  providerId: string;
}

async function readSupabaseAuth(src: Client): Promise<{ users: SourceUser[]; identities: SourceIdentity[] } | null> {
  if (!(await hasTable(src, "auth", "users"))) return null;
  const uc = await columnSet(src, "auth", "users");
  const col = (name: string, fallback: string) => (uc.has(name) ? `u.${q(name)}` : fallback);
  const users = await src.query(
    `SELECT u.id::text AS id, u.email, ${col("encrypted_password", "NULL")} AS password,
            (${col("email_confirmed_at", "NULL")} IS NOT NULL) AS verified,
            u.created_at AS "createdAt", coalesce(u.updated_at, u.created_at) AS "updatedAt",
            coalesce(${col("raw_user_meta_data", "'{}'::jsonb")} ->> 'full_name', ${col("raw_user_meta_data", "'{}'::jsonb")} ->> 'name', ${col("raw_user_meta_data", "'{}'::jsonb")} ->> 'user_name') AS name,
            coalesce(${col("raw_user_meta_data", "'{}'::jsonb")} ->> 'avatar_url', ${col("raw_user_meta_data", "'{}'::jsonb")} ->> 'picture') AS image,
            (${col("deleted_at", "NULL")} IS NOT NULL) AS deleted,
            coalesce(${col("is_anonymous", "false")}, false) AS anonymous,
            (${col("banned_until", "NULL")} IS NOT NULL AND ${col("banned_until", "NULL")} > now()) AS banned
       FROM auth.users u ORDER BY u.created_at, u.id`,
  );
  const ic = await columnSet(src, "auth", "identities");
  // Newer GoTrue keeps the provider's user id in provider_id; older versions used id.
  const providerIdCol = ic.has("provider_id") ? "provider_id" : "id";
  const identities = await src.query(`SELECT user_id::text AS "userId", provider, ${q(providerIdCol)}::text AS "providerId" FROM auth.identities`);
  return { users: users.rows as SourceUser[], identities: identities.rows as SourceIdentity[] };
}

/** Decides what happens to each Supabase user; shared by plan, import-auth and verify. */
function classify(users: SourceUser[]) {
  const seen = new Map<string, SourceUser>();
  const importable: SourceUser[] = [];
  const skipped: Record<string, number> = {};
  const skip = (why: string) => (skipped[why] = (skipped[why] ?? 0) + 1);
  // Verified accounts first, so a verified owner wins an email clash with an unverified one.
  const ordered = [...users].sort((a, b) => Number(b.verified) - Number(a.verified) || a.createdAt.getTime() - b.createdAt.getTime());
  for (const u of ordered) {
    if (u.deleted) skip("deleted in Supabase");
    else if (u.anonymous) skip("anonymous user");
    else if (!u.email) skip("no email (phone-only)");
    else if (u.banned) skip("banned in Supabase");
    else {
      const key = u.email.trim().toLowerCase();
      if (seen.has(key)) skip("email already used by another account (kept the verified/older one)");
      else {
        seen.set(key, u);
        importable.push(u);
      }
    }
  }
  return { importable, skipped };
}

// ------------------------------------------------------------------ WorkOS

/** The WorkOS environment to import into (WORKOS_API_KEY), or null when it isn't set. */
function workosClient(): WorkOS | null {
  const key = process.env.WORKOS_API_KEY?.trim();
  if (!key) return null;
  return new WorkOS(key, {
    clientId: process.env.WORKOS_CLIENT_ID,
    apiHostname: process.env.WORKOS_API_HOSTNAME || undefined,
    https: process.env.WORKOS_API_HTTPS !== "false",
    port: process.env.WORKOS_API_PORT ? Number(process.env.WORKOS_API_PORT) : undefined,
  });
}

/** "api.workos.com (staging environment)": host and key type only, never the key. */
function workosWhere(): string {
  const key = process.env.WORKOS_API_KEY ?? "";
  const kind = key.startsWith("sk_live_") ? "production" : key.startsWith("sk_test_") ? "staging" : "unknown";
  return `${process.env.WORKOS_API_HOSTNAME || "api.workos.com"} (${kind} environment)`;
}

const isLiveKey = () => (process.env.WORKOS_API_KEY ?? "").startsWith("sk_live_");
const statusOf = (e: unknown) => (e as { status?: number } | null)?.status;

async function workosUsers(wos: WorkOS): Promise<WorkOSUser[]> {
  return (await wos.userManagement.listUsers()).autoPagination();
}

function splitName(name: string | null): { firstName?: string; lastName?: string } {
  const parts = (name ?? "").trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return {};
  return { firstName: parts[0].slice(0, 100), lastName: parts.slice(1).join(" ").slice(0, 100) || undefined };
}

// ------------------------------------------------------------------ plan (dry run)

async function plan() {
  const sourceUrl = env("MIGRATION_SOURCE_URL");
  const targetUrl = env("MIGRATION_TARGET_URL");
  say(`Dry run — nothing is written.\n  source: ${where(sourceUrl)}\n  target: ${where(targetUrl)}`);
  if (sameDatabase(sourceUrl, targetUrl)) bad("source and target are the same database");
  const src = await connect(sourceUrl, true);
  const dst = await connect(targetUrl, true);
  try {
    const repo = repoMigrations();
    say("\nSchema");
    const srcApplied = (await appliedMigrations(src)) ?? [];
    const unknown = srcApplied.filter((m) => !repo.includes(m));
    if (unknown.length) bad(`source has migrations this code doesn't know: ${unknown.join(", ")}`);
    else ok(`source is at migration ${srcApplied[srcApplied.length - 1] ?? "(none)"} (${srcApplied.length} applied)`);
    const dstApplied = await appliedMigrations(dst);
    const pending = repo.filter((m) => !(dstApplied ?? []).includes(m));
    if (dstApplied === null) warn("target has no schema yet → run `npx prisma migrate deploy` with DATABASE_URL set to the target");
    else if (pending.length) warn(`target is missing ${pending.length} migration(s) → run \`npx prisma migrate deploy\` against it`);
    else ok(`target has all ${repo.length} migrations`);
    const trgm = await dst.query(`SELECT 1 FROM pg_available_extensions WHERE name = 'pg_trgm'`);
    if (!trgm.rowCount) bad("target can't install the pg_trgm extension (needed by the search indexes)");
    else ok("target offers pg_trgm");

    say("\nApp data (source → target rows)");
    const srcTables = new Set(await tablesOf(src));
    const dstTables = dstApplied === null ? [] : await tablesOf(dst);
    const tables = [...srcTables].filter((t) => !NOT_COPIED.has(t)).sort();
    let total = 0;
    let nonEmptyTarget = 0;
    for (const t of tables) {
      const n = await countOf(src, t);
      total += n;
      const m = dstTables.includes(t) ? await countOf(dst, t) : null;
      if (m) nonEmptyTarget++;
      say(`    ${t.padEnd(22)} ${String(n).padStart(8)} → ${m === null ? "(no table yet)" : m}`);
    }
    ok(`${tables.length} tables, ${total} rows to copy`);
    if (nonEmptyTarget) warn(`${nonEmptyTarget} target table(s) already have rows → copy-data needs --replace (wipes them)`);

    say("\nSign-in accounts (Supabase Auth → WorkOS users)");
    const auth = await readSupabaseAuth(src);
    if (!auth) warn("no auth.users table in the source (not a Supabase database?)");
    else {
      const { importable, skipped } = classify(auth.users);
      ok(`${auth.users.length} Supabase users: ${importable.length} to import`);
      for (const [why, n] of Object.entries(skipped)) warn(`${n} skipped: ${why}`);
      const withPassword = importable.filter((u) => u.password);
      const bcrypt = withPassword.filter((u) => BCRYPT.test(u.password as string));
      ok(`${withPassword.length} with a password; ${bcrypt.length} are bcrypt (portable)`);
      if (bcrypt.length !== withPassword.length) bad(`${withPassword.length - bcrypt.length} password hash(es) in an unknown format → those people must use "Forgot password"`);
      const unverified = importable.filter((u) => !u.verified).length;
      if (unverified) warn(`${unverified} unverified email(s): imported unverified; WorkOS asks them to confirm their email at first sign-in`);
      const ids = new Set(importable.map((u) => u.id));
      const byProvider: Record<string, number> = {};
      for (const i of auth.identities) if (ids.has(i.userId)) byProvider[i.provider] = (byProvider[i.provider] ?? 0) + 1;
      ok(`identities: ${Object.entries(byProvider).map(([p, n]) => `${p} ${n}`).join(", ") || "none"}`);
      const unsupported = Object.keys(byProvider).filter((p) => p !== "email" && !SUPPORTED_SOCIAL.has(p));
      if (unsupported.length) bad(`unsupported sign-in providers: ${unsupported.join(", ")}`);
      if ((byProvider.google ?? 0) > 0) warn("Google logins exist → turn on Google in the WorkOS dashboard (Authentication → OAuth providers) before the switch");
      if ((byProvider.github ?? 0) > 0) warn("GitHub logins exist → turn on GitHub in the WorkOS dashboard (Authentication → OAuth providers) before the switch");
      const links = await src.query<{ provider: string; subject: string }>(`SELECT provider, subject FROM public."AuthIdentity"`);
      const orphan = links.rows.filter((l) => !ids.has(l.subject)).length;
      ok(`${links.rowCount} profile links (AuthIdentity); ${orphan} point at accounts that won't be imported`);
      if (orphan) warn("profiles whose sign-in account is skipped keep their content but can't be signed in to");
      const wos = workosClient();
      if (!wos) warn("WORKOS_API_KEY isn't set → the WorkOS side wasn't checked (import-auth needs it)");
      else {
        const existing = await workosUsers(wos).catch((e) => {
          bad(`can't reach WorkOS at ${workosWhere()}: ${e instanceof Error ? e.message : e}`);
          return null;
        });
        if (existing) {
          ok(`WorkOS ${workosWhere()} answers; it has ${existing.length} user(s)`);
          const emails = new Map(existing.map((w) => [w.email.toLowerCase(), w]));
          const already = importable.filter((u) => emails.has((u.email as string).trim().toLowerCase()) && emails.get((u.email as string).trim().toLowerCase())?.externalId !== u.id);
          const linkable = already.filter((u) => u.verified && emails.get((u.email as string).trim().toLowerCase())?.emailVerified);
          if (already.length) warn(`${already.length} email(s) already exist in WorkOS: ${linkable.length} verified on both sides will be joined, the other ${already.length - linkable.length} skipped`);
          if (isLiveKey()) warn("this is a production WorkOS key → import-auth will also need --confirm-workos=production");
        }
      }
    }

    say("\nUploaded media");
    const media = await src.query<{ key: string }>(`SELECT k AS key FROM (SELECT "storageKey" AS k FROM public."MediaAsset" UNION SELECT "thumbKey" FROM public."MediaAsset" WHERE "thumbKey" IS NOT NULL) x WHERE k NOT LIKE 'seed/%'`);
    const keys = media.rows.map((r) => r.key);
    const inDb = srcTables.has("StoredObject") ? await src.query<{ key: string; size: number }>(`SELECT key, size FROM public."StoredObject" WHERE key = ANY($1)`, [keys]) : { rows: [] as { key: string; size: number }[] };
    const bytes = inDb.rows.reduce((a, r) => a + r.size, 0);
    ok(`${keys.length} uploaded files referenced; ${inDb.rows.length} stored in the database (${(bytes / 1048576).toFixed(1)} MB, copied with the app data)`);
    const outside = keys.length - inDb.rows.length;
    if (outside) warn(`${outside} file(s) not in the database (Supabase Storage?) → import-media copies them when SOURCE_S3_* is set`);
    if (await hasTable(src, "storage", "objects")) {
      const so = await src.query<{ n: string }>(`SELECT count(*)::text AS n FROM storage.objects`);
      ok(`Supabase Storage holds ${so.rows[0].n} object(s)`);
    }
  } finally {
    await src.end();
    await dst.end();
  }
  say(failures ? `\n${failures} blocker(s) above.` : "\nNo blockers.");
}

// ------------------------------------------------------------------ copy-data

async function copyData() {
  const sourceUrl = env("MIGRATION_SOURCE_URL");
  const targetUrl = env("MIGRATION_TARGET_URL");
  if (sameDatabase(sourceUrl, targetUrl)) throw new Error("Source and target are the same database.");
  requireConfirm(targetUrl);
  const replace = !!flag("replace");
  const src = await connect(sourceUrl, true);
  const dst = await connect(targetUrl, false);
  try {
    const repo = repoMigrations();
    const dstApplied = (await appliedMigrations(dst)) ?? [];
    const pending = repo.filter((m) => !dstApplied.includes(m));
    if (pending.length) throw new Error(`Target is missing migrations (${pending.join(", ")}). Run \`npx prisma migrate deploy\` against it first.`);
    const srcApplied = (await appliedMigrations(src)) ?? [];
    const unknown = srcApplied.filter((m) => !repo.includes(m));
    if (unknown.length) throw new Error(`Source has migrations this code doesn't know: ${unknown.join(", ")}`);

    const srcTables = new Set(await tablesOf(src));
    const tables = (await tablesOf(dst)).filter((t) => !NOT_COPIED.has(t) && srcTables.has(t));
    const plans: { table: string; cols: string[] }[] = [];
    for (const t of tables) {
      const dcols = await columnsOf(dst, t);
      const scols = new Set((await columnsOf(src, t)).map((c) => c.name));
      const missing = dcols.filter((c) => c.required && !c.generated && !scols.has(c.name)).map((c) => c.name);
      if (missing.length) throw new Error(`${t}: target requires columns the source lacks (${missing.join(", ")}).`);
      plans.push({ table: t, cols: dcols.filter((c) => !c.generated && scols.has(c.name)).map((c) => c.name) });
    }
    if (!replace) {
      for (const t of tables) if ((await countOf(dst, t)) > 0) throw new Error(`Target table ${t} already has rows. Use --replace to wipe the target's app data first.`);
    }

    say(`Copying ${tables.length} tables  ${where(sourceUrl)} → ${where(targetUrl)}`);
    // One consistent snapshot of the source; one transaction on the target (all or nothing).
    await src.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await dst.query("BEGIN");
    try {
      if (replace) await dst.query(`TRUNCATE ${tables.map((t) => `public.${q(t)}`).join(", ")} CASCADE`);
      // Load without foreign keys (any order, self-references included), then put every
      // constraint back — re-adding validates all the copied rows.
      const fks = await dst.query<{ tbl: string; name: string; def: string }>(
        `SELECT conrelid::regclass::text AS tbl, conname AS name, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE contype = 'f' AND connamespace = 'public'::regnamespace`,
      );
      for (const fk of fks.rows) await dst.query(`ALTER TABLE ${fk.tbl} DROP CONSTRAINT ${q(fk.name)}`);
      for (const p of plans) {
        const n = await copyTable(src, dst, p.table, p.cols);
        say(`    ${p.table.padEnd(22)} ${String(n).padStart(8)} rows`);
      }
      for (const fk of fks.rows) await dst.query(`ALTER TABLE ${fk.tbl} ADD CONSTRAINT ${q(fk.name)} ${fk.def}`);
      // Identity/serial columns (none today) continue after the copied values.
      const seqs = await dst.query<{ tbl: string; col: string; seq: string }>(
        `SELECT c.table_name AS tbl, c.column_name AS col, pg_get_serial_sequence(format('public.%I', c.table_name), c.column_name) AS seq
           FROM information_schema.columns c WHERE c.table_schema = 'public' AND pg_get_serial_sequence(format('public.%I', c.table_name), c.column_name) IS NOT NULL`,
      );
      for (const s of seqs.rows) if (tables.includes(s.tbl)) await dst.query(`SELECT setval($1, coalesce((SELECT max(${q(s.col)}) FROM public.${q(s.tbl)}), 0) + 1, false)`, [s.seq]);
      for (const t of tables) {
        const [a, b] = [await countOf(src, t), await countOf(dst, t)];
        if (a !== b) throw new Error(`${t}: copied ${b} rows but the source has ${a}.`);
      }
      await dst.query("COMMIT");
    } catch (e) {
      await dst.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      await src.query("COMMIT").catch(() => {});
    }
    ok(`copied ${tables.length} tables; row counts match; all foreign keys re-validated`);
  } finally {
    await src.end();
    await dst.end();
  }
}

/** Streams one table as JSON rows (types converted by Postgres on both ends, never by JS). */
async function copyTable(src: Client, dst: Client, table: string, cols: string[]): Promise<number> {
  const list = cols.map(q).join(", ");
  const cursor = `c_${createHash("sha1").update(table).digest("hex").slice(0, 12)}`;
  await src.query(`DECLARE ${cursor} NO SCROLL CURSOR FOR SELECT row_to_json(x)::text AS j FROM (SELECT ${list} FROM public.${q(table)}) x`);
  let copied = 0;
  const big = table === "StoredObject";
  try {
    for (;;) {
      const r = await src.query<{ j: string }>(`FETCH ${big ? 4 : 500} FROM ${cursor}`);
      if (!r.rows.length) break;
      // Flush in batches of at most ~32 MB of JSON.
      let batch: string[] = [];
      let size = 0;
      const flush = async () => {
        if (!batch.length) return;
        await dst.query(`INSERT INTO public.${q(table)} (${list}) SELECT ${list} FROM json_populate_recordset(NULL::public.${q(table)}, $1::json)`, [`[${batch.join(",")}]`]);
        copied += batch.length;
        batch = [];
        size = 0;
      };
      for (const row of r.rows) {
        if (size + row.j.length > 32 * 1024 * 1024) await flush();
        batch.push(row.j);
        size += row.j.length;
      }
      await flush();
    }
  } finally {
    await src.query(`CLOSE ${cursor}`).catch(() => {});
  }
  return copied;
}

// ------------------------------------------------------------------ import-auth

async function importAuth() {
  const sourceUrl = env("MIGRATION_SOURCE_URL");
  const wos = workosClient();
  if (!wos) throw new Error("Set WORKOS_API_KEY (and WORKOS_CLIENT_ID) for the WorkOS environment to import into.");
  if (isLiveKey() && flagValue("confirm-workos") !== "production") {
    throw new Error("WORKOS_API_KEY is a production key: add --confirm-workos=production to create accounts there.");
  }
  say(`Importing sign-in accounts from ${where(sourceUrl)} into WorkOS at ${workosWhere()} (no database is written)`);
  const src = await connect(sourceUrl, true);
  try {
    const auth = await readSupabaseAuth(src);
    if (!auth) throw new Error("The source has no auth.users table.");
    const { importable, skipped } = classify(auth.users);
    const stats = { created: 0, existing: 0, joined: 0, passwords: 0, unverifiedClash: 0, otherExternalId: 0, failed: 0 };
    for (const u of importable) {
      const email = (u.email as string).trim().toLowerCase();
      try {
        // Idempotent: a re-run finds the users it created through their external id.
        const known = await wos.userManagement.getUserByExternalId(u.id).catch((e) => {
          if (statusOf(e) === 404) return null;
          throw e;
        });
        if (known) {
          stats.existing++;
          continue;
        }
        const sameEmail = (await wos.userManagement.listUsers({ email })).data[0] ?? null;
        if (sameEmail) {
          // Someone already signed up with this email in WorkOS. Only join them when both sides
          // proved the address; otherwise an unconfirmed sign-up could take the profile.
          if (!sameEmail.emailVerified || !u.verified) stats.unverifiedClash++;
          else if (sameEmail.externalId && sameEmail.externalId !== u.id) stats.otherExternalId++;
          else {
            await wos.userManagement.updateUser({ userId: sameEmail.id, externalId: u.id });
            stats.joined++;
          }
          continue;
        }
        const bcrypt = !!u.password && BCRYPT.test(u.password);
        await wos.userManagement.createUser({
          email,
          emailVerified: u.verified,
          externalId: u.id,
          ...splitName(u.name),
          ...(bcrypt ? { passwordHash: u.password as string, passwordHashType: "bcrypt" as const } : {}),
        });
        stats.created++;
        if (bcrypt) stats.passwords++;
      } catch (e) {
        stats.failed++;
        bad(`an account couldn't be imported (WorkOS: ${e instanceof Error ? e.message : String(e)}); re-run import-auth to retry`);
      }
    }
    ok(`${stats.created} WorkOS users created (${stats.passwords} keep their Supabase password), ${stats.existing} imported before, ${stats.joined} joined to an existing WorkOS user with the same verified email`);
    const ids = importable.map((u) => u.id);
    const links = await src.query<{ n: string }>(`SELECT count(*)::text AS n FROM public."AuthIdentity" WHERE provider = 'supabase' AND subject = ANY($1)`, [ids]);
    ok(`${links.rows[0].n} profiles belong to these accounts; each moves to WorkOS at its owner's first sign-in`);
    for (const [why, n] of Object.entries(skipped)) warn(`${n} skipped: ${why}`);
    if (stats.unverifiedClash) warn(`${stats.unverifiedClash} skipped: the email already exists in WorkOS but isn't verified on both sides`);
    if (stats.otherExternalId) warn(`${stats.otherExternalId} skipped: a WorkOS user with that email is already tied to another Supabase account`);
  } finally {
    await src.end();
  }
}

// ------------------------------------------------------------------ import-media

async function mediaKeys(c: Client): Promise<string[]> {
  const r = await c.query<{ key: string }>(
    `SELECT DISTINCT k AS key FROM (SELECT "storageKey" AS k FROM public."MediaAsset" UNION ALL SELECT "thumbKey" FROM public."MediaAsset" WHERE "thumbKey" IS NOT NULL) x WHERE k NOT LIKE 'seed/%' ORDER BY 1`,
  );
  return r.rows.map((x) => x.key);
}

async function importMedia() {
  const targetUrl = env("MIGRATION_TARGET_URL");
  requireConfirm(targetUrl);
  const dst = await connect(targetUrl, false);
  try {
    const keys = await mediaKeys(dst);
    const present = new Set((await dst.query<{ key: string }>(`SELECT key FROM public."StoredObject" WHERE key = ANY($1)`, [keys])).rows.map((r) => r.key));
    const missing = keys.filter((k) => !present.has(k));
    ok(`${keys.length} uploaded files referenced; ${present.size} already in the database`);
    if (!missing.length) return;
    if (!process.env.SOURCE_S3_BUCKET) {
      bad(`${missing.length} file(s) are missing and SOURCE_S3_* isn't set, so they can't be fetched from Supabase Storage`);
      return;
    }
    const { createS3Storage } = await import("../src/server/storage/s3");
    const none = { put: async () => {}, get: async () => null, delete: async () => {}, deletePrefix: async () => {} };
    const s3 = createS3Storage(
      {
        bucket: env("SOURCE_S3_BUCKET"),
        region: process.env.SOURCE_S3_REGION || "us-east-1",
        endpoint: process.env.SOURCE_S3_ENDPOINT || undefined,
        forcePathStyle: true,
        accessKeyId: process.env.SOURCE_S3_ACCESS_KEY_ID || undefined,
        secretAccessKey: process.env.SOURCE_S3_SECRET_ACCESS_KEY || undefined,
        prefix: process.env.SOURCE_S3_PREFIX || "",
      },
      none,
    );
    let copied = 0;
    for (const key of missing) {
      const obj = await s3.get(key);
      if (!obj) {
        bad(`not found in Supabase Storage either: ${key}`);
        continue;
      }
      const data = Buffer.from(await new Response(obj.stream()).arrayBuffer());
      await dst.query(`INSERT INTO public."StoredObject" (key, data, size) VALUES ($1, $2, $3) ON CONFLICT (key) DO NOTHING`, [key, data, data.length]);
      copied++;
    }
    ok(`${copied} file(s) copied from Supabase Storage into the database (same keys, so every reference still works)`);
  } finally {
    await dst.end();
  }
}

// ------------------------------------------------------------------ verify

async function verify() {
  const sourceUrl = env("MIGRATION_SOURCE_URL");
  const targetUrl = env("MIGRATION_TARGET_URL");
  const appUrl = flagValue("app-url");
  const src = await connect(sourceUrl, true);
  const dst = await connect(targetUrl, true);
  try {
    say("Row counts (source → target)");
    const srcTables = new Set(await tablesOf(src));
    const tables = (await tablesOf(dst)).filter((t) => !NOT_COPIED.has(t) && srcTables.has(t));
    let mismatched = 0;
    for (const t of tables) {
      if (t === "StoredObject") continue; // checked by key below (import-media may add files)
      const [a, b] = [await countOf(src, t), await countOf(dst, t)];
      if (a !== b) {
        mismatched++;
        bad(`${t}: ${a} → ${b}`);
      }
    }
    if (srcTables.has("StoredObject")) {
      const keysOf = async (c: Client) => new Set((await c.query<{ key: string }>(`SELECT key FROM public."StoredObject"`)).rows.map((r) => r.key));
      const [a, b] = [await keysOf(src), await keysOf(dst)];
      const lost = [...a].filter((k) => !b.has(k)).length;
      const referenced = new Set(await mediaKeys(dst));
      const extra = [...b].filter((k) => !a.has(k));
      const unexplained = extra.filter((k) => !referenced.has(k)).length;
      if (lost || unexplained) {
        mismatched++;
        bad(`StoredObject: ${lost} file(s) missing from the target, ${unexplained} unexpected extra file(s)`);
      } else ok(`StoredObject: all ${a.size} files carried over${extra.length ? `, plus ${extra.length} imported from Supabase Storage` : ""}`);
    }
    if (!mismatched) ok(`all ${tables.length} tables match`);

    say("\nOwnership (per profile, LIVE network)");
    const checks: [string, string, string][] = [
      ["Post", "authorId", "posts"], ["Follow", "followerId", "follows"], ["Like", "userId", "cheers"], ["Repost", "userId", "shares"],
      ["Bookmark", "userId", "saved posts"], ["Message", "senderId", "messages"], ["MediaAsset", "ownerId", "uploads"], ["Participant", "userId", "conversations"],
    ];
    const live = `(SELECT id FROM public."DemoWorkspace" WHERE kind = 'LIVE')`;
    for (const [table, col, label] of checks) {
      const sql = `SELECT ${q(col)} AS owner, count(*)::int AS n FROM public.${q(table)} WHERE "workspaceId" IN ${live} GROUP BY 1`;
      const [a, b] = [await src.query<{ owner: string; n: number }>(sql), await dst.query<{ owner: string; n: number }>(sql)];
      const mapB = new Map(b.rows.map((r) => [r.owner, r.n]));
      const diff = a.rows.filter((r) => mapB.get(r.owner) !== r.n).length + b.rows.filter((r) => !a.rows.some((x) => x.owner === r.owner)).length;
      if (diff) bad(`${label}: ${diff} profile(s) own a different number than before`);
      else ok(`${label}: ${a.rows.reduce((s, r) => s + r.n, 0)} across ${a.rows.length} profiles, same owners`);
    }

    say("\nSign-in accounts");
    const auth = await readSupabaseAuth(src);
    const wos = workosClient();
    const links = (await dst.query<{ provider: string; subject: string }>(`SELECT provider, subject FROM public."AuthIdentity"`)).rows;
    const legacy = links.filter((r) => r.provider === "supabase");
    const claimed = links.filter((r) => r.provider === "workos");
    if (!wos) warn("WORKOS_API_KEY isn't set → WorkOS accounts not checked");
    else {
      const users = await workosUsers(wos);
      const byId = new Map(users.map((w) => [w.id, w]));
      const byExternal = new Map(users.filter((w) => w.externalId).map((w) => [w.externalId as string, w]));
      if (auth) {
        const { importable } = classify(auth.users);
        const missing = importable.filter((u) => !byExternal.has(u.id)).length;
        if (missing) bad(`${missing} importable Supabase user(s) have no WorkOS user`);
        else ok(`all ${importable.length} importable Supabase users exist in WorkOS ${workosWhere()}`);
        const verifiedSrc = importable.filter((u) => u.verified).length;
        const verifiedDst = importable.filter((u) => byExternal.get(u.id)?.emailVerified).length;
        if (verifiedDst < verifiedSrc) bad(`verified emails: ${verifiedSrc} in Supabase, ${verifiedDst} in WorkOS`);
        else ok(`${verifiedDst} verified emails carried over`);
        say("    (WorkOS never reveals password hashes; the rehearsal signs in with an old password instead)");
      }
      const ready = legacy.filter((r) => byExternal.has(r.subject)).length;
      if (legacy.length) ok(`${ready} of ${legacy.length} Supabase-era profile links have a WorkOS account waiting (moved at first sign-in)`);
      if (legacy.length > ready) warn(`${legacy.length - ready} Supabase-era profile link(s) have no WorkOS account (skipped at import)`);
      const dangling = claimed.filter((r) => !byId.has(r.subject)).length;
      if (dangling) bad(`${dangling} profile link(s) point at WorkOS users that don't exist`);
    }
    ok(`profile links: ${claimed.length} on WorkOS, ${legacy.length} waiting for their owner's first sign-in`);

    say("\nUploaded media");
    const keys = await mediaKeys(dst);
    const dstObjs = new Map((await dst.query<{ key: string; h: string }>(`SELECT key, md5(data) AS h FROM public."StoredObject" WHERE key = ANY($1)`, [keys])).rows.map((r) => [r.key, r.h]));
    const missing = keys.filter((k) => !dstObjs.has(k));
    if (missing.length) bad(`${missing.length} referenced file(s) missing from the target`);
    else ok(`all ${keys.length} referenced files are in the target database`);
    if (srcTables.has("StoredObject")) {
      const srcObjs = (await src.query<{ key: string; h: string }>(`SELECT key, md5(data) AS h FROM public."StoredObject" WHERE key = ANY($1)`, [keys])).rows;
      const differ = srcObjs.filter((r) => dstObjs.has(r.key) && dstObjs.get(r.key) !== r.h).length;
      if (differ) bad(`${differ} file(s) differ from the source`);
      else ok(`${srcObjs.length} files byte-identical to the source (md5)`);
    }

    if (appUrl) {
      say(`\nThrough the app (${new URL(appUrl).host}, signed out)`);
      const health = await fetch(new URL("/api/health", appUrl)).catch(() => null);
      if (health?.ok) ok("health check answers");
      else bad("health check failed");
      // Public post media is readable by guests through the authorized media route.
      const sample = await dst.query<{ id: string; key: string; mime: string }>(
        `SELECT m.id, m."storageKey" AS key, m.mime FROM public."MediaAsset" m
           JOIN public."PostMedia" pm ON pm."mediaId" = m.id JOIN public."Post" p ON p.id = pm."postId"
           JOIN public."User" a ON a.id = p."authorId" JOIN public."DemoWorkspace" w ON w.id = m."workspaceId"
          WHERE w.kind = 'LIVE' AND NOT a."isProtected" AND p."deletedAt" IS NULL AND m."storageKey" NOT LIKE 'seed/%'
          ORDER BY m."createdAt" DESC LIMIT 20`,
      );
      let good = 0;
      for (const m of sample.rows) {
        const res = await fetch(new URL(`/api/media/${m.id}`, appUrl), { headers: { range: "bytes=0-" } }).catch(() => null);
        const expected = (await dst.query<{ h: string; size: number }>(`SELECT md5(data) AS h, size FROM public."StoredObject" WHERE key = $1`, [m.key])).rows[0];
        if (!res || (res.status !== 200 && res.status !== 206)) {
          bad(`media ${m.id}: HTTP ${res?.status ?? "error"}`);
          continue;
        }
        const body = Buffer.from(await res.arrayBuffer());
        const whole = res.status === 200 || body.length === expected?.size;
        if (whole && expected && createHash("md5").update(body).digest("hex") !== expected.h) bad(`media ${m.id}: bytes differ`);
        else good++;
      }
      ok(`${good}/${sample.rows.length} public files open through /api/media${sample.rows.length ? "" : " (no public uploads to sample)"}`);
    }
  } finally {
    await src.end();
    await dst.end();
  }
  say(failures ? `\n${failures} problem(s) found.` : "\nEverything matches.");
}

// ------------------------------------------------------------------ main

const commands: Record<string, () => Promise<void>> = { plan, "copy-data": copyData, "import-auth": importAuth, "import-media": importMedia, verify };

async function main() {
  const run = commands[command ?? ""];
  if (!run) {
    say("Usage: npm run migrate:supabase -- <plan|copy-data|import-auth|import-media|verify> [--confirm=<target db>] [--replace] [--app-url=<url>]");
    process.exit(2);
  }
  await run();
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(`\n✗ ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
