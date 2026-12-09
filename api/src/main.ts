/**
 * Starts the API. In order: check the settings, connect to PostgreSQL and make sure the role is
 * the restricted app role, connect to Valkey, find the live workspace, then listen. Any failure stops the process with a
 * message that names the problem (never a secret) so Docker restarts it or the deploy fails.
 */
import { Logger } from "@nestjs/common";
import { createApp } from "./app";
import { EnvError, loadEnv } from "./config/env";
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

void main();
