/**
 * Starts the API. In order: check the settings, connect to PostgreSQL and make sure the role is
 * the restricted app role, connect to Valkey, then listen. Any failure stops the process with a
 * message that names the problem (never a secret) so Docker restarts it or the deploy fails.
 */
import { Logger } from "@nestjs/common";
import { createApp } from "./app";
import { EnvError, loadEnv } from "./config/env";
import { assertRestrictedRole, createPool, databaseProbe, UnsafeDatabaseRoleError } from "./infra/database";
import { createValkey, valkeyProbe } from "./infra/valkey";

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

  try {
    await assertRestrictedRole(pool, env.databaseOwnerRole);
    await valkey.connect();
  } catch (e) {
    log.error(e instanceof UnsafeDatabaseRoleError ? e.message : `Can't reach a dependency: ${e instanceof Error ? e.message : String(e)}`);
    await closeAll();
    process.exit(1);
  }

  const app = await createApp(env, { probes: [databaseProbe(pool), valkeyProbe(valkey)], shutdown: [closeAll] });
  await app.listen(env.port, env.host);
  log.log(`Listening on http://${env.host}:${env.port}/v1 (${env.nodeEnv})`);
}

void main();
