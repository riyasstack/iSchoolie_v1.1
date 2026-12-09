/**
 * Checks against real services, created from docker/postgres/roles.sql. They run when these are set
 * (CI sets them after "docker compose up"; locally: see api/README.md):
 *   TEST_DATABASE_URL        the restricted app role
 *   TEST_OWNER_DATABASE_URL  the owner role
 *   TEST_VALKEY_URL          Valkey, with its password
 */
import { spawn } from "node:child_process";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { Redis } from "ioredis";
import request from "supertest";
import { createApp } from "../src/app";
import { assertRestrictedRole, createPool, databaseProbe, UnsafeDatabaseRoleError } from "../src/infra/database";
import { createValkey, valkeyProbe } from "../src/infra/valkey";

const APP_URL = process.env.TEST_DATABASE_URL;
const OWNER_URL = process.env.TEST_OWNER_DATABASE_URL;
const VALKEY_URL = process.env.TEST_VALKEY_URL;
const OWNER_ROLE = "ischoolie_owner";

const pools: Pool[] = [];
const pool = (url: string) => {
  const p = new Pool({ connectionString: url, max: 2 });
  pools.push(p);
  return p;
};
afterAll(async () => {
  await Promise.all(pools.map((p) => p.end()));
});

const sqlState = async (work: Promise<unknown>) => {
  try {
    await work;
    return "ok";
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
};

describe.skipIf(!APP_URL || !OWNER_URL)("database roles", () => {
  it("the app role passes the startup check", async () => {
    await expect(assertRestrictedRole(pool(APP_URL!), OWNER_ROLE)).resolves.toBeUndefined();
  });

  it("the owner role is refused by the startup check", async () => {
    const err = await assertRestrictedRole(pool(OWNER_URL!), OWNER_ROLE).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnsafeDatabaseRoleError);
    const problems = (err as UnsafeDatabaseRoleError).problems.join("\n");
    expect(problems).toMatch(/is \(or is a member of\) the owner role/);
    expect(problems).toMatch(/owns the database/);
    expect(problems).toMatch(/owns \d+ schema/);
    expect(problems).toMatch(/can act as a role with BYPASSRLS/);
  });

  it("the app role is not a superuser, has NOBYPASSRLS and a 5 s statement timeout", async () => {
    const { rows } = await pool(APP_URL!).query(
      "SELECT rolsuper, rolbypassrls, rolinherit, current_setting('statement_timeout') AS st, current_setting('lock_timeout') AS lt FROM pg_roles WHERE rolname = current_user",
    );
    expect(rows[0]).toEqual({ rolsuper: false, rolbypassrls: false, rolinherit: false, st: "5s", lt: "3s" });
  });

  it("the app role can't create, alter or drop anything", async () => {
    const app = pool(APP_URL!);
    expect(await sqlState(app.query("CREATE TABLE app_should_not_create (id int)"))).toBe("42501");
    expect(await sqlState(app.query("CREATE SCHEMA app_should_not_create"))).toBe("42501");
    expect(await sqlState(app.query("CREATE EXTENSION IF NOT EXISTS pgcrypto"))).toBe("42501");
  });

  it("tables the owner creates are readable and writable by the app, but not truncatable or droppable", async () => {
    const owner = pool(OWNER_URL!);
    const app = pool(APP_URL!);
    const table = `phase1_grant_check_${process.pid}`;
    await owner.query(`CREATE TABLE ${table} (id serial PRIMARY KEY, note text)`);
    try {
      expect(await sqlState(app.query(`INSERT INTO ${table} (note) VALUES ('x')`))).toBe("ok");
      expect(await sqlState(app.query(`SELECT * FROM ${table}`))).toBe("ok");
      expect(await sqlState(app.query(`UPDATE ${table} SET note = 'y'`))).toBe("ok");
      expect(await sqlState(app.query(`DELETE FROM ${table}`))).toBe("ok");
      expect(await sqlState(app.query(`TRUNCATE ${table}`))).toBe("42501");
      expect(await sqlState(app.query(`DROP TABLE ${table}`))).toBe("42501");
      expect(await sqlState(app.query(`ALTER TABLE ${table} ADD COLUMN extra int`))).toBe("42501");
    } finally {
      await owner.query(`DROP TABLE IF EXISTS ${table}`);
    }
  });

  it("the app role can't connect to the maintenance database", async () => {
    const other = new URL(APP_URL!);
    other.pathname = "/postgres";
    const p = new Pool({ connectionString: other.toString(), max: 1 });
    try {
      expect(await sqlState(p.query("SELECT 1"))).toBe("42501");
    } finally {
      await p.end();
    }
  });

  it("the trigram extension used by search is installed", async () => {
    const { rows } = await pool(APP_URL!).query("SELECT extname FROM pg_extension WHERE extname = 'pg_trgm'");
    expect(rows).toHaveLength(1);
  });

  it("the server refuses to start as the owner role", async () => {
    const result = await runMain({ DATABASE_URL: OWNER_URL!, VALKEY_URL: VALKEY_URL ?? "redis://default:Hy3nQ8wPz5Rt2Lm6@127.0.0.1:1" });
    expect(result.code).toBe(1);
    expect(result.output).toContain("not restricted enough");
    expect(result.output).not.toContain(new URL(OWNER_URL!).password);
  }, 30_000);
});

