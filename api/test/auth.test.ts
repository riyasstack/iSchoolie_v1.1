/**
 * Sign-in, sessions, onboarding, age and guardian consent: every route, through real HTTP
 * requests, against a real PostgreSQL built by the migrations and the restricted app role. WorkOS
 * is a fake with the same shape; Valkey is the in-memory store. Needs the TEST_* database URLs
 * (see api/README.md); skipped without them.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { Pool } from "pg";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { createApp } from "../src/app";
import { sql } from "drizzle-orm";
import { createDb } from "../src/db/client";
import { DbFileStorage } from "../src/social/storage";
import { withActor } from "../src/db/tx";
import { runMigrations } from "../src/db/migrate";
import { MemoryStore } from "../src/auth/store";
import { hashToken, newId, newToken, pkceChallenge } from "../src/auth/tokens";
import type { WorkosAccount, WorkosPort } from "../src/auth/workos";
import { LIFETIMES } from "../src/auth/sessions.service";
import type { AuthConfig } from "../src/config/env";
import { createScratchDatabase, dropScratchDatabase, onDatabase } from "./support/databases";

const SUPER = process.env.TEST_SUPERUSER_DATABASE_URL;
const OWNER = process.env.TEST_OWNER_DATABASE_URL;
const APP = process.env.TEST_DATABASE_URL;

const WEB = "https://app.ischoolie.test";
const APP_REDIRECT = "ischoolie://auth";
const auth: AuthConfig = {
  workosClientId: "client_test",
  workosApiKey: "sk_test_fake",
  workosRedirectUri: "https://api.ischoolie.test/v1/auth/callback",
  webAppUrl: WEB,
  appRedirectUris: [APP_REDIRECT],
  // Every test signs in from its own address (CF-Connecting-IP), so rate limits don't collide.
  trustCloudflare: true,
};

/** WorkOS, faked: hands out codes bound to the PKCE challenge it was sent, like the real one. */
class FakeWorkos implements WorkosPort {
  private challenges = new Map<string, string>();
  private codes = new Map<string, { account: WorkosAccount; challenge: string }>();
  revoked = new Set<string>();
  down = false;
  checks = 0;

  authorizationUrl(input: { state: string; codeChallenge: string; screenHint?: string; maxAgeSeconds?: number; loginHint?: string }) {
    this.challenges.set(input.state, input.codeChallenge);
    const u = new URL("https://auth.workos.test/authorize");
    u.searchParams.set("state", input.state);
    u.searchParams.set("code_challenge", input.codeChallenge);
    u.searchParams.set("code_challenge_method", "S256");
    if (input.screenHint) u.searchParams.set("screen_hint", input.screenHint);
    if (input.maxAgeSeconds) u.searchParams.set("max_age", String(input.maxAgeSeconds));
    if (input.loginHint) u.searchParams.set("login_hint", input.loginHint);
    return u.toString();
  }
  /** The user signs in at WorkOS, which sends back a code for that sign-in. */
  issue(state: string, account: WorkosAccount) {
    const code = `wcode_${newToken()}`;
    this.codes.set(code, { account, challenge: this.challenges.get(state)! });
    return code;
  }
  async authenticate(code: string, verifier: string) {
    const c = this.codes.get(code);
    this.codes.delete(code);
    if (!c || pkceChallenge(verifier) !== c.challenge) throw new Error("invalid_grant");
    return c.account;
  }
  async sessionRevoked(_userId: string, sessionId: string) {
    this.checks++;
    if (this.down) throw new Error("WorkOS unreachable");
    return this.revoked.has(sessionId);
  }
  async passwordResetUrl(email: string) {
    if (this.down) throw new Error("WorkOS unreachable");
    return `https://auth.workos.test/reset?email=${encodeURIComponent(email)}`;
  }
  logoutUrl(sessionId: string, returnTo: string) {
    return `https://auth.workos.test/logout?session_id=${sessionId}&return_to=${encodeURIComponent(returnTo)}`;
  }
}

let dbName = "";
let superPool: Pool;
let appPool: Pool;
let app: NestExpressApplication;
let workspaceId = "";
let now = Date.parse("2026-12-09T09:00:00Z");
const workos = new FakeWorkos();
const http = () => request(app.getHttpServer());
let ipCounter = 1;
const newIp = () => `198.51.100.${ipCounter++ % 250}`;

const DAY = 24 * 60 * 60 * 1000;
const yearsAgo = (years: number, plusDays = 0) => {
  const d = new Date(now);
  d.setUTCFullYear(d.getUTCFullYear() - years);
  d.setUTCDate(d.getUTCDate() + plusDays);
  return d.toISOString().slice(0, 10);
};

function account(overrides: Partial<WorkosAccount> = {}): WorkosAccount {
  const id = `user_${newToken().slice(0, 12)}`;
  return { id, email: `${id}@mail.test`, emailVerified: true, name: "Test Person", sessionId: `session_${newToken().slice(0, 12)}`, ...overrides };
}

function cookiesOf(res: request.Response): Record<string, string> {
  const out: Record<string, string> = {};
  for (const c of ([] as string[]).concat(res.headers["set-cookie"] ?? [])) {
    const [pair] = c.split(";");
    const i = pair!.indexOf("=");
    out[pair!.slice(0, i)] = c;
  }
  return out;
}
const cookieValue = (setCookie: string | undefined) => setCookie?.split(";")[0]!.split("=").slice(1).join("=") ?? "";

