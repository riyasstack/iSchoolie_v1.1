#!/bin/sh
# Runs once, when the Postgres container creates its database for the first time (an empty data
# volume). Creates the owner and app roles with the passwords from .env (see roles.sql).
# CI also runs it against a fresh database with PGHOST/PGUSER/PGPASSWORD set.
set -eu

: "${OWNER_DB_PASSWORD:?OWNER_DB_PASSWORD is not set. Run pnpm setup first.}"
: "${APP_DB_PASSWORD:?APP_DB_PASSWORD is not set. Run pnpm setup first.}"

psql --no-psqlrc --quiet \
  --username "${POSTGRES_USER:-postgres}" --dbname "${POSTGRES_DB:-ischoolie}" \
  --set owner_password="$OWNER_DB_PASSWORD" \
  --set app_password="$APP_DB_PASSWORD" \
  --file "${ROLES_SQL:-/opt/ischoolie/roles.sql}"

echo "iSchoolie roles created: ischoolie_owner (migrations), ischoolie_app (the API)."
