/**
 * PostgreSQL connection for the API. The API connects as the restricted app role, never as the
 * role that owns the tables: row-level security (Phase 2) only binds roles that don't own them.
 * assertRestrictedRole() checks this against the live database at startup.
 */
import { Pool } from "pg";
import type { Probe } from "./probes";

export function createPool(databaseUrl: string): Pool {
  return new Pool({
    connectionString: databaseUrl,
    max: 10,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    // A safety net only: the role itself carries the real statement_timeout (docker/postgres).
    statement_timeout: 15_000,
    application_name: "ischoolie-api",
  });
}

export const databaseProbe = (pool: Pool): Probe => ({
  name: "database",
  check: async () => {
    await pool.query("SELECT 1");
  },
});

export class UnsafeDatabaseRoleError extends Error {
  constructor(readonly problems: string[]) {
    super(`The API's database role is not restricted enough:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    this.name = "UnsafeDatabaseRoleError";
  }
}

interface RoleFacts {
  role: string;
  rolsuper: boolean;
  rolbypassrls: boolean;
  rolcreaterole: boolean;
  rolcreatedb: boolean;
  member_of_owner: boolean;
  member_of_bypassrls: boolean;
  owns_database: boolean;
  owned_schemas: string;
  owned_relations: string;
  statement_timeout: string;
}

/**
 * Refuses to run as a role that could get around the database's own protections: a superuser,
 * a role with BYPASSRLS (or able to become one), the owner role (or a member of it), or a role
 * that owns the database, a schema or any table. Also requires a statement timeout on the role.
 */
export async function assertRestrictedRole(pool: Pool, ownerRole: string): Promise<void> {
  const { rows } = await pool.query<RoleFacts>(
    `SELECT r.rolname AS role, r.rolsuper, r.rolbypassrls, r.rolcreaterole, r.rolcreatedb,
            CASE WHEN EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1)
                 THEN pg_has_role(current_user, $1::name, 'MEMBER') ELSE false END AS member_of_owner,
            EXISTS (SELECT 1 FROM pg_roles b WHERE b.rolbypassrls AND b.oid <> r.oid
                      AND pg_has_role(current_user, b.oid, 'MEMBER')) AS member_of_bypassrls,
            (SELECT datdba = r.oid FROM pg_database WHERE datname = current_database()) AS owns_database,
            (SELECT count(*) FROM pg_namespace n
              WHERE n.nspowner = r.oid AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema')::text AS owned_schemas,
            (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE c.relowner = r.oid AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema')::text AS owned_relations,
            current_setting('statement_timeout') AS statement_timeout
       FROM pg_roles r WHERE r.rolname = current_user`,
    [ownerRole],
  );
  const f = rows[0];
  if (!f) throw new UnsafeDatabaseRoleError(["could not read the current role"]);
  const problems: string[] = [];
  if (f.rolsuper) problems.push(`${f.role} is a superuser`);
  if (f.rolbypassrls) problems.push(`${f.role} has BYPASSRLS`);
  if (f.rolcreaterole) problems.push(`${f.role} can create roles`);
  if (f.rolcreatedb) problems.push(`${f.role} can create databases`);
  if (f.role === ownerRole || f.member_of_owner) problems.push(`${f.role} is (or is a member of) the owner role ${ownerRole}`);
  if (f.member_of_bypassrls) problems.push(`${f.role} can act as a role with BYPASSRLS`);
  if (f.owns_database) problems.push(`${f.role} owns the database`);
  if (f.owned_schemas !== "0") problems.push(`${f.role} owns ${f.owned_schemas} schema(s)`);
  if (f.owned_relations !== "0") problems.push(`${f.role} owns ${f.owned_relations} table(s) or other relations`);
  if (f.statement_timeout === "0") problems.push(`${f.role} has no statement_timeout`);
  if (problems.length) throw new UnsafeDatabaseRoleError(problems);
}