/** The whole web sign-in; returns the session cookie header to send. */
async function webSignIn(a: WorkosAccount, next = "/home") {
  const ip = newIp();
  const start = await http().get(`/v1/auth/login?next=${encodeURIComponent(next)}`).set("cf-connecting-ip", ip).expect(302);
  const state = new URL(start.headers.location!).searchParams.get("state")!;
  const signin = cookieValue(cookiesOf(start)["__Host-isc_signin"]);
  const code = workos.issue(state, a);
  const back = await http().get(`/v1/auth/callback?code=${code}&state=${state}`).set("cookie", `__Host-isc_signin=${signin}`).set("cf-connecting-ip", ip).expect(303);
  expect(back.headers.location).toBe(`${WEB}${next}`);
  const token = cookieValue(cookiesOf(back)["__Host-isc_session"]);
  expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  return { cookie: `__Host-isc_session=${token}`, token };
}

/** The app's sign-in up to the one-time code. */
async function appCode(a: WorkosAccount) {
  const ip = newIp();
  const verifier = newToken();
  const appState = newToken();
  const start = await http()
    .get(`/v1/auth/app?challenge=${pkceChallenge(verifier)}&state=${appState}&redirect=${encodeURIComponent(APP_REDIRECT)}`)
    .set("cf-connecting-ip", ip)
    .expect(302);
  const state = new URL(start.headers.location!).searchParams.get("state")!;
  const signin = cookieValue(cookiesOf(start)["__Host-isc_signin"]);
  const back = await http().get(`/v1/auth/callback?code=${workos.issue(state, a)}&state=${state}`).set("cookie", `__Host-isc_signin=${signin}`).set("cf-connecting-ip", ip).expect(303);
  const to = new URL(back.headers.location!);
  expect(`${to.protocol}//${to.host}`).toBe(APP_REDIRECT);
  expect(to.searchParams.get("state")).toBe(appState);
  return { code: to.searchParams.get("code")!, verifier, ip };
}

/** The whole app sign-in; returns the Authorization header to send. */
async function appSignIn(a: WorkosAccount) {
  const { code, verifier, ip } = await appCode(a);
  const res = await http().post("/v1/auth/app/token").set("cf-connecting-ip", ip).send({ code, verifier }).expect(200);
  return { authorization: `Bearer ${res.body.data.token}`, token: res.body.data.token as string };
}

type Creds = { cookie: string } | { authorization: string };
const as = (creds: Creds, r: request.Test) => ("cookie" in creds ? r.set("cookie", creds.cookie) : r.set("authorization", creds.authorization));
const session = (creds: Creds) => as(creds, http().get("/v1/session"));
let handleCounter = 0;
const newHandle = () => `user_${Date.now().toString(36).slice(-5)}${handleCounter++}`;

/** Signs in on the web and creates a profile. */
async function member(birthDate = yearsAgo(30), a = account()) {
  const creds = await webSignIn(a);
  const handle = newHandle();
  await as(creds, http().post("/v1/onboarding")).send({ handle, displayName: "Some One", birthDate }).expect(200);
  const s = await session(creds).expect(200);
  return { ...creds, account: a, handle, id: s.body.data.actor.id as string };
}

/** A locked 15-year-old and an adult; the adult consents with the child's code. */
async function consentedChild() {
  const child = await member(yearsAgo(15));
  const parent = await member(yearsAgo(40));
  const { body } = await as(child, http().post("/v1/consent/code")).expect(200);
  await as(parent, http().post("/v1/consent/accept")).send({ code: body.data.code, relationship: "parent" }).expect(200);
  return { child, parent };
}

