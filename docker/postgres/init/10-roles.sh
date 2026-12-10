#!/bin/sh
# Runs once, when the Postgres container creates its database for the first time (an empty data
# volume): creates the roles (roles.sql, with the passwords from .env), then prepares the
# ischoolie database (database.sql) and the demo database, ischoolie_demo (database.sql and
# demo-database.sql). Tables come later, from the API's migrations (db:migrate, db:migrate:demo).
set -eu

: "${OWNER_DB_PASSWORD:?OWNER_DB_PASSWORD is not set. Run pnpm setup first.}"
: "${APP_DB_PASSWORD:?APP_DB_PASSWORD is not set. Run pnpm setup first.}"
: "${DEMO_SEED_DB_PASSWORD:?DEMO_SEED_DB_PASSWORD is not set. Run pnpm setup first.}"

DIR="${ISCHOOLIE_SQL_DIR:-/opt/ischoolie}"

psql --no-psqlrc --quiet --set ON_ERROR_STOP=1 \
  --username "${POSTGRES_USER:-postgres}" --dbname "${POSTGRES_DB:-ischoolie}" \
  --set owner_password="$OWNER_DB_PASSWORD" \
  --set app_password="$APP_DB_PASSWORD" \
  --set demo_seed_password="$DEMO_SEED_DB_PASSWORD" \
  --file "$DIR/roles.sql" \
  --file "$DIR/database.sql"

# The demo database: fictional demo workspaces only (demo mode, APP_MODE=demo).
psql --no-psqlrc --quiet --set ON_ERROR_STOP=1 --username "${POSTGRES_USER:-postgres}" --dbname "${POSTGRES_DB:-ischoolie}" \
  --command "CREATE DATABASE ischoolie_demo"
psql --no-psqlrc --quiet --set ON_ERROR_STOP=1 --username "${POSTGRES_USER:-postgres}" --dbname ischoolie_demo \
  --file "$DIR/database.sql" \
  --file "$DIR/demo-database.sql"

echo "iSchoolie roles created: ischoolie_owner (migrations), ischoolie_app (the API), ischoolie_rls (policy helpers), ischoolie_demo_seed (demo database only)."
echo "Databases: ischoolie (real accounts), ischoolie_demo (fictional demo workspaces)."
