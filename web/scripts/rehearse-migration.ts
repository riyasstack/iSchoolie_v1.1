/**
 * Local rehearsal of the move off Supabase (docs/MIGRATION_RUNBOOK.md). Only ever touches
 * the local database server; refuses to run if DATABASE_URL points anywhere else.
 *
 *   npm run db:start               # in another terminal
 *   npm run migrate:rehearse
 *
 * 1. Builds a Supabase-shaped source (database ischoolie_rehearsal_source): the app schema
 *    exactly as production has it today (migrations up to 20261126140000), Supabase's
 *    auth.users / auth.identities / storage.objects, a LIVE network whose members are
 *    created through the app's own services (posts, a photo, a 6 MB video, follows,
 *    cheers, a DM), Supabase-style bcrypt passwords, Google/GitHub identities, and the
 *    awkward cases (unverified, deleted, banned, anonymous, phone-only, duplicate email).
 *    One upload lives only in "Supabase Storage", served by an in-process S3 server.
 * 2. Creates an empty target (ischoolie_rehearsal_target) and applies every migration.
 * 3. Runs the real tool: plan → copy-data → import-auth → import-media → verify, then
 *    import-auth again to prove it's safe to repeat. Accounts are imported into a local
 *    WorkOS stand-in (scripts/fake-workos.mjs) whose users and signing key are saved to
 *    .data/rehearsal/workos.json; scripts/dev-rehearsal.mjs serves them again for :3002.
 * 4. Writes the rehearsal accounts (test passwords) to .data/rehearsal/accounts.json for
 *    tests/e2e/migration-rehearsal.spec.ts, which signs in through the app on :3002.
 */
import "dotenv/config";
import { spawn } from "node:child_process";
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import bcrypt from "bcryptjs";
import { Client } from "pg";
import { startFakeWorkOS } from "./fake-workos.mjs";

const ROOT = process.cwd();
const WORK = path.join(ROOT, ".data", "rehearsal");
const base = new URL(process.env.DATABASE_URL ?? "");
if (!["127.0.0.1", "localhost", "::1"].includes(base.hostname)) {
  console.error("Refusing to rehearse against a non-local database server.");
  process.exit(1);
}
const urlFor = (db: string) => {
  const u = new URL(base.toString());
  u.pathname = `/${db}`;
  return u.toString();
};
const SOURCE = urlFor("ischoolie_rehearsal_source");
const TARGET = urlFor("ischoolie_rehearsal_target");
const step = (s: string) => console.log(`\n=== ${s}`);

