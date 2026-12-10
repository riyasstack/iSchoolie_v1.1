-- Prepares one database for iSchoolie (privileges are stored per database). Run as the superuser,
-- connected to that database, after roles.sql: by docker/postgres/init/10-roles.sh for the main
-- database, and by the API's tests for each scratch database. Plain SQL, no psql commands.

-- Only our roles may connect, and only the owner may create things.
DO $$
BEGIN
  EXECUTE format('ALTER DATABASE %I OWNER TO ischoolie_owner', current_database());
  EXECUTE format('REVOKE ALL ON DATABASE %I FROM PUBLIC', current_database());
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO ischoolie_app', current_database());
END $$;

-- Extensions need the superuser; create the ones the schema uses (search uses trigrams).
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- The schema belongs to the owner; the app may use it but not create anything in it.
ALTER SCHEMA public OWNER TO ischoolie_owner;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO ischoolie_app;

-- Everything the owner creates later is readable and writable by the app, nothing more:
-- no TRUNCATE, REFERENCES or TRIGGER. Append-only tables lose UPDATE and DELETE in their migration.
ALTER DEFAULT PRIVILEGES FOR ROLE ischoolie_owner IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ischoolie_app;
ALTER DEFAULT PRIVILEGES FOR ROLE ischoolie_owner IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO ischoolie_app;
-- Functions are not callable by everyone by default; grant them one by one.
ALTER DEFAULT PRIVILEGES FOR ROLE ischoolie_owner REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE ischoolie_owner IN SCHEMA public
  GRANT EXECUTE ON FUNCTIONS TO ischoolie_app;
