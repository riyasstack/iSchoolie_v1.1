/**
 * Demo mode (APP_MODE=demo): fictional workspaces in their own database.
 *
 *   - the new seeder writes exactly what the old app's seeder wrote (row for row, ids aside)
 *   - demo sessions: start (cookie, link, app token), expiry, switching identity, reset, sign-out
 *   - requests run as the app role under row-level security, like live ones
 *   - expired workspaces are deleted with everything in them, append-only history included
 *   - the seed role (it bypasses row-level security) can connect to demo databases only
 *
 * Needs TEST_SUPERUSER_DATABASE_URL, TEST_OWNER_DATABASE_URL and TEST_DATABASE_URL, and
 * web/node_modules for the old seeder. Creates ischoolie_demo_seed when it's missing (CI's comes
 * from docker/postgres/roles.sql; set TEST_DEMO_SEED_PASSWORD to its password there).
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Client, Pool } from "pg";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { createApp } from "../src/app";
import { createDb, type Db } from "../src/db/client";
import { runMigrations } from "../src/db/migrate";
import { MemoryStore } from "../src/auth/store";
import { RateLimiter } from "../src/auth/rate-limit";
import { DbFileStorage } from "../src/social/storage";
import { DemoService } from "../src/demo/demo.service";
import { seedWorkspace } from "../src/demo/seeder";
import { DEFAULT_ACTOR, SEED_USERS, SEED_VERSION } from "../src/demo/fixtures";
import { createScratchDatabase, dropScratchDatabase, onDatabase, runSql } from "./support/databases";

const SUPER = process.env.TEST_SUPERUSER_DATABASE_URL;
const OWNER = process.env.TEST_OWNER_DATABASE_URL;
const APP = process.env.TEST_DATABASE_URL;
const enabled = !!(SUPER && OWNER && APP);

const REPO = join(__dirname, "..", "..");
const DEMO_SQL = readFileSync(join(REPO, "docker", "postgres", "demo-database.sql"), "utf8");
const SEED_DIR = join(REPO, "web", "assets", "seed");
const WEB = "http://localhost:8081";
const DAY = 86_400_000;

/** The URL that signs in as the seed role (same server as the others). */
function seedUrl(database: string, password: string) {
  const u = new URL(onDatabase(SUPER!, database));
  u.username = "ischoolie_demo_seed";
  u.password = password;
  return u.toString();
}

async function query<T = Record<string, unknown>>(url: string, sql: string, params: unknown[] = []): Promise<T[]> {
  const c = new Client({ connectionString: url });
  await c.connect();
  try {
    return (await c.query(sql, params)).rows as T[];
  } finally {
    await c.end();
  }
}

/** The seed role, as roles.sql makes it; a fresh password when this test has to create or reset it. */
async function ensureSeedRole(): Promise<string> {
  const given = process.env.TEST_DEMO_SEED_PASSWORD;
  const [exists] = await query(SUPER!, "SELECT 1 FROM pg_roles WHERE rolname = 'ischoolie_demo_seed'");
  if (exists && given) return given;
  const password = randomBytes(24).toString("base64url");
  if (!exists) {
    await runSql(
      SUPER!,
      `CREATE ROLE ischoolie_demo_seed LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS NOINHERIT CONNECTION LIMIT 10;
       ALTER ROLE ischoolie_demo_seed SET statement_timeout = '60s';
       ALTER ROLE ischoolie_demo_seed SET timezone = 'UTC';`,
    );
  } else {
    await runSql(SUPER!, `ALTER ROLE ischoolie_demo_seed PASSWORD '${password}'`);
  }
  return password;
}

/** A database prepared like ischoolie_demo: database.sql, demo-database.sql, then the migrations. */
async function demoDatabase(prefix: string): Promise<string> {
  const name = await createScratchDatabase(SUPER!, prefix);
  await runSql(onDatabase(SUPER!, name), DEMO_SQL);
  await runMigrations(onDatabase(OWNER!, name), "ischoolie_owner");
  return name;
}