async function recreate(db: string) {
  const admin = new Client({ connectionString: urlFor("postgres") });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${db}`);
  await admin.query(`ALTER DATABASE ${db} SET timezone TO 'UTC'`);
  await admin.end();
}

/** Runs a step as a child process (async: this process also serves the fake Storage). */
function run(label: string, args: string[], env: Record<string, string> = {}) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: ROOT, env: { ...process.env, ...env } });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("close", (code) => {
      console.log(out.trim().split("\n").map((l) => `  ${l}`).join("\n"));
      if (code === 0) resolve();
      else reject(new Error(`${label} failed (exit ${code})`));
    });
  });
}
const prismaCli = (args: string[], env: Record<string, string>) => run("prisma", [path.join("node_modules", "prisma", "build", "index.js"), ...args], env);
const tool = (cmd: string, extra: string[], env: Record<string, string>) => run(cmd, [path.join("node_modules", "tsx", "dist", "cli.mjs"), "scripts/migrate-from-supabase.ts", cmd, ...extra], env);

/** Minimal S3-compatible server standing in for Supabase Storage (GET/HEAD with Range). */
function fakeSupabaseStorage(objects: Map<string, Buffer>) {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    const [, bucket, ...rest] = u.pathname.split("/");
    const obj = bucket === "ischoolie-media" ? objects.get(decodeURIComponent(rest.join("/"))) : undefined;
    if ((req.method !== "GET" && req.method !== "HEAD") || !obj) {
      res.writeHead(404, { "content-type": "application/xml" }).end("<Error><Code>NoSuchKey</Code></Error>");
      return;
    }
    const m = /bytes=(\d+)-(\d+)/.exec(String(req.headers.range ?? ""));
    const part = m ? obj.subarray(Number(m[1]), Number(m[2]) + 1) : obj;
    res.writeHead(m ? 206 : 200, { "content-length": part.length, ...(m ? { "content-range": `bytes ${m[1]}-${m[2]}/${obj.length}` } : {}) });
    res.end(req.method === "HEAD" ? undefined : part);
  });
  return new Promise<http.Server>((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

const SUPABASE_AUTH_SQL = `
CREATE SCHEMA auth;
CREATE TABLE auth.users (
  instance_id uuid, id uuid PRIMARY KEY, aud varchar(255), role varchar(255), email varchar(255),
  encrypted_password varchar(255), email_confirmed_at timestamptz, last_sign_in_at timestamptz,
  raw_app_meta_data jsonb, raw_user_meta_data jsonb, created_at timestamptz, updated_at timestamptz,
  phone text, banned_until timestamptz, deleted_at timestamptz,
  is_anonymous boolean NOT NULL DEFAULT false, is_sso_user boolean NOT NULL DEFAULT false
);
CREATE TABLE auth.identities (
  provider_id text NOT NULL, user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  identity_data jsonb NOT NULL, provider text NOT NULL, last_sign_in_at timestamptz,
  created_at timestamptz, updated_at timestamptz, email text, id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  UNIQUE (provider_id, provider)
);
CREATE SCHEMA storage;
CREATE TABLE storage.objects (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bucket_id text, name text, metadata jsonb, created_at timestamptz DEFAULT now());
`;

interface Person {
  key: string;
  email: string | null;
  password: string | null;
  verified: boolean;
  name: string;
  handle?: string;
  identities: { provider: string; providerId: string }[];
  flags?: { deleted?: boolean; banned?: boolean; anonymous?: boolean };
  /** What the rehearsal expects for this person after the switch. */
  expect: string;
}

const PEOPLE: Person[] = [
  { key: "ana", email: "ana.member@example.test", password: "ana-Rehearsal-Pass1", verified: true, name: "Ana Member", handle: "ana_member", identities: [{ provider: "email", providerId: "" }], expect: "signs in with her old password; owns her posts, photo, video, DM" },
  { key: "gus", email: "gus.github@example.test", password: null, verified: true, name: "Gus GitHub", handle: "gus_github", identities: [{ provider: "github", providerId: "7310001" }], expect: "GitHub-only: continues with GitHub and lands in the same profile" },
  { key: "gia", email: "gia.google@example.test", password: "gia-Rehearsal-Pass2", verified: true, name: "Gia Google", handle: "gia_google", identities: [{ provider: "email", providerId: "" }, { provider: "google", providerId: "109876543210987654321" }], expect: "email + Google: password works; Google login maps to the same account" },
  { key: "uma", email: "uma.unverified@example.test", password: "uma-Rehearsal-Pass3", verified: false, name: "Uma Unverified", identities: [{ provider: "email", providerId: "" }], expect: "enters an emailed code at first sign-in; then onboards" },
  { key: "dup", email: "ANA.Member@Example.test", password: "dup-Rehearsal-Pass4", verified: false, name: "Duplicate", identities: [{ provider: "email", providerId: "" }], expect: "skipped: same email as Ana (unverified duplicate)" },
  { key: "del", email: "deleted.person@example.test", password: "del-Rehearsal-Pass5", verified: true, name: "Deleted", identities: [{ provider: "email", providerId: "" }], flags: { deleted: true }, expect: "skipped: deleted in Supabase" },
  { key: "ban", email: "banned.person@example.test", password: "ban-Rehearsal-Pass6", verified: true, name: "Banned", identities: [{ provider: "email", providerId: "" }], flags: { banned: true }, expect: "skipped: banned in Supabase" },
  { key: "anon", email: null, password: null, verified: false, name: "", identities: [], flags: { anonymous: true }, expect: "skipped: anonymous" },
  { key: "phone", email: null, password: null, verified: false, name: "Phone Only", identities: [{ provider: "phone", providerId: "+15550100" }], expect: "skipped: no email" },
];

async function buildSource(s3Objects: Map<string, Buffer>) {
  step("Source: Supabase-shaped database with today's production schema");
  await recreate("ischoolie_rehearsal_source");
  // Today's schema = every migration before the move off Supabase.
  const before = path.join(WORK, "migrations-before");
  rmSync(before, { recursive: true, force: true });
  mkdirSync(before, { recursive: true });
  for (const d of readdirSync(path.join(ROOT, "prisma", "migrations"))) {
    const src = path.join(ROOT, "prisma", "migrations", d);
    if (statSync(src).isDirectory() ? d < "20261130" : true) cpSync(src, path.join(before, d), { recursive: true });
  }
  writeFileSync(
    path.join(WORK, "prisma.before.config.ts"),
    `import { defineConfig } from "prisma/config";\nexport default defineConfig({ schema: ${JSON.stringify(path.join(ROOT, "prisma", "schema.prisma"))}, migrations: { path: ${JSON.stringify(before)} }, datasource: { url: ${JSON.stringify(SOURCE)} } });\n`,
  );
  await prismaCli(["migrate", "deploy", "--config", path.join(WORK, "prisma.before.config.ts")], {});
  const pg = new Client({ connectionString: SOURCE });
  await pg.connect();
  await pg.query(SUPABASE_AUTH_SQL);

  // Supabase Auth users (GoTrue keeps bcrypt $2a$, cost 10).
  const ids = new Map<string, string>();
  for (const p of PEOPLE) {
    const id = crypto.randomUUID();
    ids.set(p.key, id);
    const hash = p.password ? bcrypt.hashSync(p.password, 10).replace(/^\$2b\$/, "$2a$") : "";
    await pg.query(
      `INSERT INTO auth.users (id, aud, role, email, encrypted_password, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, created_at, updated_at, phone, banned_until, deleted_at, is_anonymous)
       VALUES ($1, 'authenticated', 'authenticated', $2, $3, $4, $5, $6, now() - interval '20 days', now() - interval '2 days', $7, $8, $9, $10)`,
      [id, p.email, hash, p.verified ? new Date(Date.now() - 19 * 86400_000) : null, { provider: p.identities[0]?.provider ?? "email", providers: p.identities.map((i) => i.provider) }, p.name ? { full_name: p.name } : {}, p.key === "phone" ? "+15550100" : null, p.flags?.banned ? new Date(Date.now() + 365 * 86400_000) : null, p.flags?.deleted ? new Date() : null, !!p.flags?.anonymous],
    );
    for (const i of p.identities) {
      await pg.query(`INSERT INTO auth.identities (provider_id, user_id, identity_data, provider, created_at, updated_at, email) VALUES ($1, $2, $3, $4, now(), now(), $5)`, [
        i.provider === "email" ? id : i.providerId, id, { sub: i.provider === "email" ? id : i.providerId, email: p.email, email_verified: p.verified }, i.provider, p.email,
      ]);
    }
  }
  await pg.end();

  // App data through the app's own services, against the source database.
  process.env.DATABASE_URL = SOURCE;
  process.env.APP_MODE = "live";
  process.env.STORAGE_DRIVER = "db";
  const { prisma } = await import("../src/server/database/db");
  const { liveWorkspace, createMemberProfile } = await import("../src/server/auth/auth");
  const { seedWorkspace } = await import("../src/server/seed/seeder");
  const Posts = await import("../src/server/services/posts");
  const Users = await import("../src/server/services/users");
  const Msgs = await import("../src/server/services/messages");
  const Media = await import("../src/server/services/media");
  const ws = await liveWorkspace();
  await prisma.$transaction((tx) => seedWorkspace(tx, ws.id), { timeout: 120_000 });
  const key = () => crypto.randomUUID().replace(/-/g, "");
  const members: Record<string, { userId: string; handle: string }> = {};
  for (const p of PEOPLE.filter((x) => x.handle)) {
    const r = await createMemberProfile({ id: ids.get(p.key)!, email: p.email!, emailVerified: p.verified, name: p.name }, { handle: p.handle!, displayName: p.name });
    const u = await prisma.user.findFirstOrThrow({ where: { workspaceId: ws.id, handle: r.handle } });
    members[p.key] = { userId: u.id, handle: u.handle };
  }
  const ctx = (k: string) => ({
    mode: "live" as const,
    viewer: "member" as const,
    actor: { id: members[k].userId, handle: members[k].handle },
    workspace: { id: ws.id, kind: "LIVE" as const, createdAt: ws.createdAt, expiresAt: null },
    capabilities: { switchActor: false, resetWorkspace: false },
  });
  const post = (k: string, text: string, mediaIds: string[] = []) =>
    Posts.createPost(ctx(k), { items: [{ text, mediaIds, poll: null }], replyAudience: "EVERYONE", replyToId: null, quotedPostId: null, clientKey: key() });
  const png = readFileSync(path.join(ROOT, "public", "brand", "icon-512.png"));
  const photo = await Media.upload(ctx("ana"), new File([new Uint8Array(png)], "lab.png", { type: "image/png" }), { scope: "POST", alt: "Lab bench" });
  await post("ana", "Field notes from the old platform: titration day.", [photo.id]);
  // A 6 MB video (a large StoredObject row). Today's schema has no parted uploads, so it
  // goes in as one upload, as it would have from a host without request-size limits.
  const video = Buffer.alloc(6 * 1024 * 1024 + 99);
  for (let i = 0; i < video.length; i++) video[i] = (i * 7 + 3) & 0xff;
  video.writeUInt32BE(24, 0);
  video.write("ftypisom", 4, "ascii");
  const clip = await Media.upload(ctx("ana"), new File([new Uint8Array(video)], "clip.mp4", { type: "video/mp4" }), { scope: "POST", alt: "Lab clip" });
  await post("ana", "Six megabytes of lab footage.", [clip.id]);
  // An upload whose bytes only exist in Supabase Storage (from before STORAGE_DRIVER=db).
  const legacyKey = `ws/${ws.id}/legacy-${key()}.jpg`;
  const jpeg = await (await import("sharp")).default(png).jpeg({ quality: 80 }).toBuffer();
  s3Objects.set(legacyKey, jpeg);
  const legacy = await prisma.mediaAsset.create({ data: { workspaceId: ws.id, ownerId: members.ana.userId, kind: "IMAGE", scope: "POST", mime: "image/jpeg", storageKey: legacyKey, width: 512, height: 512, bytes: jpeg.length, alt: "From Supabase Storage" } });
  await post("ana", "This photo was stored in Supabase Storage.", [legacy.id]);
  const pgs = new Client({ connectionString: SOURCE });
  await pgs.connect();
  await pgs.query(`INSERT INTO storage.objects (bucket_id, name, metadata) VALUES ('ischoolie-media', $1, '{}')`, [legacyKey]);
  await pgs.end();
  await post("gus", "Gus here — I only ever signed in with GitHub.");
  await post("gia", "Gia's first post.");
  await Users.follow(ctx("ana"), "maya_learns");
  await Users.follow(ctx("gus"), "ana_member");
  const seedPost = await prisma.post.findFirstOrThrow({ where: { workspaceId: ws.id, author: { handle: "maya_learns" }, deletedAt: null } });
  await Posts.setLike(ctx("ana"), seedPost.id, true);
  const conv = await Msgs.startConversation(ctx("ana"), ["gia_google"]);
  await Msgs.sendMessage(ctx("ana"), conv.id, { text: "Hi Gia — this message should survive the move.", mediaIds: [], sharedPostId: null, clientKey: key() });
  await Msgs.sendMessage(ctx("gia"), conv.id, { text: "Got it!", mediaIds: [], sharedPostId: null, clientKey: key() });
  // Production links say "supabase" today.
  await prisma.authIdentity.updateMany({ data: { provider: "supabase" } });
  await prisma.$disconnect();
  console.log(`  source ready: ${Object.keys(members).length} members with profiles, ${PEOPLE.length} Supabase users, 1 file in Supabase Storage`);
  return { ids, members, conversationId: conv.id };
}

async function main() {
  mkdirSync(WORK, { recursive: true });
  const s3Objects = new Map<string, Buffer>();
  const s3 = await fakeSupabaseStorage(s3Objects);
  const s3Endpoint = `http://127.0.0.1:${(s3.address() as AddressInfo).port}`;
  // A fresh WorkOS stand-in: import-auth creates the accounts here.
  const workosState = path.join(WORK, "workos.json");
  rmSync(workosState, { force: true });
  const workos = await startFakeWorkOS({ port: 0, stateFile: workosState });
  try {
    const built = await buildSource(s3Objects);

    step("Target: empty database with every migration");
    await recreate("ischoolie_rehearsal_target");
    await prismaCli(["migrate", "deploy"], { DATABASE_URL: TARGET, DIRECT_URL: TARGET });

    const env = {
      MIGRATION_SOURCE_URL: SOURCE,
      MIGRATION_TARGET_URL: TARGET,
      SOURCE_S3_ENDPOINT: s3Endpoint,
      SOURCE_S3_BUCKET: "ischoolie-media",
      SOURCE_S3_REGION: "ap-northeast-1",
      SOURCE_S3_ACCESS_KEY_ID: "rehearsal",
      SOURCE_S3_SECRET_ACCESS_KEY: "rehearsal",
      ...workos.env,
    };
    step("plan (dry run)");
    await tool("plan", [], env);
    step("copy-data");
    await tool("copy-data", ["--confirm=ischoolie_rehearsal_target"], env);
    step("import-auth");
    await tool("import-auth", [], env);
    step("import-media");
    await tool("import-media", ["--confirm=ischoolie_rehearsal_target"], env);
    step("verify");
    await tool("verify", [], env);
    step("import-auth again (must be safe to repeat)");
    await tool("import-auth", [], env);
    await tool("verify", [], env);

    writeFileSync(
      path.join(WORK, "accounts.json"),
      JSON.stringify(
        {
          targetUrl: TARGET,
          conversationId: built.conversationId,
          people: PEOPLE.map((p) => ({ key: p.key, email: p.email, password: p.password, handle: p.handle ?? null, id: built.ids.get(p.key), expect: p.expect })),
        },
        null,
        2,
      ),
    );
    step("Done");
    console.log("  Rehearsal accounts: .data/rehearsal/accounts.json (local test passwords only)");
    console.log("  Next: MIGRATION_REHEARSAL=1 npx playwright test --project=rehearsal");
  } finally {
    s3.close();
    await workos.close();
  }
}

main().catch((e) => {
  console.error(`\n✗ ${e instanceof Error ? e.stack : String(e)}`);
  process.exit(1);
});
