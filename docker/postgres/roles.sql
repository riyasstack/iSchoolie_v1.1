-- Database roles for iSchoolie. Runs once, as the superuser, when the database is first created
-- (docker/postgres/init/10-roles.sh passes the passwords in as psql variables).
--
--   ischoolie_owner  owns the database, the schema and every table. Only migrations use it.
--   ischoolie_app    what the API connects as: can read and write rows, nothing else. Not the
--                    owner and NOBYPASSRLS, so row-level security (Phase 2) always applies to it.
--                    Every statement is cut off after 5 seconds.
--
-- The superuser (postgres) is for emergencies only and is never given to an application.

\set ON_ERROR_STOP on

CREATE ROLE ischoolie_owner LOGIN PASSWORD :'owner_password'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS INHERIT;

CREATE ROLE ischoolie_app LOGIN PASSWORD :'app_password'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT
  CONNECTION LIMIT 60;

-- Time limits for the app role: a slow or stuck query can't hold connections or locks for long.
ALTER ROLE ischoolie_app SET statement_timeout = '5s';
ALTER ROLE ischoolie_app SET lock_timeout = '3s';
ALTER ROLE ischoolie_app SET idle_in_transaction_session_timeout = '10s';
-- Migrations may run longer, but must not queue behind live traffic for long.
ALTER ROLE ischoolie_owner SET lock_timeout = '10s';
ALTER ROLE ischoolie_owner SET idle_in_transaction_session_timeout = '60s';
-- All timestamps in UTC, like the old app.
ALTER ROLE ischoolie_app SET timezone = 'UTC';
ALTER ROLE ischoolie_owner SET timezone = 'UTC';

-- Who may connect where: only our two roles, only to our database.
ALTER DATABASE ischoolie OWNER TO ischoolie_owner;
REVOKE ALL ON DATABASE ischoolie FROM PUBLIC;
GRANT CONNECT ON DATABASE ischoolie TO ischoolie_app;
REVOKE CONNECT ON DATABASE postgres FROM PUBLIC;
REVOKE CONNECT ON DATABASE template1 FROM PUBLIC;

-- Extensions need the superuser; create the ones the schema uses now (search uses trigrams).
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- The schema belongs to the owner; the app may use it but not create anything in it.
ALTER SCHEMA public OWNER TO ischoolie_owner;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO ischoolie_app;

-- Everything the owner creates later is readable and writable by the app, nothing more.
-- (No TRUNCATE, REFERENCES or TRIGGER. Phase 2 removes UPDATE and DELETE on append-only tables.)
ALTER DEFAULT PRIVILEGES FOR ROLE ischoolie_owner IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ischoolie_app;
ALTER DEFAULT PRIVILEGES FOR ROLE ischoolie_owner IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO ischoolie_app;
-- Functions are not callable by everyone by default; grant them one by one.
ALTER DEFAULT PRIVILEGES FOR ROLE ischoolie_owner REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE ischoolie_owner IN SCHEMA public
  GRANT EXECUTE ON FUNCTIONS TO ischoolie_app;