// ------------------------------------------------------------------ comparing two seeded databases

/** Both seedings use this as "now"; anything far later is a database default (the clock). */
const SEED_NOW = new Date("2026-06-01T12:00:00.000Z");
const CLOCK_AFTER = SEED_NOW.getTime() + 90 * DAY;
const ID_COLUMN = /^(id|.*Id)$/;

/** Every row of every table, with ids replaced by what they name, so two seedings can be compared. */
async function snapshot(url: string): Promise<Record<string, string[]>> {
  const c = new Client({ connectionString: url });
  await c.connect();
  try {
    const labels = new Map<string, string>();
    for (const u of (await c.query<{ id: string; handle: string }>('SELECT id, handle FROM "User"')).rows) labels.set(u.id, `@${u.handle}`);
    for (const p of (await c.query<{ id: string; text: string; createdAt: Date }>('SELECT id, text, "createdAt" FROM "Post"')).rows) {
      labels.set(p.id, `post:${p.createdAt.toISOString()}:${p.text.slice(0, 40)}`);
    }
    const label = (s: string) => labels.get(s) ?? "ID";
    const clean = (column: string, v: unknown): unknown => {
      if (column === "updatedAt") return "UPDATED"; // the old seeder's Prisma set these to the clock
      // Two people's ids, sorted: the order follows the random ids, so compare it as a set.
      if (column === "directKey" && typeof v === "string") return v.split(":").map(label).sort().join(":");
      if (v instanceof Date) return v.getTime() > CLOCK_AFTER ? "CLOCK" : v.toISOString();
      if (typeof v === "string") {
        if (ID_COLUMN.test(column)) return label(v);
        return v.replace(/[0-9a-f]{32}/g, label);
      }
      if (Array.isArray(v)) return v.map((x) => clean("", x));
      if (v && typeof v === "object") return JSON.parse(JSON.stringify(v).replace(/[0-9a-f]{32}/g, label));
      return v;
    };
    const { rows: tables } = await c.query<{ name: string }>(
      "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1",
    );
    const out: Record<string, string[]> = {};
    for (const { name } of tables) {
      if (name === "DemoWorkspace") continue;
      const rows = (await c.query(`SELECT * FROM "${name}"`)).rows as Record<string, unknown>[];
      if (!rows.length) continue;
      out[name] = rows.map((r) => JSON.stringify(Object.fromEntries(Object.entries(r).map(([k, v]) => [k, clean(k, v)])))).sort();
    }
    return out;
  } finally {
    await c.end();
  }
}

