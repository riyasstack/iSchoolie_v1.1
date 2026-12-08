import "dotenv/config";
import { defineConfig } from "prisma/config";
import { migrationDatabaseUrl } from "./src/server/database/db-url";

// Migrations need a direct (non-pooled) connection; the app itself may use a pooler.
// DIRECT_URL / DATABASE_URL_UNPOOLED / POSTGRES_URL_NON_POOLING are preferred for Prisma CLI
// commands (see src/server/database/db-url.ts).
export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: {
    path: "prisma/migrations",
  },
  datasource: {
    url: migrationDatabaseUrl() ?? "",
  },
});
