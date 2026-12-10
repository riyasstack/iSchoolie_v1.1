/**
 * Parity harness (Phase 4): the old API and the new one answer the same request, on the same data,
 * and must agree.
 *
 *   1. Database A is built by the migrations and filled by the old app's own demo seeder (the
 *      deterministic fixtures: 27 people, posts, follows, blocks, lists, messages…), as the live
 *      workspace. Every seeded person gets an adult date of birth.
 *   2. Database B is a byte-for-byte copy of A (CREATE DATABASE … TEMPLATE).
 *   3. The old API's route table (web/src/server/api) runs in this process against A, as the
 *      superuser, exactly as it ran on Vercel (no row-level security).
 *   4. The new API runs against B as the restricted app role, under row-level security.
 *
 * A write is sent to both; ids each side creates are paired up as they first appear, so later
 * reads compare like with like. Old "/api/" links read as "/v1/". Needs the TEST_* database URLs
 * and web/node_modules (npm ci in web/).
 */
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Client, Pool } from "pg";
import request from "supertest";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { createApp } from "../../src/app";
import { createDb } from "../../src/db/client";
import { DbFileStorage } from "../../src/social/storage";
import { runMigrations } from "../../src/db/migrate";
import { MemoryStore } from "../../src/auth/store";
import { hashToken, newToken } from "../../src/auth/tokens";
import type { WorkosPort } from "../../src/auth/workos";
import { createScratchDatabase, dropScratchDatabase, onDatabase, runSql } from "../support/databases";

export const SUPER = process.env.TEST_SUPERUSER_DATABASE_URL;
export const OWNER = process.env.TEST_OWNER_DATABASE_URL;
export const APP = process.env.TEST_DATABASE_URL;
export const parityEnabled = !!(SUPER && OWNER && APP);

const WEB = join(__dirname, "..", "..", "..", "web");
const WEB_SRC = join(WEB, "src");
const webRequire = createRequire(join(WEB, "package.json"));
const importWeb = <T>(path: string): Promise<T> => import(pathToFileURL(join(WEB_SRC, path)).href) as Promise<T>;

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
export interface Reply {
  status: number;
  body: unknown;
}

const noWorkos: WorkosPort = {
  authorizationUrl: () => "https://auth.invalid/",
  authenticate: () => Promise.reject(new Error("not in parity tests")),
  sessionRevoked: async () => false,
  logoutUrl: () => "https://auth.invalid/logout",
  passwordResetUrl: async () => "https://auth.invalid/reset",
};

export class Parity {
  workspaceId = "";
  private workspaceCreatedAt = new Date(0);
  private dbA = "";
  private dbB = "";
  private poolB!: Pool;
  private app!: NestExpressApplication;
  private dispatch!: (req: unknown, segments: string[]) => Promise<Response>;
  private NextRequest!: new (url: string, init?: RequestInit) => unknown;
  private prisma!: { $disconnect(): Promise<void> };
  private users = new Map<string, { id: string; handle: string; token: string }>();
  private current: string | null = null;
  /** Ids created by the old API → the matching ids created by the new one (and back). */
  private oldToNew = new Map<string, string>();
  private newToOld = new Map<string, string>();
  private seedIds = new Set<string>();
  readonly superB = () => onDatabase(SUPER!, this.dbB);
  readonly superA = () => onDatabase(SUPER!, this.dbA);