describe.skipIf(!enabled)("demo mode", () => {
  let seedPassword = "";
  let demoDb = "";
  let oldDb = "";
  let realDb = "";
  let appPool: Pool;
  let seedPool: Pool;
  let seedDb: Db;
  let app: NestExpressApplication;
  let service: DemoService;
  let clock = Date.now();
  const superDemo = () => onDatabase(SUPER!, demoDb);

  beforeAll(async () => {
    seedPassword = await ensureSeedRole();
    demoDb = await demoDatabase("demo");
    appPool = new Pool({ connectionString: onDatabase(APP!, demoDb), max: 4 });
    seedPool = new Pool({ connectionString: seedUrl(demoDb, seedPassword), max: 3 });
    seedDb = createDb(seedPool);
    const store = new MemoryStore();
    const config = { retentionDays: 7, provisionLimitPerHour: 1000 };
    service = new DemoService(seedDb, config, new RateLimiter(store), () => clock);
    const db = createDb(appPool);
    app = await createApp(
      { nodeEnv: "test", corsOrigins: [WEB] },
      { probes: [], demo: { db, seedDb, store, storage: new DbFileStorage(db, null, SEED_DIR), config, web: { webAppUrl: WEB, trustCloudflare: false }, clock: () => clock } },
    );
    await app.init();
  }, 180_000);

  afterAll(async () => {
    await app?.close();
    await appPool?.end();
    await seedPool?.end();
    for (const db of [demoDb, oldDb, realDb]) if (db) await dropScratchDatabase(SUPER!, db);
  });

  const http = () => request(app.getHttpServer());
  const cookie = (token: string) => `__Host-isc_demo=${token}`;
  async function startDemo(): Promise<string> {
    const res = await http().post("/v1/session/start");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: { ok: true } });
    const set = String(res.headers["set-cookie"]);
    expect(set).toMatch(/^__Host-isc_demo=[A-Za-z0-9_-]{43}; Max-Age=604800; Path=\/; Expires=.*; HttpOnly; Secure; SameSite=Strict$/);
    return /^__Host-isc_demo=([^;]+)/.exec(set)![1]!;
  }
  const workspaceOf = async (token: string) => (await http().get("/v1/session").set("cookie", cookie(token))).body.data.workspace.id as string;

  it("seeds exactly what the old app's seeder did", async () => {
    const now = SEED_NOW;
    const ws = "c".repeat(25);
    const workspaceRow = `INSERT INTO "DemoWorkspace" (id, kind, "seedVersion", "createdAt", "lastActiveAt", "expiresAt") VALUES ('${ws}', 'DEMO', ${SEED_VERSION}, '2026-06-01', '2026-06-01', '2026-06-08')`;

    // The new seeder, as the seed role, in a demo database of its own.
    const newDb = await demoDatabase("demo_new");
    const pool = new Pool({ connectionString: seedUrl(newDb, seedPassword), max: 1 });
    try {
      await runSql(onDatabase(SUPER!, newDb), workspaceRow);
      await createDb(pool).transaction((tx) => seedWorkspace(tx, ws, now));
    } finally {
      await pool.end();
    }

    // The old seeder, through the old app's Prisma client.
    oldDb = await demoDatabase("demo_old");
    await runSql(onDatabase(SUPER!, oldDb), workspaceRow);
    process.env.DATABASE_URL = onDatabase(SUPER!, oldDb);
    process.env.DB_POOL_MAX = "2";
    const web = (path: string) => import(pathToFileURL(join(REPO, "web", "src", path)).href);
    const { prisma } = (await web("server/database/db.ts")) as { prisma: { $transaction(f: (tx: unknown) => Promise<unknown>, o: object): Promise<unknown>; $disconnect(): Promise<void> } };
    const old = (await web("server/seed/seeder.ts")) as { seedWorkspace: (tx: unknown, ws: string, now: Date) => Promise<unknown> };
    try {
      await prisma.$transaction((tx) => old.seedWorkspace(tx, ws, now), { timeout: 120_000 });
    } finally {
      await prisma.$disconnect();
    }

    try {
      const [a, b] = [await snapshot(onDatabase(SUPER!, oldDb)), await snapshot(onDatabase(SUPER!, newDb))];
      expect(Object.keys(b)).toEqual(Object.keys(a));
      for (const table of Object.keys(a)) expect({ table, rows: b[table] }).toEqual({ table, rows: a[table] });
      expect(a.User!.length).toBe(SEED_USERS.length);
      expect(a.Post!.length).toBeGreaterThan(100);
    } finally {
      await dropScratchDatabase(SUPER!, newDb);
    }
  }, 300_000);

  it("starts a demo: a private workspace, the default person, demo controls on", async () => {
    const token = await startDemo();
    const res = await http().get("/v1/session").set("cookie", cookie(token));
    expect(res.status).toBe(200);
    const s = res.body.data;
    expect(s).toMatchObject({ mode: "demo", viewer: "member", account: null, authEnabled: false, capabilities: { switchActor: true, resetWorkspace: true } });
    expect(s.actor.handle).toBe(DEFAULT_ACTOR);
    expect(s.workspace.retentionDays).toBe(7);
    expect(new Date(s.workspace.expiresAt).getTime()).toBeGreaterThan(clock + 6 * DAY);
    const [row] = await query<{ kind: string }>(superDemo(), 'SELECT kind FROM "DemoWorkspace" WHERE id = $1', [s.workspace.id]);
    expect(row?.kind).toBe("DEMO");
    // Each visitor gets a separate copy.
    expect(await workspaceOf(await startDemo())).not.toBe(s.workspace.id);
  });

  it("refuses requests without a demo session, or with an ended one", async () => {
    const none = await http().get("/v1/timeline/home");
    expect(none.status).toBe(401);
    expect(none.body.error).toMatchObject({ code: "SESSION_REQUIRED", message: "Start a demo session to continue." });
    const unknown = await http().get("/v1/timeline/home").set("cookie", cookie("x".repeat(43)));
    expect(unknown.status).toBe(401);
    expect(unknown.body.error.code).toBe("SESSION_EXPIRED");
    // Sign-in doesn't exist in demo mode.
    expect((await http().get("/v1/auth/login")).status).toBe(404);
    expect((await http().get("/v1/onboarding")).status).toBe(404);
  });

  it("reads and writes as the demo person, under row-level security", async () => {
    const token = await startDemo();
    const home = await http().get("/v1/timeline/home").set("cookie", cookie(token));
    expect(home.status).toBe(200);
    expect(home.body.data.posts.length).toBeGreaterThan(0);
    const created = await http()
      .post("/v1/posts")
      .set("cookie", cookie(token))
      .send({ items: [{ text: "Hello from the demo", mediaIds: [], poll: null }], replyAudience: "EVERYONE", replyToId: null, quotedPostId: null, clientKey: "demo-test-1" });
    expect(created.status).toBe(200);
    const ws = await workspaceOf(token);
    const [post] = await query<{ author: string }>(superDemo(), 'SELECT u.handle AS author FROM "Post" p JOIN "User" u ON u.id = p."authorId" WHERE p."workspaceId" = $1 AND p.text = $2', [ws, "Hello from the demo"]);
    expect(post?.author).toBe(DEFAULT_ACTOR);
    // Another visitor's demo doesn't see it.
    const other = await startDemo();
    const search = await http().get("/v1/search?q=Hello%20from%20the%20demo&tab=latest").set("cookie", cookie(other));
    expect(JSON.stringify(search.body)).not.toContain("Hello from the demo");
  });

  it("switches between the workspace's people", async () => {
    const token = await startDemo();
    const ids = await http().get("/v1/session/identities").set("cookie", cookie(token));
    expect(ids.status).toBe(200);
    const list = ids.body.data as { handle: string; current: boolean }[];
    expect(list.filter((u) => u.current).map((u) => u.handle)).toEqual([DEFAULT_ACTOR]);
    expect(list.map((u) => u.handle)).not.toContain("suspended_acct");
    const to = list.find((u) => !u.current)!.handle;
    const sw = await http().post("/v1/session/actor").set("cookie", cookie(token)).send({ handle: to.toUpperCase() });
    expect(sw.status).toBe(200);
    expect(sw.body.data).toEqual({ handle: to });
    expect((await http().get("/v1/session").set("cookie", cookie(token))).body.data.actor.handle).toBe(to);

    const missing = await http().post("/v1/session/actor").set("cookie", cookie(token)).send({ handle: "nobody_here" });
    expect(missing.status).toBe(404);
    const suspended = await http().post("/v1/session/actor").set("cookie", cookie(token)).send({ handle: "suspended_acct" });
    expect(suspended.status).toBe(403);
    expect(suspended.body.error.message).toBe("Suspended fixtures can’t be used as the current actor.");
  });

  it("resets a demo: a fresh workspace, the old one deleted with its history", async () => {
    const token = await startDemo();
    const before = await workspaceOf(token);
    const [actor] = await query<{ id: string }>(superDemo(), 'SELECT id FROM "User" WHERE "workspaceId" = $1 LIMIT 1', [before]);
    // Append-only history, which nobody may delete in the real database.
    await runSql(superDemo(), `INSERT INTO "AuditEvent" (id, "workspaceId", "actorId", action, "targetType", "targetId", summary) VALUES ('audit_${before}', '${before}', '${actor!.id}', 'test', 'test', 'x', 'test')`);
    await runSql(superDemo(), `INSERT INTO "StoredObject" (key, data, size) VALUES ('ws/${before}/file', '\\x00', 1)`);

    expect((await http().post("/v1/session/reset").set("cookie", cookie(token)).send({ confirm: "yes" })).status).toBe(400);
    const res = await http().post("/v1/session/reset").set("cookie", cookie(token)).send({ confirm: "RESET" });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ ok: true });
    const after = await workspaceOf(token);
    expect(after).not.toBe(before);
    expect((await http().get("/v1/session").set("cookie", cookie(token))).body.data.actor.handle).toBe(DEFAULT_ACTOR);
    expect(await leftovers(before)).toEqual([]);
  });

  /** Tables that still hold rows of a workspace (plus its files and scheduled-post jobs). */
  async function leftovers(ws: string): Promise<string[]> {
    const tables = await query<{ table_name: string }>(superDemo(), "SELECT table_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'workspaceId'");
    const left: string[] = [];
    for (const { table_name } of tables) {
      const [r] = await query<{ n: number }>(superDemo(), `SELECT count(*)::int AS n FROM "${table_name}" WHERE "workspaceId" = $1`, [ws]);
      if (r!.n) left.push(table_name);
    }
    const [files] = await query<{ n: number }>(superDemo(), `SELECT count(*)::int AS n FROM "StoredObject" WHERE starts_with(key, $1)`, [`ws/${ws}/`]);
    if (files!.n) left.push("StoredObject");
    const [ws_] = await query<{ n: number }>(superDemo(), 'SELECT count(*)::int AS n FROM "DemoWorkspace" WHERE id = $1', [ws]);
    if (ws_!.n) left.push("DemoWorkspace");
    return left;
  }

  it("keeps a demo while it's used, and deletes it a week after the last use", async () => {
    const token = await startDemo();
    const ws = await workspaceOf(token);
    const scheduled = await query<{ id: string }>(superDemo(), 'SELECT id FROM "ScheduledPost" WHERE "workspaceId" = $1', [ws]);
    expect(scheduled.length).toBeGreaterThan(0);
    const start = clock;
    try {
      clock = start + 6 * DAY; // used again after six days: kept another week
      expect((await http().get("/v1/session").set("cookie", cookie(token))).status).toBe(200);
      clock = start + 12 * DAY; // other tests' demos have expired by now; this one hasn't
      await service.cleanupExpired(1000);
      expect(await leftovers(ws)).toContain("DemoWorkspace");
      expect((await http().get("/v1/session").set("cookie", cookie(token))).status).toBe(200);
      clock = start + 20 * DAY;
      const gone = await http().get("/v1/session").set("cookie", cookie(token));
      expect(gone.status).toBe(401);
      expect(gone.body.error.code).toBe("SESSION_EXPIRED");
      expect(await service.cleanupExpired(1000)).toBeGreaterThan(0);
    } finally {
      clock = start;
    }
    expect(await leftovers(ws)).toEqual([]);
    const jobs = await query(superDemo(), `SELECT 1 FROM "Job" WHERE starts_with("uniqueKey", 'publish:' || $1 || ':')`, [scheduled[0]!.id]);
    expect(jobs).toEqual([]);
    const sessions = await query(superDemo(), 'SELECT 1 FROM "DemoSession" WHERE "workspaceId" = $1', [ws]);
    expect(sessions).toEqual([]);
  });

  it("gives the app a bearer token, and ends it on sign-out", async () => {
    const res = await http().post("/v1/app/demo");
    expect(res.status).toBe(200);
    const token = res.body.data.token as string;
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(res.headers["set-cookie"]).toBeUndefined();
    const auth = { authorization: `Bearer ${token}` };
    expect((await http().get("/v1/session").set(auth)).body.data.mode).toBe("demo");
    expect((await http().delete("/v1/app/session").set(auth)).body.data).toEqual({ ok: true });
    expect((await http().get("/v1/session").set(auth)).body.error.code).toBe("SESSION_EXPIRED");
  });

  it("starts a demo from a link and sends the visitor back to the web app", async () => {
    const res = await http().get("/v1/session/start?next=/explore").set("sec-fetch-dest", "document");
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(`${WEB}/explore`);
    expect(String(res.headers["set-cookie"])).toMatch(/^__Host-isc_demo=/);
    for (const next of ["//evil.example", "https://evil.example", "/v1/session", "/\\evil.example"]) {
      expect((await http().get(`/v1/session/start?next=${encodeURIComponent(next)}`)).headers.location).toBe(`${WEB}/home`);
    }
    const image = await http().get("/v1/session/start").set("sec-fetch-dest", "image");
    expect(image.status).toBe(403);
    expect(image.headers["set-cookie"]).toBeUndefined();
  });

  it("limits how many demos one address may start", async () => {
    const store = new MemoryStore();
    const strict = new DemoService(seedDb, { retentionDays: 7, provisionLimitPerHour: 2 }, new RateLimiter(store), () => clock);
    await strict.provision("203.0.113.9");
    await strict.provision("203.0.113.9");
    await expect(strict.provision("203.0.113.9")).rejects.toMatchObject({ code: "RATE_LIMITED" });
    await expect(strict.provision("203.0.113.10")).resolves.toMatchObject({ token: expect.any(String) });
  });

  it("the seed role can connect to demo databases only", async () => {
    realDb = await createScratchDatabase(SUPER!, "real");
    await runMigrations(onDatabase(OWNER!, realDb), "ischoolie_owner");
    const err = await query(seedUrl(realDb, seedPassword), "SELECT 1").catch((e: { code?: string }) => e);
    expect((err as { code?: string }).code).toBe("42501"); // permission denied for database
    // demo-database.sql refuses to prepare a database that isn't a demo one.
    await expect(runSql(onDatabase(SUPER!, realDb), DEMO_SQL)).rejects.toThrow(/only for the demo database/);
    // And in a real database nobody may delete history, not even the superuser (row-level
    // security already hides it from the owner).
    const real = onDatabase(SUPER!, realDb);
    await runSql(real, `INSERT INTO "DemoWorkspace" (id, kind, "seedVersion") VALUES ('live_ws', 'LIVE', 1)`);
    await runSql(real, `INSERT INTO "User" (id, "workspaceId", handle, "handleLower", "displayName") VALUES ('u1', 'live_ws', 'a', 'a', 'A')`);
    await runSql(real, `INSERT INTO "AuditEvent" (id, "workspaceId", "actorId", action, "targetType", "targetId", summary) VALUES ('a1', 'live_ws', 'u1', 't', 't', 'x', 't')`);
    await expect(runSql(real, `DELETE FROM "AuditEvent" WHERE id = 'a1'`)).rejects.toThrow(/AuditEvent is append-only/);
    await expect(runSql(real, `DELETE FROM "DemoWorkspace" WHERE id = 'live_ws'`)).rejects.toThrow(/AuditEvent is append-only/);
  }, 120_000);

  it("demo mode won't run on a database that holds the live network", async () => {
    expect(await service.hasLiveWorkspace()).toBe(false);
    await runSql(superDemo(), `INSERT INTO "DemoWorkspace" (id, kind, "seedVersion") VALUES ('live_here', 'LIVE', 1)`);
    try {
      expect(await service.hasLiveWorkspace()).toBe(true);
    } finally {
      await runSql(superDemo(), `DELETE FROM "DemoWorkspace" WHERE id = 'live_here'`);
    }
  });
});