describe.skipIf(!SUPER || !OWNER || !APP)("sign-in and accounts", () => {
  beforeAll(async () => {
    dbName = await createScratchDatabase(SUPER!, "auth");
    await runMigrations(onDatabase(OWNER!, dbName), "ischoolie_owner");
    const owner = new Pool({ connectionString: onDatabase(OWNER!, dbName), max: 1 });
    await owner.query("SELECT rls.ensure_live_workspace()");
    await owner.end();
    superPool = new Pool({ connectionString: onDatabase(SUPER!, dbName), max: 2 });
    appPool = new Pool({ connectionString: onDatabase(APP!, dbName), max: 4 });
    workspaceId = (await appPool.query<{ id: string }>("SELECT rls.live_workspace_id() AS id")).rows[0]!.id;
    app = await createApp(
      { nodeEnv: "test", corsOrigins: [WEB] },
      { probes: [], accounts: { auth, db: createDb(appPool), workspaceId, store: new MemoryStore(() => now), workos, clock: () => now, storage: new DbFileStorage(createDb(appPool), workspaceId, "") } },
    );
    await app.init();
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await appPool?.end();
    await superPool?.end();
    if (dbName) await dropScratchDatabase(SUPER!, dbName);
  });

  beforeEach(() => {
    workos.down = false;
  });

  // ------------------------------------------------------------------ GET /v1/auth/login
  describe("GET /v1/auth/login", () => {
    it("sends the browser to WorkOS with a PKCE challenge, tied to this browser by a short-lived cookie", async () => {
      const res = await http().get("/v1/auth/login?screen=sign-up").set("cf-connecting-ip", newIp()).expect(302);
      const to = new URL(res.headers.location!);
      expect(to.host).toBe("auth.workos.test");
      expect(to.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(to.searchParams.get("code_challenge_method")).toBe("S256");
      expect(to.searchParams.get("screen_hint")).toBe("sign-up");
      const c = cookiesOf(res)["__Host-isc_signin"]!;
      expect(cookieValue(c)).toBe(to.searchParams.get("state"));
      expect(c).toMatch(/HttpOnly/);
      expect(c).toMatch(/Secure/);
      expect(c).toMatch(/SameSite=Lax/);
      expect(c).toMatch(/Path=\//);
      expect(c).toMatch(/Max-Age=600/);
      expect(res.headers["cache-control"]).toBe("no-store");
    });

    it("only returns to paths inside the web app", async () => {
      for (const next of ["//evil.test/x", "https://evil.test", "/\\evil.test", "evil", "/a b"]) {
        await http().get(`/v1/auth/login?next=${encodeURIComponent(next)}`).set("cf-connecting-ip", newIp()).expect(400);
      }
    });

    it("limits sign-in attempts per address (30 per 10 minutes)", async () => {
      const ip = newIp();
      for (let i = 0; i < 30; i++) await http().get("/v1/auth/login").set("cf-connecting-ip", ip).expect(302);
      const res = await http().get("/v1/auth/login").set("cf-connecting-ip", ip).expect(429);
      expect(res.body.error.code).toBe("RATE_LIMITED");
      await http().get("/v1/auth/login").set("cf-connecting-ip", newIp()).expect(302);
    });
  });

  // ------------------------------------------------------------------ GET /v1/auth/app
  describe("GET /v1/auth/app", () => {
    const challenge = pkceChallenge(newToken());
    const state = newToken();

    it("returns only to an allowed app address (exact match)", async () => {
      for (const redirect of ["ischoolie://evil", "https://evil.test/cb", `${APP_REDIRECT}/x`, `${APP_REDIRECT}?a=1`]) {
        await http().get(`/v1/auth/app?challenge=${challenge}&state=${state}&redirect=${encodeURIComponent(redirect)}`).set("cf-connecting-ip", newIp()).expect(400);
      }
    });

    it("needs the app's S256 challenge and state", async () => {
      await http().get(`/v1/auth/app?challenge=plain&state=${state}&redirect=${encodeURIComponent(APP_REDIRECT)}`).set("cf-connecting-ip", newIp()).expect(400);
      await http().get(`/v1/auth/app?challenge=${challenge}&state=x&redirect=${encodeURIComponent(APP_REDIRECT)}`).set("cf-connecting-ip", newIp()).expect(400);
    });
  });

  // ------------------------------------------------------------------ GET /v1/auth/callback
  describe("GET /v1/auth/callback", () => {
    async function started() {
      const ip = newIp();
      const res = await http().get("/v1/auth/login").set("cf-connecting-ip", ip);
      return { ip, state: new URL(res.headers.location!).searchParams.get("state")!, signin: cookieValue(cookiesOf(res)["__Host-isc_signin"]) };
    }

    it("sets an HttpOnly, Secure, SameSite=Strict, host-only session cookie, and stores only its hash", async () => {
      const ip = newIp();
      const start = await http().get("/v1/auth/login").set("cf-connecting-ip", ip);
      const state = new URL(start.headers.location!).searchParams.get("state")!;
      const signin = cookieValue(cookiesOf(start)["__Host-isc_signin"]);
      const res = await http().get(`/v1/auth/callback?code=${workos.issue(state, account())}&state=${state}`).set("cookie", `__Host-isc_signin=${signin}`).set("cf-connecting-ip", ip).expect(303);
      const c = cookiesOf(res)["__Host-isc_session"]!;
      expect(c).toMatch(/HttpOnly/);
      expect(c).toMatch(/Secure/);
      expect(c).toMatch(/SameSite=Strict/);
      expect(c).toMatch(/Path=\//);
      expect(c).not.toMatch(/Domain=/i);
      const token = cookieValue(c);
      const stored = await superPool.query('SELECT "tokenHash" FROM "ApiSession" WHERE "tokenHash" = $1 OR "tokenHash" = $2', [token, hashToken(token)]);
      expect(stored.rows).toEqual([{ tokenHash: hashToken(token) }]);
      // The sign-in cookie is cleared.
      expect(cookiesOf(res)["__Host-isc_signin"]).toMatch(/Expires=Thu, 01 Jan 1970/);
    });

    it("refuses a sign-in finished in another browser (no or wrong sign-in cookie)", async () => {
      const { ip, state } = await started();
      const code = workos.issue(state, account());
      const res = await http().get(`/v1/auth/callback?code=${code}&state=${state}`).set("cf-connecting-ip", ip).expect(303);
      expect(res.headers.location).toBe(`${WEB}/login?error=expired`);
      expect(cookiesOf(res)["__Host-isc_session"]).toBeUndefined();
      const other = await started();
      const wrong = await http().get(`/v1/auth/callback?code=${code}&state=${state}`).set("cookie", `__Host-isc_signin=${other.signin}`).set("cf-connecting-ip", ip).expect(303);
      expect(wrong.headers.location).toBe(`${WEB}/login?error=expired`);
    });

    it("finishes each sign-in once", async () => {
      const { ip, state, signin } = await started();
      const a = account();
      await http().get(`/v1/auth/callback?code=${workos.issue(state, a)}&state=${state}`).set("cookie", `__Host-isc_signin=${signin}`).set("cf-connecting-ip", ip).expect(303);
      const again = await http().get(`/v1/auth/callback?code=${workos.issue(state, a)}&state=${state}`).set("cookie", `__Host-isc_signin=${signin}`).set("cf-connecting-ip", ip).expect(303);
      expect(again.headers.location).toBe(`${WEB}/login?error=expired`);
      expect(cookiesOf(again)["__Host-isc_session"]).toBeUndefined();
    });

    it("expires a sign-in left for more than 10 minutes", async () => {
      const { ip, state, signin } = await started();
      now += 11 * 60_000;
      const res = await http().get(`/v1/auth/callback?code=${workos.issue(state, account())}&state=${state}`).set("cookie", `__Host-isc_signin=${signin}`).set("cf-connecting-ip", ip).expect(303);
      expect(res.headers.location).toBe(`${WEB}/login?error=expired`);
    });

    it("reports a cancelled sign-in back to the web app or the app", async () => {
      const web = await started();
      const res = await http().get(`/v1/auth/callback?error=access_denied&state=${web.state}`).set("cookie", `__Host-isc_signin=${web.signin}`).set("cf-connecting-ip", web.ip).expect(303);
      expect(res.headers.location).toBe(`${WEB}/login?error=cancelled`);

      const ip = newIp();
      const appState = newToken();
      const start = await http().get(`/v1/auth/app?challenge=${pkceChallenge(newToken())}&state=${appState}&redirect=${encodeURIComponent(APP_REDIRECT)}`).set("cf-connecting-ip", ip);
      const state = new URL(start.headers.location!).searchParams.get("state")!;
      const signin = cookieValue(cookiesOf(start)["__Host-isc_signin"]);
      const back = await http().get(`/v1/auth/callback?error=access_denied&state=${state}`).set("cookie", `__Host-isc_signin=${signin}`).set("cf-connecting-ip", ip).expect(303);
      expect(back.headers.location).toBe(`${APP_REDIRECT}?error=cancelled&state=${appState}`);
    });

    it("refuses a code WorkOS doesn't accept", async () => {
      const { ip, state, signin } = await started();
      const res = await http().get(`/v1/auth/callback?code=forged&state=${state}`).set("cookie", `__Host-isc_signin=${signin}`).set("cf-connecting-ip", ip).expect(303);
      expect(res.headers.location).toBe(`${WEB}/login?error=failed`);
    });

    it("refuses a suspended profile", async () => {
      const m = await member();
      await superPool.query('UPDATE "User" SET suspended = true WHERE id = $1', [m.id]);
      const { ip, state, signin } = await started();
      const res = await http().get(`/v1/auth/callback?code=${workos.issue(state, m.account)}&state=${state}`).set("cookie", `__Host-isc_signin=${signin}`).set("cf-connecting-ip", ip).expect(303);
      expect(res.headers.location).toBe(`${WEB}/login?error=suspended`);
      expect(cookiesOf(res)["__Host-isc_session"]).toBeUndefined();
    });
  });

  // ------------------------------------------------------------------ POST /v1/auth/app/token
  describe("POST /v1/auth/app/token", () => {
    it("swaps the one-time code for a token only with the app's own PKCE verifier, once", async () => {
      const { code, verifier, ip } = await appCode(account());
      const wrong = await http().post("/v1/auth/app/token").set("cf-connecting-ip", ip).send({ code, verifier: newToken() }).expect(400);
      expect(wrong.body.error.code).toBe("INVALID_CODE");
      const ok = await http().post("/v1/auth/app/token").set("cf-connecting-ip", ip).send({ code, verifier }).expect(200);
      expect(ok.body.data.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(ok.headers["cache-control"]).toBe("private, no-store");
      await http().post("/v1/auth/app/token").set("cf-connecting-ip", ip).send({ code, verifier }).expect(400);
      await session({ authorization: `Bearer ${ok.body.data.token}` }).expect(200);
    });

    it("expires the code after 5 minutes", async () => {
      const { code, verifier, ip } = await appCode(account());
      now += 5 * 60_000 + 1000;
      await http().post("/v1/auth/app/token").set("cf-connecting-ip", ip).send({ code, verifier }).expect(400);
    });

    it("rejects malformed input and extra fields", async () => {
      await http().post("/v1/auth/app/token").set("cf-connecting-ip", newIp()).send({ code: "x", verifier: "y" }).expect(400);
      await http().post("/v1/auth/app/token").set("cf-connecting-ip", newIp()).send({ code: newToken(), verifier: newToken(), extra: 1 }).expect(400);
    });

    it("limits attempts per address", async () => {
      const ip = newIp();
      for (let i = 0; i < 30; i++) await http().post("/v1/auth/app/token").set("cf-connecting-ip", ip).send({ code: newToken(), verifier: newToken() }).expect(400);
      await http().post("/v1/auth/app/token").set("cf-connecting-ip", ip).send({ code: newToken(), verifier: newToken() }).expect(429);
    });
  });

  // ------------------------------------------------------------------ GET /v1/session
  describe("GET /v1/session", () => {
    it("says guest without a session, and 401 for a token that isn't one", async () => {
      expect((await http().get("/v1/session").expect(200)).body.data).toMatchObject({ viewer: "guest", account: null, actor: { id: "guest", displayName: "Guest" } });
      const res = await http().get("/v1/session").set("cookie", `__Host-isc_session=${newToken()}`).expect(401);
      expect(res.body.error.code).toBe("SESSION_EXPIRED");
      await http().get("/v1/session").set("authorization", `Bearer ${newToken()}`).expect(401);
    });

    it("says onboarding after a first sign-in", async () => {
      const a = account();
      const web = await webSignIn(a);
      const res = await session(web).expect(200);
      expect(res.body.data).toMatchObject({ viewer: "onboarding", account: { email: a.email, emailVerified: true }, actor: { displayName: "New account" } });
      expect(res.headers["cache-control"]).toBe("private, no-store");
    });

    it("accepts each token only as its own kind (web cookie, app bearer)", async () => {
      const web = await webSignIn(account());
      const app = await appSignIn(account());
      await http().get("/v1/session").set("authorization", `Bearer ${web.token}`).expect(401);
      await http().get("/v1/session").set("cookie", `__Host-isc_session=${app.token}`).expect(401);
    });

    it("ends a web session after 7 days unused", async () => {
      const web = await webSignIn(account());
      now += 7 * DAY + 60_000;
      await session(web).expect(401);
    });

    it("ends a web session 30 days after sign-in even while it's used", async () => {
      workos.down = true; // no WorkOS checks: only our own limits apply
      const web = await webSignIn(account());
      for (let day = 6; day < 30; day += 6) {
        now += 6 * DAY;
        await session(web).expect(200);
      }
      now += 6 * DAY;
      await session(web).expect(401);
    });

    it("keeps an app session while used, ends it after 60 days unused", async () => {
      workos.down = true;
      const app = await appSignIn(account());
      now += 50 * DAY;
      await session(app).expect(200);
      now += 50 * DAY;
      await session(app).expect(200);
      now += LIFETIMES.appIdle + 60_000;
      await session(app).expect(401);
    });

    it("ends the session when WorkOS ended it (sign-out elsewhere, password reset), checking every 5 minutes", async () => {
      const a = account();
      const web = await webSignIn(a);
      workos.revoked.add(a.sessionId!);
      await session(web).expect(200); // checked less than 5 minutes ago
      now += LIFETIMES.workosCheck + 1000;
      await session(web).expect(401);
      const left = await superPool.query('SELECT 1 FROM "ApiSession" WHERE "tokenHash" = $1', [hashToken(web.token)]);
      expect(left.rowCount).toBe(0);
    });

    it("keeps the session while WorkOS can't be reached", async () => {
      const web = await webSignIn(account());
      workos.down = true;
      now += LIFETIMES.workosCheck + 1000;
      await session(web).expect(200);
    });

    it("ends every session of a profile iSchoolie suspends", async () => {
      const m = await member();
      const app = await appSignIn(m.account);
      await superPool.query('UPDATE "User" SET suspended = true WHERE id = $1', [m.id]);
      const res = await session(m).expect(403);
      expect(res.body.error.code).toBe("ACCOUNT_SUSPENDED");
      const left = await superPool.query('SELECT 1 FROM "ApiSession" WHERE "userId" = $1', [m.id]);
      expect(left.rowCount).toBe(0);
      await session(app).expect(401);
    });
  });

  // ------------------------------------------------------------------ POST /v1/auth/logout
  describe("POST /v1/auth/logout", () => {
    it("ends this session, clears the cookie and returns WorkOS's sign-out page", async () => {
      const a = account();
      const web = await webSignIn(a);
      const res = await as(web, http().post("/v1/auth/logout")).expect(200);
      expect(res.body.data.logoutUrl).toBe(`https://auth.workos.test/logout?session_id=${a.sessionId}&return_to=${encodeURIComponent(WEB)}`);
      expect(cookiesOf(res)["__Host-isc_session"]).toMatch(/Expires=Thu, 01 Jan 1970/);
      await session(web).expect(401);
    });

    it("ends an app session", async () => {
      const app = await appSignIn(account());
      await as(app, http().post("/v1/auth/logout")).expect(200);
      await session(app).expect(401);
    });

    it("is refused from another site (cross-site request forgery)", async () => {
      const web = await webSignIn(account());
      await as(web, http().post("/v1/auth/logout")).set("origin", "https://evil.test").set("sec-fetch-site", "cross-site").expect(403);
      await session(web).expect(200);
    });

    it("answers without a session too", async () => {
      expect((await http().post("/v1/auth/logout").expect(200)).body.data).toEqual({ logoutUrl: null });
    });
  });

  // ------------------------------------------------------------------ POST /v1/auth/password
  describe("POST /v1/auth/password", () => {
    it("sends someone who signed in within 10 minutes to WorkOS's page for a new password", async () => {
      const a = account();
      const web = await webSignIn(a);
      const res = await as(web, http().post("/v1/auth/password")).expect(303);
      expect(res.headers.location).toBe(`https://auth.workos.test/reset?email=${encodeURIComponent(a.email)}`);
    });

    it("asks for a fresh sign-in first when the last one is older", async () => {
      const a = account();
      const web = await webSignIn(a);
      now += 11 * 60_000;
      workos.down = true; // no WorkOS session check in the way
      const res = await as(web, http().post("/v1/auth/password")).expect(303);
      const to = new URL(res.headers.location!);
      expect(to.host).toBe("auth.workos.test");
      expect(to.searchParams.get("max_age")).toBe("600");
      expect(to.searchParams.get("login_hint")).toBe(a.email);
      expect(cookiesOf(res)["__Host-isc_signin"]).toBeDefined();
    });

    it("needs a session, and refuses other sites", async () => {
      expect((await http().post("/v1/auth/password").expect(303)).headers.location).toBe(`${WEB}/signin?next=${encodeURIComponent("/settings/account")}`);
      const web = await webSignIn(account());
      await as(web, http().post("/v1/auth/password")).set("origin", "https://evil.test").set("sec-fetch-site", "cross-site").expect(403);
    });

    it("says so when WorkOS can't be reached", async () => {
      const web = await webSignIn(account());
      workos.down = true;
      expect((await as(web, http().post("/v1/auth/password")).expect(303)).headers.location).toBe(`${WEB}/settings/account?password=failed`);
    });
  });

  // ------------------------------------------------------------------ onboarding
  describe("GET /v1/onboarding and /v1/onboarding/handle", () => {
    it("needs a signed-in account without a profile", async () => {
      await http().get("/v1/onboarding").expect(401);
      const m = await member();
      await as(m, http().get("/v1/onboarding")).expect(403);
      const web = await webSignIn(account({ name: "Asha Rao" }));
      expect((await as(web, http().get("/v1/onboarding")).expect(200)).body.data.suggestion).toEqual({ displayName: "Asha Rao", handle: "" });
    });

    it("checks usernames with the shared rules, ignoring case for taken ones", async () => {
      const m = await member();
      const web = await webSignIn(account());
      const check = async (handle: string) => (await as(web, http().get(`/v1/onboarding/handle?handle=${encodeURIComponent(handle)}`)).expect(200)).body.data;
      expect(await check("ab")).toEqual({ available: false, reason: "Use 4–15 letters, numbers, or underscores." });
      expect(await check("settings")).toEqual({ available: false, reason: "That username is reserved." });
      expect(await check(m.handle.toUpperCase())).toEqual({ available: false, reason: "That username has been taken." });
      expect(await check("free_name_1")).toEqual({ available: true, reason: null });
    });
  });

  describe("POST /v1/onboarding", () => {
    const body = (birthDate = yearsAgo(30), handle = newHandle()) => ({ handle, displayName: "  New   Person ", birthDate });

    it("creates the profile, private date of birth and identity, and links the session", async () => {
      const a = account();
      const web = await webSignIn(a);
      const input = body();
      const res = await as(web, http().post("/v1/onboarding")).send(input).expect(200);
      expect(res.body.data).toEqual({ handle: input.handle });
      const s = (await session(web).expect(200)).body.data;
      expect(s).toMatchObject({ viewer: "member", actor: { handle: input.handle, displayName: "New Person" } });
      const rows = await superPool.query(
        `SELECT u."isSeedActor", p."birthDate"::text AS birth, i.provider, s."userId" = u.id AS linked
           FROM "User" u JOIN "AccountPrivate" p ON p."userId" = u.id JOIN "AuthIdentity" i ON i."userId" = u.id
           JOIN "Preferences" pr ON pr."userId" = u.id JOIN "ApiSession" s ON s."tokenHash" = $2
          WHERE u.id = $1`,
        [s.actor.id, hashToken(web.token)],
      );
      expect(rows.rows).toEqual([{ isSeedActor: false, birth: input.birthDate, provider: "workos", linked: true }]);
    });

    it("links the account's other sessions on their next request", async () => {
      const a = account();
      const app = await appSignIn(a);
      const web = await webSignIn(a);
      await as(web, http().post("/v1/onboarding")).send(body()).expect(200);
      expect((await session(app).expect(200)).body.data.viewer).toBe("member");
    });

    it("refuses under 13 and stores nothing", async () => {
      const a = account();
      const web = await webSignIn(a);
      const res = await as(web, http().post("/v1/onboarding")).send(body(yearsAgo(13, 1))).expect(403);
      expect(res.body.error.code).toBe("UNDER_MINIMUM_AGE");
      const rows = await superPool.query('SELECT 1 FROM "AuthIdentity" WHERE subject = $1', [a.id]);
      expect(rows.rowCount).toBe(0);
      expect((await session(web).expect(200)).body.data.viewer).toBe("onboarding");
      await as(web, http().post("/v1/onboarding")).send(body(yearsAgo(13))).expect(200);
    });

    it("locks 13-17 until consent", async () => {
      const web = await webSignIn(account());
      await as(web, http().post("/v1/onboarding")).send(body(yearsAgo(17, 1))).expect(200);
      expect((await session(web).expect(200)).body.data).toMatchObject({ viewer: "locked", actor: { displayName: "New Person" } });
    });

    it("needs a confirmed email address", async () => {
      const web = await webSignIn(account({ emailVerified: false }));
      expect((await as(web, http().post("/v1/onboarding")).send(body()).expect(403)).body.error.code).toBe("EMAIL_NOT_VERIFIED");
    });

    it("rejects bad usernames, names and dates", async () => {
      const web = await webSignIn(account());
      await as(web, http().post("/v1/onboarding")).send(body(yearsAgo(30), "a b")).expect(400);
      await as(web, http().post("/v1/onboarding")).send(body(yearsAgo(30), "settings")).expect(400);
      await as(web, http().post("/v1/onboarding")).send({ ...body(), displayName: "   " }).expect(400);
      await as(web, http().post("/v1/onboarding")).send({ ...body(), displayName: "x".repeat(51) }).expect(400);
      await as(web, http().post("/v1/onboarding")).send(body("2010-02-30")).expect(400);
      await as(web, http().post("/v1/onboarding")).send(body("2099-01-01")).expect(400);
      await as(web, http().post("/v1/onboarding")).send({ ...body(), isSeedActor: true }).expect(400);
    });

    it("refuses a username someone has (any case), including at the same moment", async () => {
      const m = await member();
      const web = await webSignIn(account());
      await as(web, http().post("/v1/onboarding")).send(body(yearsAgo(30), m.handle.toUpperCase())).expect(409);

      const one = await webSignIn(account());
      const two = await webSignIn(account());
      const handle = newHandle();
      const results = await Promise.all([one, two].map((w) => as(w, http().post("/v1/onboarding")).send(body(yearsAgo(30), handle))));
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    });

    it("can't run twice for one account", async () => {
      const m = await member();
      expect((await as(m, http().post("/v1/onboarding")).send(body()).expect(403)).body.error.code).toBe("NOT_ALLOWED");
    });

    it("needs a session", async () => {
      await http().post("/v1/onboarding").send(body()).expect(401);
    });
  });

  // ------------------------------------------------------------------ POST /v1/account/age
  describe("POST /v1/account/age", () => {
    /** A profile from the old app: identity, no date of birth. */
    async function legacyMember() {
      const a = account();
      const id = newId();
      await superPool.query(`INSERT INTO "User" (id, "workspaceId", handle, "handleLower", "displayName", "isSeedActor") VALUES ($1, $2, $3, lower($3), 'Old Member', false)`, [id, workspaceId, newHandle()]);
      await superPool.query(`INSERT INTO "AuthIdentity" (id, provider, subject, "userId") VALUES ($1, 'workos', $2, $3)`, [newId(), a.id, id]);
      return { ...(await webSignIn(a)), id };
    }

    it("asks an older profile for its date of birth before anything else", async () => {
      const m = await legacyMember();
      expect((await session(m).expect(200)).body.data.viewer).toBe("needs_age");
      expect((await as(m, http().post("/v1/consent/accept")).send({ code: "ABCD-EFGH-JKMN", relationship: "parent" }).expect(403)).body.error.code).toBe("AGE_REQUIRED");
      await as(m, http().post("/v1/account/age")).send({ birthDate: yearsAgo(25) }).expect(200);
      expect((await session(m).expect(200)).body.data.viewer).toBe("member");
      await as(m, http().post("/v1/account/age")).send({ birthDate: yearsAgo(30) }).expect(403);
    });

    it("keeps an under-13 date, so the account stays closed", async () => {
      const m = await legacyMember();
      expect((await as(m, http().post("/v1/account/age")).send({ birthDate: yearsAgo(10) }).expect(403)).body.error.code).toBe("UNDER_MINIMUM_AGE");
      expect((await session(m).expect(200)).body.data.viewer).toBe("under_minimum_age");
      await as(m, http().post("/v1/account/age")).send({ birthDate: yearsAgo(30) }).expect(403);
      await as(m, http().post("/v1/consent/code")).expect(403);
      await as(m, http().post("/v1/auth/logout")).expect(200);
    });

    it("rejects impossible dates and needs a session", async () => {
      const m = await legacyMember();
      await as(m, http().post("/v1/account/age")).send({ birthDate: "2001-13-01" }).expect(400);
      await http().post("/v1/account/age").send({ birthDate: yearsAgo(30) }).expect(401);
    });
  });

  // ------------------------------------------------------------------ guardian consent
  describe("POST /v1/consent/code", () => {
    it("gives a locked member a 7-day code; a new code replaces the old one", async () => {
      const child = await member(yearsAgo(15));
      const parent = await member(yearsAgo(40));
      const first = (await as(child, http().post("/v1/consent/code")).expect(200)).body.data;
      expect(first.code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
      expect(Date.parse(first.expiresAt) - now).toBe(7 * DAY);
      const second = (await as(child, http().post("/v1/consent/code")).expect(200)).body.data;
      await as(parent, http().post("/v1/consent/accept")).send({ code: first.code, relationship: "parent" }).expect(400);
      await as(parent, http().post("/v1/consent/accept")).send({ code: second.code, relationship: "parent" }).expect(200);
      const stored = await superPool.query('SELECT "codeHash" FROM "GuardianConsentRequest" WHERE "childId" = $1', [child.id]);
      expect(JSON.stringify(stored.rows)).not.toContain(second.code);
    });

    it("is only for locked members", async () => {
      const adult = await member();
      expect((await as(adult, http().post("/v1/consent/code")).expect(403)).body.error.code).toBe("NOT_ALLOWED");
      await http().post("/v1/consent/code").expect(401);
    });

    it("limits codes to 5 an hour", async () => {
      const child = await member(yearsAgo(14));
      for (let i = 0; i < 5; i++) await as(child, http().post("/v1/consent/code")).expect(200);
      await as(child, http().post("/v1/consent/code")).expect(429);
    });
  });

  describe("POST /v1/consent/accept", () => {
    it("unlocks the child when an adult enters their code; the code works once", async () => {
      const child = await member(yearsAgo(16));
      const parent = await member(yearsAgo(45));
      const blocked = await as(child, http().post("/v1/consent/accept")).send({ code: "ABCD-EFGH-JKMN", relationship: "parent" }).expect(403);
      expect(blocked.body.error.code).toBe("GUARDIAN_CONSENT_REQUIRED");
      const { code } = (await as(child, http().post("/v1/consent/code")).expect(200)).body.data;
      const res = await as(parent, http().post("/v1/consent/accept")).send({ code: code.toLowerCase(), relationship: "guardian" }).expect(200);
      expect(res.body.data.child).toEqual({ id: child.id, handle: child.handle, displayName: "Some One" });
      expect((await session(child).expect(200)).body.data.viewer).toBe("member");
      const other = await member(yearsAgo(50));
      expect((await as(other, http().post("/v1/consent/accept")).send({ code, relationship: "parent" }).expect(400)).body.error.code).toBe("INVALID_CODE");
    });

    it("only an adult can consent", async () => {
      const { child: teen } = await consentedChild(); // a 15-year-old member now
      const child = await member(yearsAgo(14));
      const { code } = (await as(child, http().post("/v1/consent/code")).expect(200)).body.data;
      expect((await as(teen, http().post("/v1/consent/accept")).send({ code, relationship: "parent" }).expect(403)).body.error.code).toBe("ADULT_REQUIRED");
    });

    it("refuses an expired code", async () => {
      const child = await member(yearsAgo(15));
      const parent = await member(yearsAgo(40));
      const { code } = (await as(child, http().post("/v1/consent/code")).expect(200)).body.data;
      now += 7 * DAY + 60_000;
      // Sign the parent in again: their web session ended after 7 days unused.
      const fresh = await webSignIn(parent.account);
      await as(fresh, http().post("/v1/consent/accept")).send({ code, relationship: "parent" }).expect(400);
    });

    it("limits guesses to 10 an hour", async () => {
      const parent = await member(yearsAgo(40));
      for (let i = 0; i < 10; i++) await as(parent, http().post("/v1/consent/accept")).send({ code: "ABCD-EFGH-JKMN", relationship: "parent" }).expect(400);
      await as(parent, http().post("/v1/consent/accept")).send({ code: "ABCD-EFGH-JKMN", relationship: "parent" }).expect(429);
    });

    it("rejects unknown relationships", async () => {
      const parent = await member(yearsAgo(40));
      await as(parent, http().post("/v1/consent/accept")).send({ code: "ABCD-EFGH-JKMN", relationship: "friend" }).expect(400);
    });
  });

  describe("POST /v1/consent/withdraw", () => {
    it("lets the guardian who consented withdraw it, locking the child again", async () => {
      const { child, parent } = await consentedChild();
      await as(parent, http().post("/v1/consent/withdraw")).send({ childId: child.id }).expect(200);
      expect((await session(child).expect(200)).body.data.viewer).toBe("locked");
      expect((await as(parent, http().post("/v1/consent/withdraw")).send({ childId: child.id }).expect(409)).body.error.code).toBe("CONFLICT");
      const history = await superPool.query('SELECT granted FROM "AccountConsent" WHERE "childId" = $1 ORDER BY "createdAt"', [child.id]);
      expect(history.rows).toEqual([{ granted: true }, { granted: false }]);
    });
  });

  describe("GET /v1/consent", () => {
    it("shows a child their status, and a guardian the children they consented for", async () => {
      const child = await member(yearsAgo(15));
      expect((await as(child, http().get("/v1/consent")).expect(200)).body.data.asChild).toEqual({ status: "none", pendingCodeExpiresAt: null });
      await as(child, http().post("/v1/consent/code")).expect(200);
      expect((await as(child, http().get("/v1/consent")).expect(200)).body.data.asChild.pendingCodeExpiresAt).not.toBeNull();

      const { child: c2, parent } = await consentedChild();
      expect((await as(c2, http().get("/v1/consent")).expect(200)).body.data.asChild.status).toBe("granted");
      expect((await as(parent, http().get("/v1/consent")).expect(200)).body.data).toEqual({
        asChild: null,
        asGuardian: [{ id: c2.id, handle: c2.handle, displayName: "Some One", consentActive: true }],
      });
      await http().get("/v1/consent").expect(401);
    });
  });

  // ------------------------------------------------------------------ user A can't read or change user B's data
  describe("isolation between people", () => {
    it("each session shows only its own person", async () => {
      const a = await member();
      const b = await member();
      expect((await session(a).expect(200)).body.data.actor.id).toBe(a.id);
      expect((await session(b).expect(200)).body.data.actor.id).toBe(b.id);
    });

    it("signing out ends only your own session", async () => {
      const a = await member();
      const b = await member();
      await as(a, http().post("/v1/auth/logout")).expect(200);
      await session(a).expect(401);
      await session(b).expect(200);
    });

    it("someone else can't withdraw a guardian's consent or see the children they consented for", async () => {
      const { child, parent } = await consentedChild();
      const stranger = await member(yearsAgo(40));
      expect((await as(stranger, http().post("/v1/consent/withdraw")).send({ childId: child.id }).expect(404)).body.error.code).toBe("NOT_FOUND");
      expect((await as(stranger, http().get("/v1/consent")).expect(200)).body.data).toEqual({ asChild: null, asGuardian: [] });
      expect((await session(child).expect(200)).body.data.viewer).toBe("member");
      expect((await as(parent, http().get("/v1/consent")).expect(200)).body.data.asGuardian).toHaveLength(1);
    });

    it("in the database, a person sees only their own sessions, date of birth and consent codes", async () => {
      const { child, parent } = await consentedChild();
      const b = await member();
      const db = createDb(appPool);
      const seen = await withActor(db, { workspaceId, userId: b.id }, async (tx) => {
        const q = async (text: string) => (await tx.execute(sql.raw(text))).rows as Array<{ u: string }>;
        return {
          sessions: await q('SELECT "userId" AS u FROM "ApiSession"'),
          births: await q('SELECT "userId" AS u FROM "AccountPrivate"'),
          codes: await q('SELECT "childId" AS u FROM "GuardianConsentRequest"'),
          consent: await q('SELECT "childId" AS u FROM "AccountConsent"'),
        };
      });
      expect(new Set(seen.sessions.map((r) => r.u))).toEqual(new Set([b.id]));
      expect(seen.births.map((r) => r.u)).toEqual([b.id]);
      expect(seen.codes).toEqual([]);
      expect(seen.consent).toEqual([]);
      expect([child.id, parent.id]).not.toContain(b.id);
    });
  });
});