  async start() {
    this.dbA = await createScratchDatabase(SUPER!, "parity_a");
    await runMigrations(onDatabase(OWNER!, this.dbA), "ischoolie_owner");

    // The old API reads its settings when first used.
    Object.assign(process.env, {
      APP_MODE: "live",
      DATABASE_URL: this.superA(),
      DB_POOL_MAX: "4",
      REALTIME: "off",
      SESSION_SECRET: newToken() + newToken(),
      STORAGE_DRIVER: "db",
      // Sign-in "configured", as in production (nothing here calls WorkOS).
      WORKOS_CLIENT_ID: "client_parity",
      WORKOS_COOKIE_PASSWORD: newToken(),
      NEXT_PUBLIC_WORKOS_REDIRECT_URI: "http://localhost/auth/callback",
    });
    delete process.env.ABLY_API_KEY;
    delete process.env.WORKOS_API_KEY;

    const { prisma } = await importWeb<{ prisma: Record<string, any> }>("server/database/db.ts");
    const { seedWorkspace } = await importWeb<{ seedWorkspace: (tx: unknown, ws: string, now?: Date) => Promise<unknown> }>("server/seed/seeder.ts");
    const { SEED_VERSION } = await importWeb<{ SEED_VERSION: number }>("server/seed/fixtures.ts");
    this.prisma = prisma as { $disconnect(): Promise<void> };

    const ws = await prisma.demoWorkspace.create({ data: { kind: "LIVE", seedVersion: SEED_VERSION, expiresAt: null } });
    this.workspaceId = ws.id;
    this.workspaceCreatedAt = ws.createdAt as Date;
    await prisma.$transaction((tx: unknown) => seedWorkspace(tx, ws.id), { timeout: 120_000 });
    // iSchoolie's reviewer (the demo seed grants it only in demo workspaces).
    await runSql(this.superA(), `INSERT INTO "PlatformGrant" ("workspaceId", "userId", role) SELECT "workspaceId", id, 'ADMIN' FROM "User" WHERE handle = 'ischoolie_team'`);
    // Adults, so every seeded person is a full member in the new API too.
    await runSql(
      this.superA(),
      `INSERT INTO "AccountPrivate" ("userId", "workspaceId", "birthDate") SELECT id, "workspaceId", DATE '1990-01-01' FROM "User"`,
    );

    // Every id that exists before the tests run: these must match exactly, never be paired.
    const idCols = await this.rows<{ table_name: string }>(
      `SELECT table_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'id' AND data_type = 'text'`,
    );
    for (const { table_name } of idCols) {
      for (const r of await this.rows<{ id: string }>(`SELECT id FROM "${table_name}"`)) this.seedIds.add(r.id);
    }

    // B: an exact copy of A (a template copy needs A to have no connections).
    await prisma.$disconnect();
    await runSql(SUPER!, `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${this.dbA}' AND pid <> pg_backend_pid()`);
    this.dbB = `parity_b_${this.dbA.slice("parity_a_".length)}`;
    await runSql(SUPER!, `CREATE DATABASE ${this.dbB} TEMPLATE ${this.dbA}`);
    // The old API's own database never had the Phase 2 guard triggers, which read the request
    // settings only the new API sets. Off in A (as on Neon), on in B.
    await runSql(
      this.superA(),
      `ALTER TABLE "Institution" DISABLE TRIGGER "Institution_guard";
       ALTER TABLE "InstitutionMembership" DISABLE TRIGGER "InstitutionMembership_guard";
       ALTER TABLE "GuardianLink" DISABLE TRIGGER "GuardianLink_guard";`,
    );

    // The new API's sessions, one per person, straight into B.
    const b = new Client({ connectionString: this.superB() });
    await b.connect();
    try {
      const { rows } = await b.query<{ id: string; handle: string }>('SELECT id, handle FROM "User" WHERE "workspaceId" = $1', [ws.id]);
      for (const u of rows) {
        const token = newToken();
        this.users.set(u.handle, { ...u, token });
        await b.query(
          `INSERT INTO "ApiSession" (id, "workspaceId", kind, subject, "userId", "tokenHash", "expiresAt")
           VALUES ($1, $2, 'web', $3, $4, $5, now() + interval '1 day')`,
          [newToken(), ws.id, `parity_${u.handle}`, u.id, hashToken(token)],
        );
      }
    } finally {
      await b.end();
    }

    // The old API: its own dispatcher, told who is asking (as its live mode would have). Its
    // storage finds the seed media relative to the working directory, read once at import.
    const cwd = process.cwd();
    process.chdir(WEB);
    await importWeb("server/storage/index.ts");
    process.chdir(cwd);
    const { routes } = await importWeb<{ routes: unknown[] }>("server/api/routes.ts");
    const { createDispatcher } = await importWeb<{ createDispatcher: (r: unknown[], o: { resolve: () => Promise<unknown> }) => Parity["dispatch"] }>("server/api/http.ts");
    const next = (await import(pathToFileURL(webRequire.resolve("next/server")).href)) as { NextRequest: Parity["NextRequest"] };
    this.NextRequest = next.NextRequest;
    this.dispatch = createDispatcher(routes, { resolve: async () => this.oldContext() });

    // The new API on B, as the app role.
    this.poolB = new Pool({ connectionString: onDatabase(APP!, this.dbB), max: 4 });
    this.app = await createApp(
      { nodeEnv: "test", corsOrigins: ["http://localhost:8081"] },
      {
        probes: [],
        accounts: {
          auth: { workosClientId: "x", workosApiKey: "x", workosRedirectUri: "http://localhost/v1/auth/callback", webAppUrl: "http://localhost:8081", appRedirectUris: ["ischoolie://auth"], trustCloudflare: false },
          db: createDb(this.poolB),
          workspaceId: ws.id,
          store: new MemoryStore(),
          workos: noWorkos,
          storage: new DbFileStorage(createDb(this.poolB), ws.id, join(WEB, "assets", "seed")),
        },
      },
    );
    await this.app.init();
  }

