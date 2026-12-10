/**
 * Starts the API. In order: check the settings, connect to PostgreSQL and make sure the role is
 * the restricted app role, connect to Valkey, find the live workspace, then listen. (Demo mode,
 * APP_MODE=demo: see startDemo.) Any failure stops the process with a
 * message that names the problem (never a secret) so Docker restarts it or the deploy fails.
 */
import { Logger } from "@nestjs/common";
import { createApp } from "./app";
import { EnvError, loadEnv, type Env } from "./config/env";
import { Pool } from "pg";
import { RateLimiter } from "./auth/rate-limit";
import { DemoService } from "./demo/demo.service";
import { assertRestrictedRole, createPool, databaseProbe, UnsafeDatabaseRoleError } from "./infra/database";
import { createValkey, valkeyProbe } from "./infra/valkey";
import { createDb } from "./db/client";
import { ValkeyStore } from "./auth/store";
import { WorkosClient } from "./auth/workos";
import { DbFileStorage } from "./social/storage";

async function main() {
  const log = new Logger("startup");
  let env;
  try {
    env = loadEnv();
  } catch (e) {
    if (e instanceof EnvError) {
      log.error(e.message);
      process.exit(1);
    }
    throw e;
  }

  if (env.mode === "demo") return startDemo(env, log);

  const pool = createPool(env.databaseUrl);
  const valkey = createValkey(env.valkeyUrl);
  const closeAll = async () => {
    await Promise.allSettled([pool.end(), valkey.quit()]);
  };

  let workspaceId: string | null = null;
  try {
    await assertRestrictedRole(pool, env.databaseOwnerRole);
    await valkey.connect();
    workspaceId = (await pool.query<{ id: string | null }>("SELECT rls.live_workspace_id() AS id")).rows[0]?.id ?? null;
  } catch (e) {
    log.error(e instanceof UnsafeDatabaseRoleError ? e.message : `Can't reach a dependency: ${e instanceof Error ? e.message : String(e)}`);
    await closeAll();
    process.exit(1);
  }

  if (!workspaceId) {
    log.error('The database has no live workspace. Run "pnpm --filter @ischoolie/api db:bootstrap" once.');
    await closeAll();
    process.exit(1);
  }

  const db = createDb(pool);
  const app = await createApp(env, {
    probes: [databaseProbe(pool), valkeyProbe(valkey)],
    shutdown: [closeAll],
    accounts: {
      auth: env.auth,
      db,
      workspaceId,
      storage: new DbFileStorage(db, workspaceId, env.seedMediaDir),
      store: new ValkeyStore(valkey),
      workos: new WorkosClient({ clientId: env.auth.workosClientId, apiKey: env.auth.workosApiKey, redirectUri: env.auth.workosRedirectUri }),
    },
  });
  await app.listen(env.port, env.host);
  log.log(`Listening on http://${env.host}:${env.port}/v1 (${env.nodeEnv})`);
}

/**
 * Demo mode: the same API on the demo database (ischoolie_demo), without sign-in. Refuses to start
 * when that database holds the real network, or when the seed role isn't what it should be.
 */
async function startDemo(env: Env, log: Logger) {
  const demo = env.demo!;
  const pool = createPool(env.databaseUrl);
  // Filling a workspace is one long transaction of many short statements; the role allows 60 s each.
  const seedPool = new Pool({ connectionString: demo.seedDatabaseUrl, max: 4, connectionTimeoutMillis: 5_000, idleTimeoutMillis: 30_000, statement_timeout: 60_000, application_name: "ischoolie-demo-seed" });
  const valkey = createValkey(env.valkeyUrl);
  let cleanup: NodeJS.Timeout | undefined;
  const closeAll = async () => {
    clearInterval(cleanup);
    await Promise.allSettled([pool.end(), seedPool.end(), valkey.quit()]);
  };
  const seedDb = createDb(seedPool);
  const db = createDb(pool);
  const clock = Date.now;
  const store = new ValkeyStore(valkey);
  const service = new DemoService(seedDb, demo, new RateLimiter(store), clock);
  try {
    await assertRestrictedRole(pool, env.databaseOwnerRole);
    const { rows } = await seedPool.query<{ user: string }>("SELECT session_user AS user");
    if (rows[0]?.user !== "ischoolie_demo_seed") throw new Error("DEMO_SEED_DATABASE_URL doesn't sign in as ischoolie_demo_seed.");
    if (await service.hasLiveWorkspace()) throw new Error("This database holds the live network. Demo mode only runs on the demo database (ischoolie_demo).");
    await valkey.connect();
  } catch (e) {
    log.error(e instanceof UnsafeDatabaseRoleError ? e.message : `Can't start demo mode: ${e instanceof Error ? e.message : String(e)}`);
    await closeAll();
    process.exit(1);
  }

  const app = await createApp(env, {
    probes: [databaseProbe(pool), valkeyProbe(valkey)],
    shutdown: [closeAll],
    demo: {
      db,
      seedDb,
      store,
      storage: new DbFileStorage(db, null, env.seedMediaDir),
      config: demo,
      web: { webAppUrl: env.auth.webAppUrl, trustCloudflare: env.auth.trustCloudflare },
      clock,
    },
  });
  // Expired demo workspaces are deleted at startup and then every hour.
  const sweep = () =>
    service.cleanupExpired().then(
      (n) => n && log.log(`deleted ${n} expired demo workspace(s)`),
      (e: unknown) => log.error(`demo cleanup failed: ${e instanceof Error ? e.message : String(e)}`),
    );
  void sweep();
  cleanup = setInterval(() => void sweep(), 3600_000);
  cleanup.unref();
  await app.listen(env.port, env.host);
  log.log(`Demo mode: listening on http://${env.host}:${env.port}/v1 (${env.nodeEnv})`);
}

void main();
