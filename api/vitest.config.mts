import { defineConfig } from "vitest/config";
import { join } from "node:path";

export default defineConfig({
  // The parity tests load the old app's code (web/src), which imports itself as "@/…".
  resolve: { alias: { "@": join(import.meta.dirname, "..", "web", "src") } },
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    // Integration tests share one database; run files one after another.
    fileParallelism: false,
    // Parity tests send hundreds of requests to two APIs per test.
    testTimeout: 120_000,
  },
});
