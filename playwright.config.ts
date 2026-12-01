import { defineConfig, devices } from "@playwright/test";

/**
 * Browser journeys. Requires the database and (for scheduling) the worker:
 *   npm run db:start   (or your own DATABASE_URL)
 *   npm run worker
 * Dev servers are started automatically if they aren't already running: the demo server on
 * :3000 and, for the "live" project, a live-mode server on :3001 whose sign-in goes to a local
 * WorkOS stand-in (scripts/fake-workos.mjs on :4455; access tokens last 60 s so refreshes
 * happen during the run). Stop your own `npm run dev:live` first if it uses real WorkOS keys.
 * With MIGRATION_REHEARSAL=1 (after `npm run migrate:rehearse`) the "rehearsal" project signs
 * in to the migrated database on :3002.
 */
const rehearsal = process.env.MIGRATION_REHEARSAL === "1";
export default defineConfig({
  testDir: "tests/e2e",
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 2,
  retries: 0,
  reporter: [["list"], ["html", { open: "never" }]],
  use: {
    baseURL: process.env.E2E_BASE_URL ?? "http://localhost:3000",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  webServer: process.env.E2E_BASE_URL
    ? undefined
    : [
        { command: "npm run dev", url: "http://localhost:3000/api/health", reuseExistingServer: true, timeout: 120_000 },
        { command: "node scripts/dev-live.mjs --fake-workos", url: "http://localhost:3001/api/health", reuseExistingServer: true, timeout: 180_000, env: { FAKE_WORKOS_ACCESS_TTL: "60" } },
        ...(rehearsal ? [{ command: "node scripts/dev-rehearsal.mjs", url: "http://localhost:3002/api/health", reuseExistingServer: true, timeout: 180_000 }] : []),
      ],
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 900 } }, testIgnore: /(mobile|live-guest|live-auth|migration-rehearsal).spec.ts/ },
    { name: "mobile", use: { ...devices["Pixel 7"] }, testMatch: /mobile\.spec\.ts/ },
    {
      name: "live",
      use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 900 }, baseURL: process.env.E2E_LIVE_URL ?? "http://localhost:3001" },
      testMatch: /live-(guest|auth)\.spec\.ts/,
    },
    ...(rehearsal
      ? [{ name: "rehearsal", use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 900 }, baseURL: "http://localhost:3002" }, testMatch: /migration-rehearsal\.spec\.ts/ }]
      : []),
  ],
});