  async stop() {
    await this.app?.close();
    await this.poolB?.end();
    await this.prisma?.$disconnect();
    if (this.dbB) await dropScratchDatabase(SUPER!, this.dbB);
    if (this.dbA) await dropScratchDatabase(SUPER!, this.dbA);
  }

  /** Runs a read on database A (seeded ids are the same in B). */
  async rows<T>(query: string, params: unknown[] = []): Promise<T[]> {
    const c = new Client({ connectionString: this.superA() });
    await c.connect();
    try {
      return (await c.query(query, params)).rows as T[];
    } finally {
      await c.end();
    }
  }

  /** The id of the seeded post whose text starts with this. */
  async postId(textStart: string): Promise<string> {
    const [r] = await this.rows<{ id: string }>(`SELECT id FROM "Post" WHERE "workspaceId" = $1 AND text LIKE $2 || '%' ORDER BY "createdAt" LIMIT 1`, [this.workspaceId, textStart]);
    if (!r) throw new Error(`no seeded post starting "${textStart}"`);
    return r.id;
  }

  /** Who the next requests come from: a seeded handle, or null for a visitor. */
  as(handle: string | null) {
    if (handle && !this.users.has(handle)) throw new Error(`no seeded person ${handle}`);
    this.current = handle;
    return this;
  }

  user(handle: string) {
    const u = this.users.get(handle);
    if (!u) throw new Error(`no seeded person ${handle}`);
    return u;
  }

  private oldContext() {
    const base = {
      mode: "live",
      workspace: { id: this.workspaceId, kind: "LIVE", createdAt: this.workspaceCreatedAt, expiresAt: null },
      capabilities: { switchActor: false, resetWorkspace: false },
    };
    const u = this.current ? this.users.get(this.current)! : null;
    if (!u) return { ...base, viewer: "guest", actor: { id: "guest", handle: "" } };
    return { ...base, viewer: "member", actor: { id: u.id, handle: u.handle }, auth: { subject: `parity_${u.handle}`, email: "", emailVerified: false } };
  }

  /** Both answers, in comparable form (see compare). */
  async same(method: Method, path: string, body?: unknown) {
    return this.compare(await this.both(method, path, body));
  }

  /** Sends the same request to both APIs. Ids in `path` and `body` are written as the old API knows them. */
  async both(method: Method, path: string, body?: unknown): Promise<{ old: Reply; new: Reply }> {
    const oldReply = await this.callOld(method, path, body);
    const newReply = await this.callNew(method, this.toNew(path) as string, this.toNew(body));
    return { old: oldReply, new: newReply };
  }

