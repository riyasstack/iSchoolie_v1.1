-- Prepares the demo database (ischoolie_demo), after database.sql: the fictional demo workspaces
-- live here, never in the real database. Run as the superuser, connected to ischoolie_demo (or
-- a test's scratch demo database, named demo_...).
--
-- The app role works here exactly as in the real database (row-level security, same rules).
-- ischoolie_demo_seed may also connect, read and write every row (it bypasses row-level
-- security) to seed, reset and delete demo workspaces. database.sql never grants it CONNECT, so
-- it can't reach the real database at all.

DO $$
BEGIN
  IF current_database() <> 'ischoolie_demo' AND current_database() NOT LIKE 'demo%' THEN
    RAISE EXCEPTION 'demo-database.sql is only for the demo database (connected to %)', current_database();
  END IF;
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO ischoolie_demo_seed', current_database());
END $$;

GRANT USAGE ON SCHEMA public TO ischoolie_demo_seed;
ALTER DEFAULT PRIVILEGES FOR ROLE ischoolie_owner IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ischoolie_demo_seed;
ALTER DEFAULT PRIVILEGES FOR ROLE ischoolie_owner IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO ischoolie_demo_seed;
ALTER DEFAULT PRIVILEGES FOR ROLE ischoolie_owner IN SCHEMA public
  GRANT EXECUTE ON FUNCTIONS TO ischoolie_demo_seed;
