#!/bin/sh
# Last step of a Vercel build: production deployments apply pending database migrations before the
# new version is published. If this fails, so does the build, and the current version stays live.
# Previews are skipped, in case they share the production database.
set -e
[ "$VERCEL_ENV" = "production" ] || exit 0
npx prisma migrate deploy
