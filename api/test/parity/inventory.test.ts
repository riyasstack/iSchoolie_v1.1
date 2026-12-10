/**
 * Every route of the old API (its own route table, web/src/server/api/routes.ts) exists in the new
 * one at the same path under /v1, in live mode or demo mode, unless it is listed below as moved or
 * replaced on purpose (docs/API_PARITY.md says why). Needs web/node_modules (npm ci in web/).
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { createApp } from "../../src/app";
import { MemoryStore } from "../../src/auth/store";
import type { WorkosPort } from "../../src/auth/workos";
import type { Db } from "../../src/db/client";
import type { FileStorage } from "../../src/social/storage";
import { newToken } from "../../src/auth/tokens";

const WEB = join(__dirname, "..", "..", "..", "web");
const WEB_SRC = join(WEB, "src");
/** Runs wherever the old app's packages are installed (CI's integration job, and locally). */
const enabled = existsSync(join(WEB, "node_modules", ".prisma")) || existsSync(join(WEB, "src", "generated", "prisma"));

/** Old routes the new API doesn't have, on purpose. */
const NOT_PORTED: Record<string, string> = {
  "GET /stream": "Phase 6 (Socket.IO); the session reports realtime \"off\" until then",
  "GET /realtime/token": "Phase 6 (Socket.IO replaces Ably)",
  "POST /app/token": "replaced by POST /v1/auth/app/token (Phase 3, PKCE)",
  "GET /onboarding": "replaced by GET /v1/onboarding (Phase 3; same path, new answer)",
  "POST /onboarding": "replaced by POST /v1/onboarding (Phase 3; needs a date of birth)",
};

/** Same path, written with the new API's parameter names: compare the shape only. */
const shape = (path: string) => path.replace(/:[A-Za-z]+/g, ":p");

/**
 * Whether a new route serves an old one: the same segments, where a parameter of the new route
 * may also stand for a fixed word of the old one (PUT /posts/:id/:toggle serves PUT /posts/:id/like).
 */
function serves(routes: Set<string>, old: string): boolean {
  const [method, path] = old.split(" ") as [string, string];
  const want = shape(path).split("/");
  return [...routes].some((r) => {
    const [m, p] = r.split(" ") as [string, string];
    const have = p.split("/");
    return m === method && have.length === want.length && have.every((seg, i) => seg === want[i] || (seg === ":p" && want[i] !== ""));
  });
}

async function newRoutes(app: NestExpressApplication): Promise<Set<string>> {
  await app.init();
  const router = (app.getHttpAdapter().getInstance() as { router: { stack: { route?: { path: string; methods: Record<string, boolean> } }[] } }).router;
  const out = new Set<string>();
  for (const layer of router.stack) {
    if (!layer.route) continue;
    for (const m of Object.keys(layer.route.methods)) out.add(`${m.toUpperCase()} ${shape(layer.route.path.replace(/^\/v1/, ""))}`);
  }
  await app.close();
  return out;
}

const fake = {} as Db;
const noWorkos = {} as WorkosPort;
const noStorage = {} as FileStorage;

describe.skipIf(!enabled)("route inventory", () => {
  it("every old route is in the new API, or moved on purpose", async () => {
    Object.assign(process.env, { APP_MODE: "live", DATABASE_URL: "postgresql://unused:unused@127.0.0.1:1/unused", SESSION_SECRET: newToken() + newToken(), REALTIME: "off", STORAGE_DRIVER: "db" });
    const { routes } = (await import(pathToFileURL(join(WEB_SRC, "server", "api", "routes.ts")).href)) as { routes: { method: string; pattern: string }[] };
    const old = routes.map((r) => `${r.method} ${r.pattern}`);
    expect(old.length).toBeGreaterThan(200);

    const config = { nodeEnv: "test" as const, corsOrigins: ["http://localhost:8081"] };
    const live = await newRoutes(
      await createApp(config, {
        probes: [],
        accounts: {
          auth: { workosClientId: "x", workosApiKey: "x", workosRedirectUri: "http://localhost/v1/auth/callback", webAppUrl: "http://localhost:8081", appRedirectUris: ["ischoolie://auth"], trustCloudflare: false },
          db: fake,
          workspaceId: "ws",
          store: new MemoryStore(),
          workos: noWorkos,
          storage: noStorage,
        },
      }),
    );
    const demo = await newRoutes(
      await createApp(config, {
        probes: [],
        demo: { db: fake, seedDb: fake, store: new MemoryStore(), storage: noStorage, config: { retentionDays: 7, provisionLimitPerHour: 20 }, web: { webAppUrl: "http://localhost:8081", trustCloudflare: false } },
      }),
    );

    const missing = old.filter((r) => !NOT_PORTED[r] && !serves(live, r) && !serves(demo, r));
    expect(missing).toEqual([]);
    // The list above stays honest: each entry is an old route.
    for (const r of Object.keys(NOT_PORTED)) expect(old).toContain(r);
    // Demo mode serves every social and institution route live mode does.
    const liveOnly = [...live].filter((r) => !demo.has(r) && !/^\w+ \/(auth|onboarding|account|consent)(\/|$)/.test(r));
    expect(liveOnly).toEqual([]);
    console.log(`old routes: ${old.length}; ported: ${old.length - Object.keys(NOT_PORTED).length}; moved on purpose: ${Object.keys(NOT_PORTED).length}`);
  }, 60_000);
});
