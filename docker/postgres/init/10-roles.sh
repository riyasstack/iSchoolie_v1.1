#!/bin/sh
# Runs once, when the Postgres container creates its database for the first time (an empty data
# volume): creates the roles (roles.sql, with the passwords from .env), then prepares the
# ischoolie database (database.sql). Tables come later, from the API's migrations.
set -eu

: "${OWNER_DB_PASSWORD:?OWNER_DB_PASSWORD is not set. Run pnpm setup first.}"
: "${APP_DB_PASSWORD:?APP_DB_PASSWORD is not set. Run pnpm setup first.}"

DIR="${ISCHOOLIE_SQL_DIR:-/opt/ischoolie}"

psql --no-psqlrc --quiet --set ON_ERROR_STOP=1 \
  --username "${POSTGRES_USER:-postgres}" --dbname "${POSTGRES_DB:-ischoolie}" \
  --set owner_password="$OWNER_DB_PASSWORD" \
  --set app_password="$APP_DB_PASSWORD" \
  --file "$DIR/roles.sql" \
  --file "$DIR/database.sql"

echo "iSchoolie roles created: ischoolie_owner (migrations), ischoolie_app (the API), ischoolie_rls (policy helpers)."