describe.skipIf(!APP_URL || !VALKEY_URL)("health against the real services", () => {
  it("answers 200 with the database and Valkey up", async () => {
    const db = createPool(APP_URL!);
    const valkey = createValkey(VALKEY_URL!);
    await valkey.connect();
    const app = await createApp(
      { nodeEnv: "test", corsOrigins: ["http://localhost:8081"] },
      { probes: [databaseProbe(db), valkeyProbe(valkey)], shutdown: [() => db.end(), () => valkey.quit()] },
    );
    await app.init();
    try {
      const res = await request(app.getHttpServer()).get("/v1/health").expect(200);
      expect(res.body).toEqual({ status: "ok", checks: { database: "ok", valkey: "ok" } });
    } finally {
      await app.close();
    }
  });

  it("Valkey refuses clients without the password", async () => {
    const u = new URL(VALKEY_URL!);
    u.password = "";
    u.username = "";
    const anon = new Redis(u.toString(), { lazyConnect: true, maxRetriesPerRequest: 0, enableOfflineQueue: false, retryStrategy: () => null });
    const reported: string[] = [];
    anon.on("error", (e: Error) => reported.push(e.message));
    try {
      // The client logs in while connecting (HELLO), so the refusal arrives as an error event and
      // the connection closes; with the older protocol it would come at the first command. Either
      // way nothing gets through, and the reason is that the password is missing.
      const outcome = await anon.connect().then(() => anon.ping()).then(() => "got through", (e: Error) => e.message);
      expect(outcome).not.toBe("got through");
      expect([outcome, ...reported].join(" ")).toMatch(/NOAUTH|WRONGPASS|Authentication required/i);
    } finally {
      anon.disconnect();
    }
  });
});

/** Runs src/main.ts like the real server, with the given settings, and collects its output. */
function runMain(overrides: Record<string, string>): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", "tsx", join(__dirname, "..", "src", "main.ts")], {
      env: {
        PATH: process.env.PATH ?? "",
        SYSTEMROOT: process.env.SYSTEMROOT ?? "",
        NODE_ENV: "development",
        PORT: "39999",
        DATABASE_OWNER_ROLE: OWNER_ROLE,
        CORS_ORIGINS: "http://localhost:8081",
        WORKOS_CLIENT_ID: "client_01JTESTCLIENT",
        WORKOS_API_KEY: "sk_test_fakekey",
        WORKOS_REDIRECT_URI: "http://localhost:39999/v1/auth/callback",
        WEB_APP_URL: "http://localhost:8081",
        APP_REDIRECT_URIS: "ischoolie://auth",
        ...overrides,
      },
      cwd: join(__dirname, ".."),
    });
    let output = "";
    child.stdout.on("data", (d) => (output += d));
    child.stderr.on("data", (d) => (output += d));
    const timer = setTimeout(() => child.kill(), 25_000);
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });
}
