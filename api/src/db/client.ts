/**
 * The typed database client. Queries go through withActor() (./tx.ts) so row-level security knows
 * who is asking; a query outside it sees no rows at all.
 */
import type { Pool } from "pg";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import * as tables from "./schema";
import * as relations from "./relations";

const schema = { ...tables, ...relations };

export type Db = NodePgDatabase<typeof schema>;

export function createDb(pool: Pool): Db {
  return drizzle({ client: pool, schema });
}

export { schema };