  async callOld(method: Method, path: string, body?: unknown): Promise<Reply> {
    const url = new URL(`http://localhost/api${path}`);
    const req = new this.NextRequest(url.toString(), {
      method,
      headers: { origin: "http://localhost", host: "localhost", "x-ischoolie-csrf": "1", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const segments = url.pathname.replace(/^\/api\//, "").split("/").filter(Boolean).map(decodeURIComponent);
    const res = await this.dispatch(req, segments);
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }

  async callNew(method: Method, path: string, body?: unknown): Promise<Reply> {
    const u = this.current ? this.users.get(this.current)! : null;
    let r = request(this.app.getHttpServer())[method.toLowerCase() as "get"](`/v1${path}`);
    if (u) r = r.set("cookie", `__Host-isc_session=${u.token}`);
    if (body !== undefined) r = r.send(body as object);
    const res = await r;
    return { status: res.status, body: res.body };
  }

  /** The same request with a different body for each API (e.g. a one-time code each issued). */
  async bothWith(method: Method, path: string, oldBody: unknown, newBody: unknown) {
    return this.compare({ old: await this.callOld(method, path, oldBody), new: await this.callNew(method, this.toNew(path) as string, newBody) });
  }

  /** A multipart form (uploads) to both APIs: text fields and files. */
  async bothForm(path: string, fields: Record<string, string>, files: Record<string, { data: Buffer; name: string; type: string }>) {
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) form.set(k, v);
    for (const [k, f] of Object.entries(files)) form.set(k, new File([new Uint8Array(f.data)], f.name, { type: f.type }));
    const oldReq = new this.NextRequest(`http://localhost/api${path}`, { method: "POST", headers: { origin: "http://localhost", host: "localhost", "x-ischoolie-csrf": "1" }, body: form });
    const res = await this.dispatch(oldReq, path.split("/").filter(Boolean));
    const oldReply = { status: res.status, body: JSON.parse((await res.text()) || "null") as unknown };
    const u = this.current ? this.users.get(this.current)! : null;
    let r = request(this.app.getHttpServer()).post(`/v1${this.toNew(path) as string}`);
    if (u) r = r.set("cookie", `__Host-isc_session=${u.token}`);
    for (const [k, v] of Object.entries(fields)) r = r.field(k, v);
    for (const [k, f] of Object.entries(files)) r = r.attach(k, f.data, { filename: f.name, contentType: f.type });
    const nr = await r;
    return this.compare({ old: oldReply, new: { status: nr.status, body: nr.body } });
  }

  /** A raw-bytes request (upload parts) to the old API. */
  async callOldRaw(method: Method, path: string, data: Buffer): Promise<Reply> {
    const url = `http://localhost/api${path}`;
    const req = new this.NextRequest(url, {
      method,
      headers: { origin: "http://localhost", host: "localhost", "x-ischoolie-csrf": "1", "content-type": "application/octet-stream", "content-length": String(data.length) },
      body: new Uint8Array(data),
    });
    const res = await this.dispatch(req, path.split("/").filter(Boolean));
    return { status: res.status, body: JSON.parse((await res.text()) || "null") };
  }

  /** A raw-bytes request (upload parts) to the new API. */
  async callNewRaw(method: Method, path: string, data: Buffer): Promise<Reply> {
    const u = this.current ? this.users.get(this.current)! : null;
    let r = request(this.app.getHttpServer())[method.toLowerCase() as "put"](`/v1${this.toNew(path) as string}`).set("content-type", "application/octet-stream");
    if (u) r = r.set("cookie", `__Host-isc_session=${u.token}`);
    const res = await r.send(data);
    return { status: res.status, body: res.body };
  }

  /** Raw bytes from both APIs (media delivery): status, the headers that matter, and the bytes. */
  async bothBytes(path: string, headers: Record<string, string> = {}) {
    const url = `http://localhost/api${path}`;
    const res = await this.dispatch(new this.NextRequest(url, { headers: { host: "localhost", ...headers } }), new URL(url).pathname.replace(/^\/api\//, "").split("/").filter(Boolean));
    const pick = (h: (k: string) => string | null | undefined) => Object.fromEntries(["content-type", "cache-control", "content-range", "content-length"].map((k) => [k, h(k) ?? null]));
    const oldOut = { status: res.status, headers: pick((k) => res.headers.get(k)), bytes: Buffer.from(await res.arrayBuffer()).toString("base64") };
    const u = this.current ? this.users.get(this.current)! : null;
    let r = request(this.app.getHttpServer()).get(`/v1${this.toNew(path) as string}`).buffer(true).parse((res2, cb) => {
      const chunks: Buffer[] = [];
      res2.on("data", (c: Buffer) => chunks.push(c));
      res2.on("end", () => cb(null, Buffer.concat(chunks)));
    });
    if (u) r = r.set("cookie", `__Host-isc_session=${u.token}`);
    for (const [k, v] of Object.entries(headers)) r = r.set(k, v);
    const nr = await r;
    const newOut = { status: nr.status, headers: pick((k) => nr.headers[k] as string | undefined), bytes: Buffer.isBuffer(nr.body) ? nr.body.toString("base64") : "" };
    // Errors are JSON in both: compare status and error body (not transport headers).
    if (oldOut.status >= 400 || newOut.status >= 400) {
      const json = (b64: string) => {
        try {
          return JSON.parse(Buffer.from(b64, "base64").toString("utf8")) as unknown;
        } catch {
          return b64;
        }
      };
      return this.compare({ old: { status: oldOut.status, body: json(oldOut.bytes) }, new: { status: newOut.status, body: json(newOut.bytes) } });
    }
    return { old: oldOut, new: newOut };
  }

  /** Replaces ids the old API created with the new API's matching ids. */
  private toNew(x: unknown): unknown {
    if (typeof x === "string") {
      let s = x;
      for (const [o, n] of this.oldToNew) s = s.split(o).join(n);
      return s;
    }
    if (Array.isArray(x)) return x.map((v) => this.toNew(v));
    if (x && typeof x === "object") return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, this.toNew(v)]));
    return x;
  }

  /**
   * The two replies in comparable form: request ids dropped, "/api/" read as "/v1/", timestamps
   * made in the last minute and ids created during the test paired up (first seen, first paired).
   */
  compare(r: { old: Reply; new: Reply }): { old: unknown; new: unknown } {
    const known = new Set<string>();
    const pair = (o: unknown, n: unknown, key: string): [unknown, unknown] => {
      if (key === "requestId") return ["<request>", "<request>"];
      if (typeof o === "string" && typeof n === "string") {
        const oo = o.replace(/\/api\//g, "/v1/");
        if (oo === n) return [oo, n];
        if (isRecentIso(oo) && isRecentIso(n) && Math.abs(Date.parse(oo) - Date.parse(n)) < 60_000) return ["<now>", "<now>"];
        // One-time codes (random per API).
        const CODE = /^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/;
        if (key === "code" && CODE.test(oo) && CODE.test(n)) return ["<code>", "<code>"];
        // System messages' random client keys.
        if (/^sys-[0-9a-f]{32}$/.test(oo) && /^sys-[0-9a-f]{32}$/.test(n)) return ["<sys>", "<sys>"];
        // Keys and links made of parts ("REPLY:<id>", "/v1/media/<id>?v=thumb"): pair part by part.
        const po = oo.split(/([/:?=&])/);
        const pn = n.split(/([/:?=&])/);
        if (po.length > 1 && po.length === pn.length) {
          const parts = po.map((x, i) => pair(x, pn[i], ""));
          return [parts.map((x) => x[0]).join(""), parts.map((x) => x[1]).join("")];
        }
        // Cursors: compare what they encode.
        const co = cursorJson(o);
        const cn = cursorJson(n);
        if (co && cn) {
          const [x, y] = pair(co, cn, key);
          return [`<cursor:${JSON.stringify(x)}>`, `<cursor:${JSON.stringify(y)}>`];
        }
        if (looksLikeId(o) && looksLikeId(n) && !this.seedIds.has(o) && !this.seedIds.has(n)) {
          const mapped = this.oldToNew.get(o);
          if (mapped === n) return [`<id:${n}>`, `<id:${n}>`];
          if (!mapped && !this.newToOld.has(n) && !known.has(o)) {
            this.oldToNew.set(o, n);
            this.newToOld.set(n, o);
            return [`<id:${n}>`, `<id:${n}>`];
          }
        }
        return [oo, n];
      }
      // Lists the old API returned in no defined order: compare them sorted.
      if (UNORDERED.has(key) && Array.isArray(o) && Array.isArray(n)) {
        const key = (x: unknown) => {
          const o = x as { id?: string; userId?: string; tag?: string };
          return String(o.id ?? o.userId ?? o.tag);
        };
        const byId = (a: unknown[]) => [...a].sort((x, y) => key(x).localeCompare(key(y)));
        return pair(byId(o), byId(n), "");
      }
      if (Array.isArray(o) && Array.isArray(n)) {
        const len = Math.max(o.length, n.length);
        const a: unknown[] = [];
        const b: unknown[] = [];
        for (let i = 0; i < len; i++) {
          const [x, y] = pair(o[i], n[i], "");
          a.push(x);
          b.push(y);
        }
        return [a, b];
      }
      if (o && n && typeof o === "object" && typeof n === "object") {
        const keys = new Set([...Object.keys(o), ...Object.keys(n)]);
        const a: Record<string, unknown> = {};
        const b: Record<string, unknown> = {};
        for (const k of keys) {
          const [x, y] = pair((o as Record<string, unknown>)[k], (n as Record<string, unknown>)[k], k);
          if (x !== undefined) a[k] = x;
          if (y !== undefined) b[k] = y;
        }
        return [a, b];
      }
      return [o, n];
    };
    const [o, n] = pair(r.old.body, r.new.body, "");
    return { old: { status: r.old.status, body: o }, new: { status: r.new.status, body: n } };
  }
}

/** A base64url JSON object (the APIs' paging cursors), decoded; otherwise null. */
function cursorJson(s: string): object | null {
  if (!/^[A-Za-z0-9_-]{16,}$/.test(s)) return null;
  try {
    const v: unknown = JSON.parse(Buffer.from(s, "base64url").toString("utf8"));
    return v && typeof v === "object" ? v : null;
  } catch {
    return null;
  }
}

/** Arrays (by key) whose order the old API never defined. */
const UNORDERED = new Set(["participants", "readBy", "hashtags"]);

const isRecentIso = (s: string) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(s) && Math.abs(Date.now() - Date.parse(s)) < 30 * 86400_000;
/** Old ids are cuids or 32-hex; new ones are UUIDs. */
const looksLikeId = (s: string) => /^[a-z0-9]{20,40}$/.test(s) || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(s);
