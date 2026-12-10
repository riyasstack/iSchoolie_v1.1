-- Database roles for iSchoolie (cluster-wide). Runs once, as the superuser, when the database
-- server is first created (docker/postgres/init/10-roles.sh passes the passwords in as psql
-- variables). docker/postgres/database.sql then prepares each database.
--
--   ischoolie_owner  owns the database, the schema and every table. Only migrations use it.
--   ischoolie_app    what the API connects as: can read and write rows, nothing else. Not the
--                    owner and NOBYPASSRLS, so row-level security always applies to it.
--                    Every statement is cut off after 5 seconds.
--   ischoolie_rls    can't log in. Owns the few functions row-level security policies call to
--                    look up memberships (they must read those tables unfiltered, or a policy
--                    would depend on itself). Nobody uses it directly.
--   ischoolie_demo_seed  fills, resets and deletes the fictional demo workspaces. It bypasses
--                    row-level security (a demo workspace is 27 fictional people writing at once),
--                    so it may connect to the demo database (ischoolie_demo) and nothing else:
--                    the real database never grants it CONNECT (database.sql).
--
-- The superuser (postgres) is for emergencies, restores and test setup only, never for an app.

\set ON_ERROR_STOP on

CREATE ROLE ischoolie_owner LOGIN PASSWORD :'owner_password'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS INHERIT;

CREATE ROLE ischoolie_app LOGIN PASSWORD :'app_password'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT
  CONNECTION LIMIT 60;

CREATE ROLE ischoolie_rls NOLOGIN
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS NOINHERIT;
-- Migrations (as the owner) create those functions and hand them to ischoolie_rls.
GRANT ischoolie_rls TO ischoolie_owner WITH INHERIT FALSE, SET TRUE;

CREATE ROLE ischoolie_demo_seed LOGIN PASSWORD :'demo_seed_password'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS NOINHERIT
  CONNECTION LIMIT 10;

-- Time limits for the app role: a slow or stuck query can't hold connections or locks for long.
ALTER ROLE ischoolie_app SET statement_timeout = '5s';
ALTER ROLE ischoolie_app SET lock_timeout = '3s';
ALTER ROLE ischoolie_app SET idle_in_transaction_session_timeout = '10s';
-- Migrations may run longer, but must not queue behind live traffic for long.
ALTER ROLE ischoolie_owner SET lock_timeout = '10s';
ALTER ROLE ischoolie_owner SET idle_in_transaction_session_timeout = '60s';
-- All timestamps in UTC, like the old app.
ALTER ROLE ischoolie_app SET timezone = 'UTC';
ALTER ROLE ischoolie_demo_seed SET statement_timeout = '60s';
ALTER ROLE ischoolie_demo_seed SET timezone = 'UTC';
ALTER ROLE ischoolie_owner SET timezone = 'UTC';

-- Nobody but the superuser connects to the maintenance databases.
REVOKE CONNECT ON DATABASE postgres FROM PUBLIC;
REVOKE CONNECT ON DATABASE template1 FROM PUBLIC;
